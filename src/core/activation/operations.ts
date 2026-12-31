import type {
  ActivationOutcome,
  ActivationRequest,
  ActivationResult,
  Snapshot,
} from '@shared/contracts';
import { isRelationActive, isScopeActuallyActive } from '@shared/skill-rules';
import { findAdapter, isAgentTargetable } from '../adapters';
import { AppError, errorMessage } from '../errors';
import { activationIssueKey } from '../issues';
import { randomId } from '../paths';
import { SCOPE_GLOBAL } from '../scan/claims';
import {
  conflictRecordsFor,
  disableRelation,
  enableRelation,
  restoreRelationsDetailed,
  type ActivationRelationsDeps,
} from './relations';

export interface UndoEntry {
  skillId: string;
  agentId: string;
  scopeKey: string;
  previousEnabled: boolean;
  /** For a cross-scope move: the scopes the Agent was moved away from. */
  movedFromScopeKeys?: string[];
  createdAt: string;
}

export const MAX_UNDO_ENTRIES = 20;

export interface ActivationOperationsDeps extends ActivationRelationsDeps {
  snapshot: Snapshot | null;
  undoEntries: Map<string, UndoEntry>;
  reconcile(): Promise<Snapshot>;
}

export async function runSetActivation(
  deps: ActivationOperationsDeps,
  input: ActivationRequest,
  options: { recordUndo: boolean },
): Promise<ActivationResult> {
  const snapshotBefore = deps.snapshot;
  if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
  if (
    typeof input.skillId !== 'string' ||
    typeof input.agentId !== 'string' ||
    typeof input.scopeKey !== 'string' ||
    typeof input.enabled !== 'boolean' ||
    (input.replaceConflicts !== undefined && typeof input.replaceConflicts !== 'boolean')
  ) {
    throw new AppError('VALIDATION', '激活请求参数不合法。');
  }
  const scopeKey = input.scopeKey;
  if (scopeKey !== SCOPE_GLOBAL && !deps.state.workspaces.some((workspace) => workspace.id === scopeKey)) {
    throw new AppError('NOT_FOUND', '所选工作区不存在，可能已被移除。');
  }
  const agent = findAdapter(deps.adapters, input.agentId);
  if (!agent) throw new AppError('NOT_FOUND', '找不到目标 Agent。');
  if (!isAgentTargetable(agent)) {
    throw new AppError('VALIDATION', `尚未探测到 ${agent.name} 的根目录，无法作为目标使用。`);
  }
  const skill = snapshotBefore.skills.find((item) => item.id === input.skillId);
  if (!skill) throw new AppError('NOT_FOUND', '技能已不在库存中，请刷新后重试。');
  const nowIso = deps.now().toISOString();
  const existingRelation = snapshotBefore.activations.find(
    (item) => item.skillId === skill.id && item.agentId === agent.id && item.scopeKey === scopeKey,
  );
  if (input.enabled && !existingRelation) {
    const eff = snapshotBefore.effective[skill.id]?.[agent.id]?.[scopeKey];
    if (eff?.visible && eff.status === 'available' && eff.via === 'native') {
      return {
        verified: true,
        outcome: 'active',
        message: `「${skill.name}」已经在 ${agent.name} · ${deps.scopeLabel(scopeKey)} 原位可见，无需再启用。`,
        snapshot: snapshotBefore,
      };
    }
  }
  if (input.enabled && !existingRelation && skill.placement === 'in-place' && scopeKey !== skill.ownerScope) {
    throw new AppError(
      'VALIDATION',
      `「${skill.name}」目前原位登记在原位置；要加入原位置以外的范围，请先把它纳入 SkillShelf 受管库。`,
    );
  }
  const conflicts =
    input.enabled && !existingRelation
      ? conflictRecordsFor(deps, skill.id, agent.id, scopeKey)
      : [];
  if (conflicts.length > 0 && !input.replaceConflicts) {
    const oldLabels = conflicts.map((record) => deps.scopeLabel(record.scopeKey)).join('、');
    const targetLabel = deps.scopeLabel(scopeKey);
    throw new AppError(
      'CONFLICT',
      `「${skill.name}」已在${oldLabels}为 ${agent.name} 启用；同一个 Agent 不能同时在全局和工作区使用。请先停用${oldLabels}的 ${agent.name}，或确认后一步停用并在${targetLabel}启用。`,
      {
        conflicts: conflicts.map((record) => ({
          scopeKey: record.scopeKey,
          scopeLabel: deps.scopeLabel(record.scopeKey),
        })),
      },
    );
  }
  let changed = false;
  let blockedMessage: string | undefined;
  let disableNote: string | undefined;
  const movedFromScopes: string[] = [];
  if (input.enabled) {
    const conflictScopes = conflicts.map((record) => record.scopeKey);
    let moveError: unknown;
    let targetBlocked: string | undefined;
    try {
      for (const record of conflicts) {
        await disableRelation(deps, skill, agent, record.scopeKey);
        movedFromScopes.push(record.scopeKey);
      }
      const result = await enableRelation(deps, skill, agent, scopeKey);
      if (result.blockedMessage && movedFromScopes.length > 0) {
        targetBlocked = result.blockedMessage;
      } else {
        changed = result.changed || movedFromScopes.length > 0;
        blockedMessage = result.blockedMessage;
      }
    } catch (error) {
      moveError = error;
    }
    if (targetBlocked || moveError) {
      const movedScopes = [...movedFromScopes];
      movedFromScopes.length = 0;
      changed = false;
      const targetFailure = targetBlocked ?? (moveError ? errorMessage(moveError) : '新范围启用失败');
      if (conflictScopes.length === 0) {
        if (targetBlocked) blockedMessage = targetBlocked;
        else throw moveError;
      } else {
        await restoreRelationsDetailed(deps, skill, agent, movedScopes);
        const failureSnapshot = await deps.reconcile();
        const oldLabels = conflictScopes.map((item) => `「${deps.scopeLabel(item)}」`).join('、');
        const unrestored = conflictScopes.filter(
          (item) =>
            !isRelationActive(failureSnapshot, skill.id, agent.id, item) ||
            !isScopeActuallyActive(failureSnapshot, skill.id, agent.id, item),
        );
        if (unrestored.length === 0) {
          for (const scope of [scopeKey, ...conflictScopes]) {
            deps.resolveIssueByKey(activationIssueKey(skill.id, agent.id, scope), nowIso);
          }
          const finalSnapshot = await deps.reconcile();
          return {
            verified: false,
            outcome: 'blocked',
            message: `未能启用「${skill.name}」：${targetFailure}。没有迁移：${oldLabels}仍然可用（已重新核对）。`,
            snapshot: finalSnapshot,
          };
        }
        const stateText = [scopeKey, ...conflictScopes]
          .map((item) => `${deps.scopeLabel(item)}：${isScopeActuallyActive(failureSnapshot, skill.id, agent.id, item) ? '已生效' : '未生效'}`)
          .join('；');
        const unrestoredLabels = unrestored.map((item) => `「${deps.scopeLabel(item)}」`).join('、');
        return {
          verified: false,
          outcome: 'broken',
          message: `未能启用「${skill.name}」：${targetFailure}；恢复原范围也失败：${unrestoredLabels}仍未恢复。当前状态：${stateText}。`,
          snapshot: failureSnapshot,
        };
      }
    }
  } else {
    const result = await disableRelation(deps, skill, agent, scopeKey);
    changed = result.changed;
    disableNote = result.note;
  }
  const snapshot = await deps.reconcile();
  const relation = snapshot.activations.find(
    (item) => item.skillId === skill.id && item.agentId === agent.id && item.scopeKey === scopeKey,
  );
  const scope = deps.scopeLabel(scopeKey);
  const movedFromLabels = movedFromScopes.map((item) => `「${deps.scopeLabel(item)}」`).join('、');
  let outcome: ActivationOutcome;
  let verified: boolean;
  let message: string;
  if (input.enabled) {
    if (relation?.status === 'active') {
      outcome = 'active';
      verified = true;
      message =
        movedFromScopes.length > 0
          ? `已将 ${agent.name} 从${movedFromLabels}移到「${scope}」启用「${skill.name}」，原范围的投影已移除。`
          : changed
            ? `已为 ${agent.name} 在${scope}启用「${skill.name}」，投影已验证。`
            : `「${skill.name}」已在 ${agent.name} · ${scope}启用，投影已验证。`;
    } else if (relation?.status === 'partial') {
      outcome = 'partial';
      verified = false;
      message = `「${skill.name}」部分生效：${relation.message}`;
    } else if (relation?.status === 'blocked' || blockedMessage) {
      outcome = 'blocked';
      verified = false;
      message = blockedMessage
        ? `未能启用「${skill.name}」：${blockedMessage}`
        : relation?.message ?? '目标位置被占用，未能启用。';
    } else {
      outcome = 'broken';
      verified = false;
      message = relation?.message ?? '启用未通过文件系统验证。';
    }
  } else {
    if (relation) {
      outcome = relation.status === 'blocked' ? 'blocked' : 'broken';
      verified = false;
      message = `停用未完成：${relation.message}`;
    } else {
      outcome = 'inactive';
      verified = true;
      message = changed
        ? `已停用「${skill.name}」在 ${agent.name} · ${scope} 的投影。${disableNote ? ` ${disableNote}` : ''}`
        : `「${skill.name}」在 ${agent.name} · ${scope} 当前未启用。`;
    }
  }
  let undoToken: string | undefined;
  const undoableMove = movedFromScopes.length === 0 || outcome === 'active';
  if (options.recordUndo && changed && undoableMove) {
    undoToken = randomId('undo', 8);
    deps.undoEntries.set(undoToken, {
      skillId: skill.id,
      agentId: agent.id,
      scopeKey,
      previousEnabled: !input.enabled,
      ...(movedFromScopes.length > 0 ? { movedFromScopeKeys: [...movedFromScopes] } : {}),
      createdAt: nowIso,
    });
    while (deps.undoEntries.size > MAX_UNDO_ENTRIES) {
      const oldestKey = deps.undoEntries.keys().next().value as string | undefined;
      if (!oldestKey) break;
      deps.undoEntries.delete(oldestKey);
    }
  }
  return {
    verified,
    outcome,
    message,
    snapshot,
    ...(undoToken ? { undoToken } : {}),
  };
}

export async function runUndoMovedActivation(
  deps: ActivationOperationsDeps,
  entry: UndoEntry,
): Promise<ActivationResult> {
  const snapshotBefore = deps.snapshot;
  if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
  const skill = snapshotBefore.skills.find((item) => item.id === entry.skillId);
  if (!skill) throw new AppError('NOT_FOUND', '技能已不在库存中，无法撤销。');
  const agent = findAdapter(deps.adapters, entry.agentId);
  if (!agent) throw new AppError('NOT_FOUND', '找不到目标 Agent，无法撤销。');
  const oldScopes = entry.movedFromScopeKeys ?? [];
  await disableRelation(deps, skill, agent, entry.scopeKey);
  const restored: string[] = [];
  let blockedMessage: string | undefined;
  for (const oldScope of oldScopes) {
    const result = await enableRelation(deps, skill, agent, oldScope).catch((error) => ({
      changed: false,
      blockedMessage: errorMessage(error),
    }));
    if (result.blockedMessage) {
      blockedMessage = result.blockedMessage;
      break;
    }
    restored.push(oldScope);
  }
  if (blockedMessage) {
    for (const scope of restored) {
      await disableRelation(deps, skill, agent, scope).catch(() => undefined);
    }
    await enableRelation(deps, skill, agent, entry.scopeKey).catch(() => undefined);
    const snapshot = await deps.reconcile();
    return {
      verified: false,
      outcome: 'blocked',
      message: `无法撤销：${blockedMessage}`,
      snapshot,
    };
  }
  const snapshot = await deps.reconcile();
  const relations = snapshot.activations.filter(
    (item) => item.skillId === skill.id && item.agentId === agent.id,
  );
  const ok =
    oldScopes.every((scope) => relations.some((item) => item.scopeKey === scope && item.status === 'active')) &&
    !relations.some((item) => item.scopeKey === entry.scopeKey);
  return {
    verified: ok,
    outcome: ok ? 'active' : 'broken',
    message: ok
      ? `已撤销：${agent.name} 在「${skill.name}」的启用范围恢复到${oldScopes
          .map((scope) => `「${deps.scopeLabel(scope)}」`)
          .join('、')}。`
      : '撤销后状态异常，请打开详情查看。',
    snapshot,
  };
}
