import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BatchActivationItem,
  BatchActivationRequest,
  BatchActivationResult,
  BatchRemoveItem,
  BatchRemoveSkillsRequest,
  BatchRemoveSkillsResult,
  BatchSummary,
  Snapshot,
} from '@shared/contracts';
import { skillCopies } from '@shared/skill-rules';
import { findAdapter, isAgentTargetable, type AgentRuntime } from '../adapters';
import {
  conflictRecordsFor,
  disableRelation,
  enableRelation,
  type ActivationRelationsDeps,
} from '../activation/relations';
import { AppError, errorMessage } from '../errors';
import { ensureDir, pathExists, removeManagedHome } from '../fs-ops';
import { randomId, readableSegment } from '../paths';
import { applyRelocationPlan, type RelocationStep } from '../relocation-sequence';
import { SCOPE_GLOBAL } from '../scan/claims';
import type {
  ActivationRecord,
  ConfigState,
  TrashEntryRecord,
  TrashExtraCopyRecord,
} from '../store';

export interface BatchDeps extends ActivationRelationsDeps {
  snapshot: Snapshot | null;
  trashDir: string;
  libraryDir: string;
  reconcile(): Promise<Snapshot>;
  rollbackRelocations(moves: RelocationStep[]): Promise<string[]>;
  removeActivationRecords(
    predicate: (record: ActivationRecord) => boolean,
    options: { removeExistingLinks: boolean },
  ): Promise<{ removedLinks: string[]; leftExistingLinks: string[] }>;
}

export function validateBatchActivationInput(input: BatchActivationRequest): void {
  if (
    !input ||
    !Array.isArray(input.skillIds) ||
    input.skillIds.some((id) => typeof id !== 'string') ||
    !Array.isArray(input.agentIds) ||
    input.agentIds.some((id) => typeof id !== 'string') ||
    typeof input.scopeKey !== 'string' ||
    typeof input.enabled !== 'boolean'
  ) {
    throw new AppError('VALIDATION', '批量启用参数不合法。');
  }
  const skillIds = [...new Set(input.skillIds)];
  const agentIds = [...new Set(input.agentIds)];
  if (skillIds.length === 0) throw new AppError('VALIDATION', '请至少选择一个技能。');
  if (agentIds.length === 0) throw new AppError('VALIDATION', '请至少选择一个 Agent。');
}

export function validateRemoveSkillsInput(input: BatchRemoveSkillsRequest): void {
  if (!input || !Array.isArray(input.skillIds) || input.skillIds.some((id) => typeof id !== 'string')) {
    throw new AppError('VALIDATION', '移除技能参数不合法。');
  }
  const skillIds = [...new Set(input.skillIds)];
  if (skillIds.length === 0) throw new AppError('VALIDATION', '请至少选择一个技能。');
}

function summarizeBatch(results: Array<{ outcome: 'ok' | 'skipped' | 'failed' }>): BatchSummary {
  return {
    ok: results.filter((item) => item.outcome === 'ok').length,
    skipped: results.filter((item) => item.outcome === 'skipped').length,
    failed: results.filter((item) => item.outcome === 'failed').length,
  };
}

function resolveSkillIssues(state: ConfigState, skillId: string, nowIso: string): void {
  for (const issue of state.issues) {
    if (issue.status !== 'open') continue;
    if (issue.skillId === skillId) {
      issue.status = 'resolved';
      issue.resolvedAt = nowIso;
      issue.updatedAt = nowIso;
    }
  }
}

export async function runSetBatchActivation(
  deps: BatchDeps,
  input: BatchActivationRequest,
): Promise<BatchActivationResult> {
  const skillIds = [...new Set(input.skillIds)];
  const agentIds = [...new Set(input.agentIds)];
  const snapshotBefore = deps.snapshot;
  if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
  const scopeKey = input.scopeKey;
  if (scopeKey !== SCOPE_GLOBAL && !deps.state.workspaces.some((workspace) => workspace.id === scopeKey)) {
    throw new AppError('NOT_FOUND', '所选工作区不存在，可能已被移除。');
  }
  const agents: AgentRuntime[] = [];
  for (const agentId of agentIds) {
    const agent = findAdapter(deps.adapters, agentId);
    if (!agent) throw new AppError('NOT_FOUND', '找不到目标 Agent。');
    if (!isAgentTargetable(agent)) {
      throw new AppError('VALIDATION', `尚未探测到 ${agent.name} 的根目录，无法作为目标使用。`);
    }
    agents.push(agent);
  }

  type PendingItem = {
    skillId: string;
    skillName: string;
    agentId: string;
    agentName: string;
    skipMessage?: string;
    failMessage?: string;
    result?: { changed: boolean; blockedMessage?: string; note?: string };
  };
  const pending: PendingItem[] = [];
  for (const skillId of skillIds) {
    const skill = snapshotBefore.skills.find((item) => item.id === skillId);
    for (const agent of agents) {
      const base = { skillId, skillName: skill?.name ?? skillId, agentId: agent.id, agentName: agent.name };
      if (!skill) {
        pending.push({ ...base, skipMessage: '技能已不在书架中。' });
        continue;
      }
      const existing = snapshotBefore.activations.find(
        (item) => item.skillId === skill.id && item.agentId === agent.id && item.scopeKey === scopeKey,
      );
      if (input.enabled) {
        if (existing?.status === 'active') {
          pending.push({ ...base, skipMessage: '已启用，无需重复操作。' });
          continue;
        }
        if (!existing) {
          const eff = snapshotBefore.effective[skill.id]?.[agent.id]?.[scopeKey];
          if (eff?.visible && eff.via === 'native') {
            pending.push({ ...base, skipMessage: `${agent.name} 直接读取该技能所在目录，原生可见，无需再写链接。` });
            continue;
          }
          if (skill.placement === 'in-place' && scopeKey !== skill.ownerScope) {
            pending.push({
              ...base,
              skipMessage: '原位技能要加入原位置以外的范围，请先在详情里把它纳入管理。',
            });
            continue;
          }
          const conflicts = conflictRecordsFor(deps, skill.id, agent.id, scopeKey);
          if (conflicts.length > 0) {
            const oldLabels = conflicts.map((record) => deps.scopeLabel(record.scopeKey)).join('、');
            pending.push({
              ...base,
              skipMessage: `已在${oldLabels}启用 ${agent.name}；同一 Agent 不能同时在全局和工作区启用，请到详情里改为在「${deps.scopeLabel(scopeKey)}」启用。`,
            });
            continue;
          }
        }
      } else if (!existing) {
        pending.push({ ...base, skipMessage: '当前未启用。' });
        continue;
      }
      try {
        const result = input.enabled
          ? await enableRelation(deps, skill, agent, scopeKey)
          : await disableRelation(deps, skill, agent, scopeKey);
        pending.push({ ...base, result });
      } catch (error) {
        pending.push({ ...base, failMessage: errorMessage(error) });
      }
    }
  }
  const snapshot = await deps.reconcile();
  const results: BatchActivationItem[] = pending.map((item) => {
    if (item.skipMessage) {
      return {
        skillId: item.skillId,
        skillName: item.skillName,
        agentId: item.agentId,
        agentName: item.agentName,
        outcome: 'skipped',
        verified: false,
        message: item.skipMessage,
      };
    }
    if (item.failMessage) {
      return {
        skillId: item.skillId,
        skillName: item.skillName,
        agentId: item.agentId,
        agentName: item.agentName,
        outcome: 'failed',
        verified: false,
        message: item.failMessage,
      };
    }
    const relation = snapshot.activations.find(
      (entry) => entry.skillId === item.skillId && entry.agentId === item.agentId && entry.scopeKey === scopeKey,
    );
    const scope = deps.scopeLabel(scopeKey);
    if (input.enabled) {
      if (relation?.status === 'active') {
        return {
          skillId: item.skillId,
          skillName: item.skillName,
          agentId: item.agentId,
          agentName: item.agentName,
          outcome: 'ok',
          verified: true,
          message: item.result?.changed
            ? `已为 ${item.agentName} 在${scope}启用「${item.skillName}」，投影已验证。`
            : `「${item.skillName}」已在 ${item.agentName} · ${scope}启用，投影已验证。`,
        };
      }
      if (item.result?.blockedMessage || relation?.status === 'blocked' || relation?.status === 'partial') {
        return {
          skillId: item.skillId,
          skillName: item.skillName,
          agentId: item.agentId,
          agentName: item.agentName,
          outcome: 'skipped',
          verified: false,
          message: item.result?.blockedMessage ?? relation?.message ?? '目标位置被占用，未能启用。',
        };
      }
      return {
        skillId: item.skillId,
        skillName: item.skillName,
        agentId: item.agentId,
        agentName: item.agentName,
        outcome: 'failed',
        verified: false,
        message: relation?.message ?? '启用未通过文件系统验证。',
      };
    }
    if (relation) {
      return {
        skillId: item.skillId,
        skillName: item.skillName,
        agentId: item.agentId,
        agentName: item.agentName,
        outcome: 'failed',
        verified: false,
        message: `停用未完成：${relation.message}`,
      };
    }
    return {
      skillId: item.skillId,
      skillName: item.skillName,
      agentId: item.agentId,
      agentName: item.agentName,
      outcome: 'ok',
      verified: true,
      message: item.result?.changed
        ? `已停用「${item.skillName}」在 ${item.agentName} · ${scope} 的投影。${item.result.note ? ` ${item.result.note}` : ''}`
        : `「${item.skillName}」在 ${item.agentName} · ${scope} 当前未启用。`,
    };
  });
  const summary = summarizeBatch(results);
  const action = input.enabled ? '启用' : '停用';
  return {
    snapshot,
    results,
    summary,
    message: `批量${action}完成：成功 ${summary.ok} 项，跳过 ${summary.skipped} 项，失败 ${summary.failed} 项。`,
  };
}

export async function runRemoveSkills(
  deps: BatchDeps,
  input: BatchRemoveSkillsRequest,
): Promise<BatchRemoveSkillsResult> {
  const skillIds = [...new Set(input.skillIds)];
  const snapshotBefore = deps.snapshot;
  if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
  const nowIso = deps.now().toISOString();
  const results: BatchRemoveItem[] = [];
  for (const skillId of skillIds) {
    const skill = snapshotBefore.skills.find((item) => item.id === skillId);
    if (!skill) {
      results.push({ skillId, skillName: skillId, outcome: 'skipped', message: '技能已不在书架中。' });
      continue;
    }
    const push = (item: Omit<BatchRemoveItem, 'skillId' | 'skillName'>): void => {
      results.push({ skillId, skillName: skill.name, ...item });
    };
    if (skill.origin === 'remote') {
      const record = deps.state.remoteSkills.find((item) => item.id === skill.id);
      if (!record) {
        push({ outcome: 'skipped', message: '找不到对应的远端技能记录。' });
        continue;
      }
      const hasLocalChanges =
        record.localOverride ||
        record.status === 'drifted' ||
        record.status === 'conflict' ||
        record.status === 'local-retained';
      if (hasLocalChanges && !input.includeLocalChanges) {
        push({ outcome: 'skipped', message: '包含本地改动，未确认删除。' });
        continue;
      }
      const blocked = snapshotBefore.activations.filter(
        (item) => item.skillId === skill.id && (item.status === 'blocked' || item.status === 'partial'),
      );
      if (blocked.length > 0) {
        push({ outcome: 'skipped', message: '仍有投影被占用，请先处理后再移除。' });
        continue;
      }
      try {
        const cleaned = await deps.removeActivationRecords((recordItem) => recordItem.skillId === skill.id, {
          removeExistingLinks: false,
        });
        await removeManagedHome(deps.libraryDir, record.homePath);
        deps.state.remoteSkills = deps.state.remoteSkills.filter((item) => item.id !== record.id);
        resolveSkillIssues(deps.state, skill.id, nowIso);
        deps.markPendingDirty();
        push({
          outcome: 'ok',
          message:
            cleaned.leftExistingLinks.length > 0
              ? `已移除「${skill.name}」的受管副本与应用创建的链接；保留了 ${cleaned.leftExistingLinks.length} 个非应用创建的链接。`
              : `已移除「${skill.name}」的受管副本与激活记录。`,
        });
      } catch (error) {
        push({ outcome: 'failed', message: `移除失败：${errorMessage(error)}` });
      }
      continue;
    }

    interface RemoveCopyPlan {
      sourceReal: string;
      trashPath: string;
    }
    const copyViews = skillCopies(skill);
    const entryId = randomId('trash', 8);
    const plans: RemoveCopyPlan[] = [];
    let prepareError = '';
    for (const [index, copy] of copyViews.entries()) {
      const sourceReal = await fs.realpath(copy.path).catch(() => null);
      if (!sourceReal) {
        prepareError = '技能本体目录不存在，无法移入回收站。';
        break;
      }
      const baseName = `${entryId}--${readableSegment(skill.name, 'skill')}`;
      let trashPath = path.join(deps.trashDir, index === 0 ? baseName : `${baseName}--${index + 1}`);
      let bump = index + 1;
      while (await pathExists(trashPath)) {
        bump += 1;
        trashPath = path.join(deps.trashDir, `${baseName}--${bump}`);
      }
      plans.push({ sourceReal, trashPath });
    }
    if (prepareError) {
      push({ outcome: 'failed', message: prepareError });
      continue;
    }
    const movedPlans: RemoveCopyPlan[] = [];
    let relocationError: unknown = null;
    try {
      await ensureDir(deps.trashDir);
      const relocation = await applyRelocationPlan(
        plans.map((plan) => ({ sourceDir: plan.sourceReal, targetDir: plan.trashPath })),
      );
      movedPlans.push(...plans.slice(0, relocation.completed.length));
      if (relocation.failure) relocationError = relocation.failure.error;
    } catch (error) {
      relocationError = error;
    }
    if (relocationError) {
      const rollbackFailures = await deps.rollbackRelocations(
        movedPlans.map((plan) => ({ sourceDir: plan.trashPath, targetDir: plan.sourceReal })),
      );
      const rollbackNote =
        rollbackFailures.length > 0
          ? `；原目录未能放回（${rollbackFailures.join('；')}），请在技能库确认目录位置后再试`
          : '';
      push({ outcome: 'failed', message: `移除失败：${errorMessage(relocationError)}${rollbackNote}` });
      continue;
    }
    const rollbackMoves = (): Promise<string[]> =>
      deps.rollbackRelocations(
        plans.map((plan) => ({ sourceDir: plan.trashPath, targetDir: plan.sourceReal })),
      );
    try {
      await deps.removeActivationRecords((recordItem) => recordItem.skillId === skill.id, {
        removeExistingLinks: false,
      });
      const primary = plans[0]!;
      const extraCopies: TrashExtraCopyRecord[] = plans.slice(1).map((plan) => ({
        trashPath: plan.trashPath,
        originalHomePath: plan.sourceReal,
        description: skill.description,
      }));
      const entry: TrashEntryRecord = {
        id: entryId,
        skillId: skill.id,
        name: skill.name,
        description: skill.description,
        ownerScope: skill.ownerScope,
        originalHomePath: primary.sourceReal,
        trashPath: primary.trashPath,
        removedAt: nowIso,
        ...(extraCopies.length > 0 ? { extraCopies } : {}),
      };
      deps.state.trash.push(entry);
      deps.state.localSkills = deps.state.localSkills.filter(
        (item) => item.id !== skill.id && item.skillId !== skill.id,
      );
      deps.state.managedWorkspaceSkills = deps.state.managedWorkspaceSkills.filter(
        (item) => item.id !== skill.id && item.skillId !== skill.id,
      );
      resolveSkillIssues(deps.state, skill.id, nowIso);
      deps.markPendingDirty();
      const shownTrash = deps.display(primary.trashPath);
      push({
        outcome: 'ok',
        trashId: entry.id,
        trashPath: primary.trashPath,
        trashDisplayPath: shownTrash,
        message:
          plans.length > 1
            ? `已移除「${skill.name}」；${plans.length} 个目录已移入回收站（${shownTrash} 等），可在左侧「回收站」恢复或彻底删除。`
            : `已移除「${skill.name}」；目录已移入回收站（${shownTrash}），可在左侧「回收站」恢复或彻底删除。`,
      });
    } catch (error) {
      const rollbackFailures = await rollbackMoves();
      const rollbackNote =
        rollbackFailures.length > 0
          ? `；原目录未能放回（${rollbackFailures.join('；')}），请在技能库确认目录位置后再试`
          : '';
      push({ outcome: 'failed', message: `移除失败：${errorMessage(error)}${rollbackNote}` });
    }
  }
  const snapshot = await deps.reconcile();
  const summary = summarizeBatch(results);
  return {
    snapshot,
    results,
    summary,
    message: `批量移除完成：成功 ${summary.ok} 项，跳过 ${summary.skipped} 项，失败 ${summary.failed} 项。`,
  };
}
