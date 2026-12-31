import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ActivationResult,
  AdoptEnableOptions,
  AdoptEnableResultView,
  AdoptSkillRequest,
  AdoptSkillResult,
  AgentScopeReferenceView,
  ConvertedProjectionView,
  SkillCopyView,
  SkillView,
  Snapshot,
  StoppedAgentView,
} from '@shared/contracts';
import {
  adoptEnableImpact,
  isRelationActive,
  isScopeActuallyActive,
  nativeStopImpact,
  primarySkillCopy,
  skillCopies,
} from '@shared/skill-rules';
import { findAdapter, isAgentTargetable } from '../adapters';
import { MAX_UNDO_ENTRIES } from '../activation/operations';
import {
  conflictRecordsFor,
  disableRelation,
  enableRelation,
  type ActivationRelationsDeps,
} from '../activation/relations';
import { CompensationStack } from '../compensation';
import { AppError, errorMessage } from '../errors';
import { createDirectoryLink, ensureDir, pathExists, removeDirectoryLink } from '../fs-ops';
import { activationIssueKey } from '../issues';
import { isSameOrInside, pathKey, randomId, readableSegment, samePath } from '../paths';
import { applyRelocationPlan, type RelocationStep } from '../relocation-sequence';
import { SCOPE_GLOBAL } from '../scan/claims';
import { inspectPlainDirectory } from '../scan/inspection';
import type { SkillDefinition } from '../skills';
import type { LocalSkillRecord, ManagedWorkspaceSkillRecord } from '../store';

export interface NativeUndoEntry {
  skillId: string;
  stoppedAgentIds: string[];
  copies: Array<{
    originalHomePath: string;
    managedHomePath: string;
    recordId: string;
    recordKind: 'local' | 'workspace';
  }>;
  /** Set when adoption also enabled an Agent and kept other readers visible. */
  enable?: {
    agentId: string;
    scopeKey: string;
    retainedAgentIds: string[];
    affectedReaderIds: string[];
  };
  createdAt: string;
}

interface AdoptedCopyInfo {
  originPath: string;
  originDisplayPath: string;
  managedHomePath: string;
  managedHomeDisplayPath: string;
}

export interface AdoptionDeps extends ActivationRelationsDeps {
  snapshot: Snapshot | null;
  nativeUndoEntries: Map<string, NativeUndoEntry>;
  libraryDir: string;
  agentName(agentId: string): string;
  primaryManagedPath(ownerScope: string, name: string): string;
  reconcile(): Promise<Snapshot>;
  rollbackRelocations(moves: RelocationStep[]): Promise<string[]>;
}

/** Readable, collision-free managed directory for an extra copy of a skill. */
async function pickManagedCopyPath(
  deps: AdoptionDeps,
  ownerScope: string,
  name: string,
  originPath: string,
  taken: string[],
): Promise<string> {
  const primary = deps.primaryManagedPath(ownerScope, name);
  const dir = path.dirname(primary);
  const rootFolder = path.basename(path.dirname(path.dirname(originPath))).replace(/^\.+/, '');
  const label = readableSegment(rootFolder.toLowerCase(), 'copy');
  for (let index = 0; index < 1000; index += 1) {
    const suffix = index === 0 ? label : `${label}-${index + 1}`;
    const candidate = path.join(dir, `${name}--${suffix}`);
    if (taken.some((item) => samePath(item, candidate))) continue;
    if (!(await pathExists(candidate))) return candidate;
  }
  throw new AppError('CONFLICT', `受管库里没有可用的位置存放「${name}」的副本。`);
}

/** Symlinks in Agent roots that currently resolve to the given Home copy. */
async function projectionLinksForHome(
  deps: AdoptionDeps,
  skillId: string,
  homeReal: string,
): Promise<Array<{ path: string; agentId: string; agentName: string; scopeKey: string }>> {
  const links: Array<{ path: string; agentId: string; agentName: string; scopeKey: string }> = [];
  const seen = new Set<string>();
  for (const record of deps.state.activations) {
    if (record.skillId !== skillId) continue;
    for (const target of record.targets) {
      const key = pathKey(target.path);
      if (seen.has(key)) continue;
      seen.add(key);
      const stat = await fs.lstat(target.path).catch(() => null);
      if (!stat || !stat.isSymbolicLink()) continue;
      const resolved = await fs.realpath(target.path).catch(() => null);
      if (!resolved || !samePath(resolved, homeReal)) continue;
      links.push({
        path: target.path,
        agentId: record.agentId,
        agentName: deps.agentName(record.agentId),
        scopeKey: record.scopeKey,
      });
    }
  }
  return links;
}

export function validateAdoptInput(input: AdoptSkillRequest): void {
  if (
    !input ||
    typeof input.skillId !== 'string' ||
    (input.agentId !== undefined && typeof input.agentId !== 'string') ||
    (input.enable !== undefined && input.agentId !== undefined)
  ) {
    throw new AppError('VALIDATION', '纳入管理参数不合法。');
  }
  if (input.enable) {
    const enable = input.enable;
    if (
      !enable ||
      typeof enable.agentId !== 'string' ||
      typeof enable.scopeKey !== 'string'
    ) {
      throw new AppError('VALIDATION', '纳入管理并启用参数不合法。');
    }
  }
}

/**
 * Run an adoption operation. The caller validates the input before enqueuing
 * (via `validateAdoptInput`) and builds `deps` inside the queue callback so
 * `deps.snapshot` reflects the state at execution time.
 */
export async function runAdoptSkill(
  deps: AdoptionDeps,
  input: AdoptSkillRequest,
): Promise<AdoptSkillResult> {
  if (input.enable) {
    const enable = input.enable;
    return adoptAndEnableCore(deps, input.skillId, enable);
  }
  return adoptSkillCore(deps, input.skillId, input.agentId);
}

/**
 * Agents that would lose their native visibility in the owner scope when
 * this copy moves, excluding the target Agent and any Agent kept visible by
 * another copy or an existing projection link.
 */
function affectedOtherReadersForAdopt(
  snapshot: Snapshot,
  skill: SkillView,
  excludeAgentId: string,
): string[] {
  return adoptEnableImpact(snapshot, skill, excludeAgentId, pathKey).otherReaders.map((agent) => agent.id);
}

async function adoptAndEnableCore(
  deps: AdoptionDeps,
  skillId: string,
  enable: AdoptEnableOptions,
): Promise<AdoptSkillResult> {
  const snapshotBefore = deps.snapshot;
  if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
  const skill = snapshotBefore.skills.find((item) => item.id === skillId);
  if (!skill) throw new AppError('NOT_FOUND', '技能已不在库存中，请刷新后重试。');
  const ownerScope = skill.ownerScope;
  if (ownerScope !== SCOPE_GLOBAL && !deps.state.workspaces.some((workspace) => workspace.id === ownerScope)) {
    throw new AppError('NOT_FOUND', '技能所属工作区不存在，无法纳入管理。');
  }
  const targetScope = enable.scopeKey;
  if (targetScope !== SCOPE_GLOBAL && !deps.state.workspaces.some((workspace) => workspace.id === targetScope)) {
    throw new AppError('NOT_FOUND', '所选工作区不存在，可能已被移除。');
  }
  if (targetScope === ownerScope) {
    throw new AppError('VALIDATION', '技能已在其归属范围内原位可见，无需纳入管理后启用。');
  }
  const targetAgent = findAdapter(deps.adapters, enable.agentId);
  if (!targetAgent) throw new AppError('NOT_FOUND', '找不到目标 Agent。');
  if (!isAgentTargetable(targetAgent)) {
    throw new AppError('VALIDATION', `尚未探测到 ${targetAgent.name} 的根目录，无法作为目标使用。`);
  }
  const primaryCopy = primarySkillCopy(skill);
  if (primaryCopy.managed) {
    throw new AppError('CONFLICT', '技能已经在管理中，请刷新后直接启用。');
  }
  const conflicts = conflictRecordsFor(deps, skill.id, targetAgent.id, targetScope);
  if (conflicts.length > 0) {
    const oldLabels = conflicts.map((record) => deps.scopeLabel(record.scopeKey)).join('、');
    throw new AppError(
      'CONFLICT',
      `「${skill.name}」已在${oldLabels}为 ${targetAgent.name} 启用；同一个 Agent 不能同时在全局和工作区使用。请先停用${oldLabels}的 ${targetAgent.name}，再把它纳入管理并在「${deps.scopeLabel(targetScope)}」启用。`,
    );
  }
  const affectedOtherIds = affectedOtherReadersForAdopt(
    snapshotBefore,
    skill,
    targetAgent.id,
  );
  const retainedReaderIds = [...affectedOtherIds];

  const adopted = await adoptSkillCore(deps, skillId);
  if (!adopted.verified || !adopted.undoToken) {
    throw new AppError('CONFLICT', '技能状态已经变化，请刷新后重试。');
  }
  const adoptionToken = adopted.undoToken;
  const managedSkill = adopted.snapshot.skills.find((item) => item.id === skill.id);
  if (!managedSkill) {
    deps.nativeUndoEntries.delete(adoptionToken);
    throw new AppError('CONFLICT', '纳入管理后没有找到该技能，请刷新后重试。');
  }

  const activations = new CompensationStack<{ agentId: string; scopeKey: string }>();
  const trackActivation = (agentId: string, scopeKey: string): void => {
    activations.defer({ agentId, scopeKey }, async () => {
      let failure: unknown;
      try {
        const touchedAgent = findAdapter(deps.adapters, agentId);
        if (touchedAgent) await disableRelation(deps, managedSkill, touchedAgent, scopeKey);
      } catch (rollbackError) {
        failure = rollbackError;
      }
      deps.resolveIssueByKey(activationIssueKey(skill.id, agentId, scopeKey), deps.now().toISOString());
      if (failure !== undefined) throw failure;
    });
  };
  let failureMessage = '';
  let failedBlocked = false;
  let finalSnapshot: Snapshot | undefined;
  try {
    const targetResult = await enableRelation(deps, managedSkill, targetAgent, targetScope);
    trackActivation(targetAgent.id, targetScope);
    if (targetResult.blockedMessage) {
      failedBlocked = true;
      throw new AppError('CONFLICT', targetResult.blockedMessage);
    }
    for (const readerId of retainedReaderIds) {
      const reader = findAdapter(deps.adapters, readerId);
      if (!reader) throw new AppError('NOT_FOUND', `找不到 Agent ${readerId}。`);
      const result = await enableRelation(deps, managedSkill, reader, ownerScope);
      trackActivation(reader.id, ownerScope);
      if (result.blockedMessage) {
        failedBlocked = true;
        throw new AppError('CONFLICT', `${reader.name}：${result.blockedMessage}`);
      }
    }
    const snapshot = await deps.reconcile();
    const targetOk =
      isRelationActive(snapshot, skill.id, targetAgent.id, targetScope) &&
      isScopeActuallyActive(snapshot, skill.id, targetAgent.id, targetScope);
    if (!targetOk) {
      throw new AppError('FS_ERROR', `${targetAgent.name} 在「${deps.scopeLabel(targetScope)}」没有验证生效。`);
    }
    for (const readerId of retainedReaderIds) {
      const readerOk =
        isRelationActive(snapshot, skill.id, readerId, ownerScope) &&
        isScopeActuallyActive(snapshot, skill.id, readerId, ownerScope);
      if (!readerOk) {
        throw new AppError(
          'FS_ERROR',
          `${deps.agentName(readerId)} 在「${deps.scopeLabel(ownerScope)}」没有保留可见。`,
        );
      }
    }
    finalSnapshot = snapshot;
  } catch (error) {
    if (!failureMessage) failureMessage = errorMessage(error);
    const rollbackIssues = await activations.rollback(
      (item, rollbackError) =>
        `${deps.agentName(item.agentId)} · ${deps.scopeLabel(item.scopeKey)}：${errorMessage(rollbackError)}`,
    );
    const entry = deps.nativeUndoEntries.get(adoptionToken);
    deps.nativeUndoEntries.delete(adoptionToken);
    if (entry) {
      try {
        const undone = await undoNativeConversion(deps, entry);
        if (!undone.verified) rollbackIssues.push(undone.message);
      } catch (rollbackError) {
        rollbackIssues.push(errorMessage(rollbackError));
      }
    } else {
      rollbackIssues.push('找不到本次纳入管理的撤销记录');
    }
    const snapshot = await deps.reconcile();
    if (rollbackIssues.length > 0) {
      throw new AppError(
        'FS_ERROR',
        `纳入管理并启用「${skill.name}」未完成，恢复原状也遇到问题：${failureMessage}；${rollbackIssues.join('；')}。请到「全部」视图确认当前目录与链接。`,
      );
    }
    return {
      verified: false,
      outcome: failedBlocked ? 'blocked' : 'broken',
      message: `未能纳入管理并启用「${skill.name}」：${failureMessage}。没有迁移，原状态已恢复。`,
      snapshot,
      originPath: adopted.originPath,
      originDisplayPath: adopted.originDisplayPath,
      managedHomePath: adopted.managedHomePath,
      managedHomeDisplayPath: adopted.managedHomeDisplayPath,
      adoptedCopies: [],
      movedProjections: [],
      stoppedAgents: [],
      enable: {
        agentId: targetAgent.id,
        agentName: targetAgent.name,
        scopeKey: targetScope,
        scopeLabel: deps.scopeLabel(targetScope),
        retainedAgents: [],
      },
    };
  }

  const entry = deps.nativeUndoEntries.get(adoptionToken);
  if (entry) {
    entry.enable = {
      agentId: targetAgent.id,
      scopeKey: targetScope,
      retainedAgentIds: [...retainedReaderIds],
      affectedReaderIds: [...affectedOtherIds],
    };
  }
  const targetScopeLabel = deps.scopeLabel(targetScope);
  const ownerLabel = deps.scopeLabel(ownerScope);
  const ref = (agentId: string, scopeKey: string): AgentScopeReferenceView => ({
    agentId,
    agentName: deps.agentName(agentId),
    scopeKey,
    scopeLabel: deps.scopeLabel(scopeKey),
  });
  const retainedAgents = retainedReaderIds.map((id) => ref(id, ownerScope));
  const targetText = `${targetAgent.name} 已在「${targetScopeLabel}」启用`;
  let readerText = '';
  if (affectedOtherIds.length > 0) {
    const names = affectedOtherIds.map((id) => deps.agentName(id)).join('、');
    readerText = ` ${names} 仍可在「${ownerLabel}」使用：已为它们在各自根目录建立指向受管本体的链接。`;
  }
  const message = `已将「${skill.name}」纳入管理；${targetText}。${readerText}`.trim();
  const enableView: AdoptEnableResultView = {
    agentId: targetAgent.id,
    agentName: targetAgent.name,
    scopeKey: targetScope,
    scopeLabel: targetScopeLabel,
    retainedAgents,
  };
  return {
    verified: true,
    outcome: 'active',
    message,
    snapshot: finalSnapshot!,
    undoToken: adoptionToken,
    originPath: adopted.originPath,
    originDisplayPath: adopted.originDisplayPath,
    managedHomePath: adopted.managedHomePath,
    managedHomeDisplayPath: adopted.managedHomeDisplayPath,
    adoptedCopies: adopted.adoptedCopies,
    movedProjections: adopted.movedProjections,
    stoppedAgents: [],
    enable: enableView,
  };
}

async function adoptSkillCore(
  deps: AdoptionDeps,
  skillId: string,
  disableAgentId?: string,
): Promise<AdoptSkillResult> {
  const snapshotBefore = deps.snapshot;
  if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
  const skill = snapshotBefore.skills.find((item) => item.id === skillId);
  if (!skill) throw new AppError('NOT_FOUND', '技能已不在库存中，请刷新后重试。');
  const ownerScope = skill.ownerScope;
  if (ownerScope !== SCOPE_GLOBAL && !deps.state.workspaces.some((workspace) => workspace.id === ownerScope)) {
    throw new AppError('NOT_FOUND', '技能所属工作区不存在，无法纳入管理。');
  }
  const copyViews = skillCopies(skill);
  const inPlaceViews = copyViews.filter((copy) => !copy.managed);
  if (inPlaceViews.length === 0) {
    return {
      verified: true,
      outcome: disableAgentId ? 'inactive' : 'active',
      message: `「${skill.name}」已经在管理中。`,
      snapshot: snapshotBefore,
      originPath: skill.homePath,
      originDisplayPath: skill.homeDisplayPath,
      managedHomePath: skill.homePath,
      managedHomeDisplayPath: skill.homeDisplayPath,
      adoptedCopies: [],
      movedProjections: [],
      stoppedAgents: [],
    };
  }

  const stoppedAgentIds: string[] = [];
  let chosenCopies: SkillCopyView[] = [];
  if (disableAgentId) {
    const agent = findAdapter(deps.adapters, disableAgentId);
    if (!agent) throw new AppError('NOT_FOUND', '找不到目标 Agent。');
    if (!isAgentTargetable(agent)) {
      throw new AppError('VALIDATION', `尚未探测到 ${agent.name} 的根目录，无法作为目标使用。`);
    }
    const cell = snapshotBefore.effective[skill.id]?.[agent.id]?.[ownerScope];
    if (!cell || !cell.visible || cell.status !== 'available' || cell.via !== 'native') {
      throw new AppError('CONFLICT', '该技能现在不是原位可见，可能已被改动；请重新检查后再试。');
    }
    const stopImpact = nativeStopImpact(
      snapshotBefore,
      { ...skill, copies: copyViews },
      agent.id,
      ownerScope,
      pathKey,
    );
    chosenCopies = stopImpact.copies;
    if (chosenCopies.length === 0) {
      throw new AppError('CONFLICT', '该 Agent 现在不是原位可见，可能已被改动；请重新检查后再试。');
    }
    stoppedAgentIds.push(...stopImpact.stoppedAgents.map((item) => item.id));
  } else {
    const primary = copyViews[0]!;
    if (primary.managed) {
      return {
        verified: true,
        outcome: 'active',
        message: `「${skill.name}」已经在管理中。`,
        snapshot: snapshotBefore,
        originPath: primary.path,
        originDisplayPath: primary.displayPath,
        managedHomePath: primary.path,
        managedHomeDisplayPath: primary.displayPath,
        adoptedCopies: [],
        movedProjections: [],
        stoppedAgents: [],
      };
    }
    chosenCopies = [primary];
  }

  const workspaceOwned = ownerScope !== SCOPE_GLOBAL;
  interface AdoptPlan {
    copy: SkillCopyView;
    isPrimary: boolean;
    sourceReal: string;
    targetHome: string;
    targetReal?: string;
    definition: SkillDefinition;
    linksToMove: Array<{ path: string; agentId: string; agentName: string; scopeKey: string }>;
    linksToRemove: Array<{ path: string; agentId: string; agentName: string; scopeKey: string }>;
  }
  const plans: AdoptPlan[] = [];
  const taken: string[] = [];
  for (const copy of chosenCopies) {
    const sourceReal = await fs.realpath(copy.path).catch(() => null);
    if (!sourceReal) throw new AppError('NOT_FOUND', '技能本体目录不存在，无法纳入管理。');
    const sourceStat = await fs.lstat(sourceReal).catch(() => null);
    if (!sourceStat || !sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
      throw new AppError('CONFLICT', '技能本体已不是实体目录，无法纳入管理；请重新检查后再试。');
    }
    const inspection = await inspectPlainDirectory(sourceReal);
    if (inspection.kind !== 'skill' || !inspection.definition || inspection.definition.name !== skill.name) {
      throw new AppError('CONFLICT', '技能本体已不是合法技能，无法纳入管理；请重新检查后再试。');
    }
    const isPrimary = samePath(copy.path, copyViews[0]!.path);
    const targetHome = isPrimary
      ? deps.primaryManagedPath(ownerScope, skill.name)
      : await pickManagedCopyPath(deps, ownerScope, skill.name, copy.originPath ?? sourceReal, taken);
    taken.push(targetHome);
    if (!isSameOrInside(deps.libraryDir, targetHome)) {
      throw new AppError('VALIDATION', '受管位置不合法。');
    }
    if (await pathExists(targetHome)) {
      throw new AppError(
        'CONFLICT',
        `受管库里已有同名目录 ${deps.display(targetHome)}，无法纳入；请先移走它后重新检查。`,
      );
    }
    const links = await projectionLinksForHome(deps, skill.id, sourceReal);
    const linksToRemove = links.filter(
      (link) => disableAgentId && link.agentId === disableAgentId && link.scopeKey === ownerScope,
    );
    const linksToMove = links.filter((link) => !linksToRemove.includes(link));
    plans.push({
      copy,
      isPrimary,
      sourceReal,
      targetHome,
      definition: inspection.definition,
      linksToMove,
      linksToRemove,
    });
  }

  const relocation = await applyRelocationPlan(
    plans.map((plan) => ({ sourceDir: plan.sourceReal, targetDir: plan.targetHome })),
  );
  const movedPlans: AdoptPlan[] = plans.slice(0, relocation.completed.length);
  if (relocation.failure) {
    const error = relocation.failure.error;
    const rollbackFailures = await deps.rollbackRelocations(
      movedPlans.map((plan) => ({ sourceDir: plan.targetHome, targetDir: plan.sourceReal })),
    );
    if (rollbackFailures.length > 0) {
      throw new AppError(
        'FS_ERROR',
        `纳入管理未完成：${errorMessage(error)}；原目录未能放回（${rollbackFailures.join('；')}），请到「全部」视图确认该技能的目录位置后再试。`,
      );
    }
    throw new AppError('FS_ERROR', `纳入管理未完成，已恢复原目录：${errorMessage(error)}`);
  }
  for (const plan of plans) {
    plan.targetReal = await fs.realpath(plan.targetHome).catch(() => plan.targetHome);
  }
  const touchedLinks: Array<{ path: string; sourceReal: string }> = [];
  try {
    for (const plan of plans) {
      for (const link of plan.linksToRemove) {
        const stat = await fs.lstat(link.path).catch(() => null);
        if (stat?.isSymbolicLink()) {
          await removeDirectoryLink(link.path);
          touchedLinks.push({ path: link.path, sourceReal: plan.sourceReal });
        }
      }
      for (const link of plan.linksToMove) {
        await removeDirectoryLink(link.path);
        touchedLinks.push({ path: link.path, sourceReal: plan.sourceReal });
        await createDirectoryLink(plan.targetReal!, link.path, deps.platform);
      }
    }
  } catch (error) {
    const restoreFailures: string[] = [];
    for (const item of touchedLinks) {
      try {
        const stat = await fs.lstat(item.path).catch(() => null);
        if (stat?.isSymbolicLink()) await removeDirectoryLink(item.path);
      } catch (rollbackError) {
        restoreFailures.push(`${deps.display(item.path)}（${errorMessage(rollbackError)}）`);
      }
    }
    restoreFailures.push(
      ...(await deps.rollbackRelocations(
        plans.map((plan) => ({ sourceDir: plan.targetHome, targetDir: plan.sourceReal })),
      )),
    );
    for (const item of touchedLinks) {
      try {
        await createDirectoryLink(item.sourceReal, item.path, deps.platform);
      } catch (rollbackError) {
        restoreFailures.push(`${deps.display(item.path)}（${errorMessage(rollbackError)}）`);
      }
    }
    if (restoreFailures.length > 0) {
      throw new AppError(
        'FS_ERROR',
        `纳入管理未完成：${errorMessage(error)}；部分目录或链接未能恢复（${restoreFailures.join('；')}），请到「全部」视图确认该技能的目录位置后再试。`,
      );
    }
    throw new AppError('FS_ERROR', `纳入管理未完成，已恢复原目录与链接：${errorMessage(error)}`);
  }

  const nowIso = deps.now().toISOString();
  const undoRecords: NativeUndoEntry['copies'] = [];
  for (const plan of plans) {
    const invocation = {
      modelInvocable: plan.definition.invocation.modelInvocable,
      userInvocable: plan.definition.invocation.userInvocable,
      note: plan.definition.invocation.note,
    };
    const managedReal = plan.targetReal!;
    if (workspaceOwned) {
      const recordId = plan.isPrimary ? skill.id : randomId('wscopy', 8);
      const existingRecord = deps.state.managedWorkspaceSkills.find((item) => item.id === recordId);
      if (existingRecord) {
        existingRecord.homePath = managedReal;
        existingRecord.originPath = plan.sourceReal;
        existingRecord.description = plan.definition.description;
        existingRecord.invocation = invocation;
        existingRecord.updatedAt = nowIso;
      } else {
        const record: ManagedWorkspaceSkillRecord = {
          id: recordId,
          ...(plan.isPrimary ? {} : { skillId: skill.id }),
          ownerScope,
          name: skill.name,
          description: plan.definition.description,
          homePath: managedReal,
          originPath: plan.sourceReal,
          invocation,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        deps.state.managedWorkspaceSkills.push(record);
      }
      undoRecords.push({
        originalHomePath: plan.sourceReal,
        managedHomePath: managedReal,
        recordId,
        recordKind: 'workspace',
      });
    } else {
      const recordId = plan.isPrimary ? skill.id : randomId('lcopy', 8);
      const existingRecord = deps.state.localSkills.find((item) => item.id === recordId);
      if (existingRecord) {
        existingRecord.homePath = managedReal;
        existingRecord.originPath = plan.sourceReal;
        existingRecord.description = plan.definition.description;
        existingRecord.invocation = invocation;
        existingRecord.updatedAt = nowIso;
      } else {
        const record: LocalSkillRecord = {
          id: recordId,
          ...(plan.isPrimary ? {} : { skillId: skill.id }),
          name: skill.name,
          description: plan.definition.description,
          homePath: managedReal,
          invocation,
          originPath: plan.sourceReal,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        deps.state.localSkills.push(record);
      }
      undoRecords.push({
        originalHomePath: plan.sourceReal,
        managedHomePath: managedReal,
        recordId,
        recordKind: 'local',
      });
    }
  }
  deps.markPendingDirty();
  const snapshot = await deps.reconcile();
  const stoppedAgents: StoppedAgentView[] = stoppedAgentIds.map((id) => ({
    agentId: id,
    agentName: deps.agentName(id),
  }));
  const stillVisibleIds = disableAgentId
    ? stoppedAgentIds.filter((id) => Boolean(snapshot.effective[skill.id]?.[id]?.[ownerScope]?.visible))
    : [];
  const verified = disableAgentId
    ? stillVisibleIds.length === 0
    : Boolean(snapshot.skills.some((item) => item.id === skill.id));
  const adoptedCopies: AdoptedCopyInfo[] = plans.map((plan) => ({
    originPath: plan.sourceReal,
    originDisplayPath: deps.display(plan.sourceReal),
    managedHomePath: plan.targetReal!,
    managedHomeDisplayPath: deps.display(plan.targetReal!),
  }));
  const movedProjections: ConvertedProjectionView[] = plans.flatMap((plan) =>
    plan.linksToMove.map((link) => ({
      agentId: link.agentId,
      agentName: link.agentName,
      path: link.path,
      displayPath: deps.display(link.path),
    })),
  );
  let message: string;
  if (disableAgentId) {
    const stoppedNames = stoppedAgents.map((item) => item.agentName).join('、');
    const clickedName = deps.agentName(disableAgentId);
    if (verified) {
      if (plans.length > 1) {
        message = `已纳入管理并停用 ${stoppedNames} 对「${skill.name}」的原位可见（共迁入 ${plans.length} 个目录）；目录已迁入受管库。`;
      } else if (stoppedAgents.length > 1) {
        message = `已纳入管理并停用 ${stoppedNames} 对「${skill.name}」的原位可见（它们共用同一个目录）；本体已迁入受管库。`;
      } else {
        message = `已纳入管理并停用 ${clickedName} 对「${skill.name}」的原位可见；本体已迁入受管库。`;
      }
    } else {
      const remainNames = stillVisibleIds.map((id) => deps.agentName(id)).join('、');
      message = `「${skill.name}」的本体已迁入受管库，但 ${remainNames} 仍能读到同名技能，请查看检查器。`;
    }
  } else {
    message = `已将「${skill.name}」纳入管理，本体已迁入受管库；现在可以对任意范围启用。`;
  }
  let undoToken: string | undefined;
  if (verified) {
    undoToken = randomId('undo', 8);
    deps.nativeUndoEntries.set(undoToken, {
      skillId: skill.id,
      stoppedAgentIds,
      copies: undoRecords,
      createdAt: nowIso,
    });
    while (deps.nativeUndoEntries.size > MAX_UNDO_ENTRIES) {
      const oldestKey = deps.nativeUndoEntries.keys().next().value as string | undefined;
      if (!oldestKey) break;
      deps.nativeUndoEntries.delete(oldestKey);
    }
  }
  return {
    verified,
    outcome: verified ? (disableAgentId ? 'inactive' : 'active') : stillVisibleIds.length > 0 ? 'partial' : 'broken',
    message,
    snapshot,
    ...(undoToken ? { undoToken } : {}),
    originPath: adoptedCopies[0]!.originPath,
    originDisplayPath: adoptedCopies[0]!.originDisplayPath,
    managedHomePath: adoptedCopies[0]!.managedHomePath,
    managedHomeDisplayPath: adoptedCopies[0]!.managedHomeDisplayPath,
    adoptedCopies,
    movedProjections,
    stoppedAgents,
  };
}

export async function runUndoNativeConversion(
  deps: AdoptionDeps,
  entry: NativeUndoEntry,
): Promise<ActivationResult> {
  return undoNativeConversion(deps, entry);
}

async function undoNativeConversion(
  deps: AdoptionDeps,
  entry: NativeUndoEntry,
): Promise<ActivationResult> {
  const snapshotBefore = deps.snapshot;
  if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
  const entries: NativeUndoEntry['copies'] = entry.copies;
  const recordIds = new Set(entries.map((item) => item.recordId));
  const anyRecord =
    deps.state.localSkills.find((item) => recordIds.has(item.id)) ??
    deps.state.managedWorkspaceSkills.find((item) => recordIds.has(item.id));
  if (!anyRecord) throw new AppError('UNDO_EXPIRED', '托管记录已不存在，无法撤销。');
  const skillName = anyRecord.name;

  const cleanupIssues: string[] = [];
  const currentSkill = snapshotBefore.skills.find((item) => item.id === entry.skillId);
  const cleanup: Array<{ agentId: string; scopeKey: string }> = entry.enable
    ? [
        { agentId: entry.enable.agentId, scopeKey: entry.enable.scopeKey },
        ...entry.enable.retainedAgentIds.map((agentId) => ({
          agentId,
          scopeKey: currentSkill?.ownerScope ?? '',
        })),
      ]
    : [];
  const cleanupDone: Array<{ agentId: string; scopeKey: string }> = [];
  for (const item of cleanup) {
    const agent = findAdapter(deps.adapters, item.agentId);
    if (!currentSkill || !agent || !item.scopeKey) {
      cleanupIssues.push(
        `${deps.agentName(item.agentId)} · ${item.scopeKey ? deps.scopeLabel(item.scopeKey) : '原范围'}：找不到要撤回的启用`,
      );
      continue;
    }
    try {
      await disableRelation(deps, currentSkill, agent, item.scopeKey);
      cleanupDone.push(item);
    } catch (error) {
      cleanupIssues.push(
        `${agent.name} · ${deps.scopeLabel(item.scopeKey)}：${errorMessage(error)}`,
      );
    }
  }

  const restoreCleanupAfterFailure = async (): Promise<string[]> => {
    const issues: string[] = [];
    if (!entry.enable || !currentSkill) return issues;
    for (const item of cleanupDone) {
      const agent = findAdapter(deps.adapters, item.agentId);
      if (!agent || !item.scopeKey) continue;
      try {
        const restored = await enableRelation(deps, currentSkill, agent, item.scopeKey);
        if (restored.blockedMessage) {
          issues.push(`${agent.name} · ${deps.scopeLabel(item.scopeKey)}：${restored.blockedMessage}`);
        }
      } catch (restoreError) {
        issues.push(`${agent.name} · ${deps.scopeLabel(item.scopeKey)}：${errorMessage(restoreError)}`);
      }
    }
    return issues;
  };

  const combinedUndoFailure = async (
    reason: string,
    problems: string[],
    reconcile: boolean,
  ): Promise<ActivationResult> => {
    const restoreProblems = await restoreCleanupAfterFailure();
    const allProblems = [...cleanupIssues, ...problems, ...restoreProblems];
    let snapshot = snapshotBefore;
    if (reconcile) {
      try {
        snapshot = await deps.reconcile();
      } catch {
        snapshot = snapshotBefore;
      }
    }
    const enable = entry.enable!;
    let stateText = '请到「全部」视图确认当前目录与链接';
    if (reconcile) {
      const parts = [
        `「${deps.scopeLabel(enable.scopeKey)}」：${
          isScopeActuallyActive(snapshot, entry.skillId, enable.agentId, enable.scopeKey)
            ? '已生效'
            : '未生效'
        }`,
        ...enable.affectedReaderIds.map(
          (agentId) =>
            `${deps.agentName(agentId)}：${
              isScopeActuallyActive(snapshot, entry.skillId, agentId, currentSkill?.ownerScope ?? '')
                ? '可见'
                : '不可见'
            }`,
        ),
      ];
      stateText = parts.join('；');
    }
    return {
      verified: false,
      outcome: 'broken',
      message: `撤销未完成：${reason}${allProblems.length > 0 ? `；${allProblems.join('；')}` : ''}。当前状态：${stateText}。`,
      snapshot,
    };
  };

  interface UndoPlan {
    managedReal: string;
    original: string;
    restoredReal?: string;
    projections: Array<{ path: string; agentId: string; agentName: string; scopeKey: string }>;
  }
  const plans: UndoPlan[] = [];
  try {
    for (const item of entries) {
      const managedReal = await fs.realpath(item.managedHomePath).catch(() => null);
      if (!managedReal) throw new AppError('NOT_FOUND', '受管库中的本体目录已不存在，无法撤销。');
      if (!samePath(managedReal, item.managedHomePath)) {
        throw new AppError('CONFLICT', '受管库中的本体位置已变化，无法自动撤销。');
      }
      const originalStat = await fs.lstat(item.originalHomePath).catch(() => null);
      if (originalStat) {
        throw new AppError(
          'CONFLICT',
          `原位置 ${deps.display(item.originalHomePath)} 已被占用，无法撤销；请先移走该位置的内容。`,
        );
      }
      await ensureDir(path.dirname(item.originalHomePath));
      plans.push({ managedReal, original: item.originalHomePath, projections: [] });
    }
  } catch (precheckError) {
    const restoreProblems = await restoreCleanupAfterFailure();
    if (cleanupIssues.length > 0 || restoreProblems.length > 0) {
      throw new AppError(
        'FS_ERROR',
        `${errorMessage(precheckError)}；撤回前未能恢复部分启用（${[...cleanupIssues, ...restoreProblems].join('；')}）。`,
      );
    }
    throw precheckError;
  }
  for (const plan of plans) {
    plan.projections = await projectionLinksForHome(deps, entry.skillId, plan.managedReal);
  }

  const relocation = await applyRelocationPlan(
    plans.map((plan) => ({ sourceDir: plan.managedReal, targetDir: plan.original })),
  );
  if (relocation.failure) {
    const error = relocation.failure.error;
    const rollbackFailures = await deps.rollbackRelocations(
      plans.map((plan) => ({ sourceDir: plan.original, targetDir: plan.managedReal })),
    );
    if (entry.enable) {
      return await combinedUndoFailure(
        errorMessage(error),
        rollbackFailures.length > 0 ? [`部分目录未能恢复到原状：${rollbackFailures.join('；')}`] : [],
        rollbackFailures.length === 0,
      );
    }
    if (rollbackFailures.length > 0) {
      throw new AppError(
        'FS_ERROR',
        `撤销未完成：${errorMessage(error)}；部分目录未能恢复到原状（${rollbackFailures.join('；')}），请到「全部」视图确认该技能的副本位置。`,
      );
    }
    throw new AppError('FS_ERROR', `撤销未完成，已保持托管状态：${errorMessage(error)}`);
  }
  for (const plan of plans) {
    plan.restoredReal = await fs.realpath(plan.original).catch(() => plan.original);
  }
  const touched: Array<{ path: string; managedReal: string }> = [];
  try {
    for (const plan of plans) {
      for (const link of plan.projections) {
        await removeDirectoryLink(link.path);
        touched.push({ path: link.path, managedReal: plan.managedReal });
        await createDirectoryLink(plan.restoredReal!, link.path, deps.platform);
      }
    }
  } catch (error) {
    const restoreFailures: string[] = [];
    for (const item of touched) {
      try {
        const stat = await fs.lstat(item.path).catch(() => null);
        if (stat?.isSymbolicLink()) await removeDirectoryLink(item.path);
      } catch (rollbackError) {
        restoreFailures.push(`${deps.display(item.path)}（${errorMessage(rollbackError)}）`);
      }
    }
    restoreFailures.push(
      ...(await deps.rollbackRelocations(
        plans.map((plan) => ({ sourceDir: plan.original, targetDir: plan.managedReal })),
      )),
    );
    for (const item of touched) {
      try {
        await createDirectoryLink(item.managedReal, item.path, deps.platform);
      } catch (rollbackError) {
        restoreFailures.push(`${deps.display(item.path)}（${errorMessage(rollbackError)}）`);
      }
    }
    if (entry.enable) {
      return await combinedUndoFailure(
        errorMessage(error),
        restoreFailures.length > 0
          ? [`部分目录或链接未能恢复：${restoreFailures.join('；')}`]
          : [],
        restoreFailures.length === 0,
      );
    }
    if (restoreFailures.length > 0) {
      throw new AppError(
        'FS_ERROR',
        `撤销未完成：${errorMessage(error)}；部分目录或链接未能恢复（${restoreFailures.join('；')}），请到「全部」视图确认该技能的副本位置。`,
      );
    }
    throw new AppError('FS_ERROR', `撤销未完成，已保持托管状态：${errorMessage(error)}`);
  }
  deps.state.managedWorkspaceSkills = deps.state.managedWorkspaceSkills.filter(
    (item) => !recordIds.has(item.id),
  );
  deps.state.localSkills = deps.state.localSkills.filter((item) => !recordIds.has(item.id));
  deps.markPendingDirty();
  const snapshot = await deps.reconcile();
  const restoredSkill = snapshot.skills.find((item) => item.id === entry.skillId);
  const restoredAll = plans.every((plan) =>
    Boolean(
      restoredSkill?.copies.some((copy) => !copy.managed && samePath(copy.path, plan.restoredReal!)),
    ),
  );
  const restoredShown = plans.map((plan) => deps.display(plan.restoredReal!));
  const shownText =
    restoredShown.length > 2
      ? `${restoredShown.slice(0, 2).join('、')} 等 ${restoredShown.length} 个目录`
      : restoredShown.join('、');

  if (!entry.enable) {
    const stoppedNames = entry.stoppedAgentIds.map((id) => deps.agentName(id)).join('、');
    const message = stoppedNames
      ? `已撤销：「${skillName}」已迁回 ${shownText}，${stoppedNames} 恢复原位可见。`
      : `已撤销纳入管理：「${skillName}」已迁回 ${shownText}。`;
    return {
      verified: Boolean(restoredSkill) && restoredAll,
      outcome: 'active',
      message,
      snapshot,
    };
  }

  const enable = entry.enable;
  const targetAgentName = deps.agentName(enable.agentId);
  const targetScopeLabel = deps.scopeLabel(enable.scopeKey);
  const ownerScope = restoredSkill?.ownerScope ?? '';
  const newTargetGone = !snapshot.activations.some(
    (item) =>
      item.skillId === entry.skillId &&
      item.agentId === enable.agentId &&
      item.scopeKey === enable.scopeKey,
  );
  const retainedGone = enable.retainedAgentIds.every(
    (agentId) =>
      !snapshot.activations.some(
        (item) =>
          item.skillId === entry.skillId && item.agentId === agentId && item.scopeKey === ownerScope,
      ),
  );
  const readersRestored =
    Boolean(ownerScope) &&
    enable.affectedReaderIds.every((agentId) =>
      isScopeActuallyActive(snapshot, entry.skillId, agentId, ownerScope),
    );
  const problems = [...cleanupIssues];
  if (!restoredAll) problems.push('本体没有完全迁回原位置');
  if (!newTargetGone) problems.push(`${targetAgentName} 在「${targetScopeLabel}」的新链接未移除`);
  if (!retainedGone) problems.push('保留链接未全部移除');
  if (!readersRestored) problems.push('受影响的 Agent 没有全部恢复原位可见');
  const verified = problems.length === 0;
  if (verified) {
    const affectedNames = enable.affectedReaderIds.map((id) => deps.agentName(id)).join('、');
    const parts = [
      `已撤销：已撤回 ${targetAgentName} 在「${targetScopeLabel}」的启用，本体已迁回原位置`,
      ...(affectedNames ? [`${affectedNames} 恢复原位可见`] : []),
    ];
    const message = `${parts.join('；')}。`;
    return { verified: true, outcome: 'active', message, snapshot };
  }
  const actual: string[] = [
    `${targetScopeLabel}：${isScopeActuallyActive(snapshot, entry.skillId, enable.agentId, enable.scopeKey) ? '仍生效' : '未生效'}`,
    ...(ownerScope
      ? enable.affectedReaderIds.map(
          (agentId) =>
            `${deps.agentName(agentId)}：${
              isScopeActuallyActive(snapshot, entry.skillId, agentId, ownerScope) ? '可见' : '不可见'
            }`,
        )
      : []),
  ];
  return {
    verified: false,
    outcome: 'broken',
    message: `撤销未完成：${problems.join('；')}。当前状态：${actual.join('；')}。`,
    snapshot,
  };
}
