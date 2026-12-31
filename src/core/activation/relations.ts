import fs from 'node:fs/promises';
import path from 'node:path';
import type { SkillCopyView, SkillView } from '@shared/contracts';
import { conflictingRelations, skillCopies } from '@shared/skill-rules';
import {
  getPrimaryMaterializeRoot,
  getRootsForContext,
  type AgentRuntime,
  type RootRuntime,
} from '../adapters';
import { AppError, errorMessage } from '../errors';
import { classifyLinkTarget, createDirectoryLink, ensureDir, removeDirectoryLink } from '../fs-ops';
import { activationIssueKey, type IssueInput } from '../issues';
import { pathKey, samePath } from '../paths';
import type { ActivationTargetParams } from '../scan/activation-targets';
import { SCOPE_GLOBAL } from '../scan/claims';
import { inspectLinkedDirectory, inspectPlainDirectory } from '../scan/inspection';
import type { ActivationRecord, ConfigState } from '../store';

export interface ActivationRelationsDeps {
  state: ConfigState;
  adapters: AgentRuntime[];
  platform: NodeJS.Platform;
  now: () => Date;
  display: (input: string) => string;
  scopeLabel: (scopeKey: string) => string;
  markPendingDirty: () => void;
  upsertIssue: (input: IssueInput, nowIso: string) => boolean;
  resolveIssueByKey: (key: string, nowIso: string) => boolean;
  addActivationTarget: (params: ActivationTargetParams) => boolean;
}

function rootRuntimeFor(
  deps: ActivationRelationsDeps,
  agent: AgentRuntime,
  scopeKey: string,
  rootPath: string,
): RootRuntime | undefined {
  return getRootsForContext(agent, scopeKey, deps.state.workspaces).find((root) =>
    samePath(root.rootPath, rootPath),
  );
}

function markActivationBlocked(
  deps: ActivationRelationsDeps,
  params: {
    skill: SkillView;
    agent: AgentRuntime;
    scopeKey: string;
    detail: string;
    nowIso: string;
  },
): void {
  const { skill, agent, scopeKey, detail, nowIso } = params;
  const key = activationIssueKey(skill.id, agent.id, scopeKey);
  deps.upsertIssue(
    {
      key,
      kind: 'activation-blocked',
      severity: 'warning',
      title: `「${skill.name}」未能为 ${agent.name} 启用`,
      body: `${agent.name} · ${deps.scopeLabel(scopeKey)}：${detail}`,
      sourceId: skill.remote?.sourceId,
      sourceLabel: skill.remote?.label,
      skillId: skill.id,
      skillName: skill.name,
      agentId: agent.id,
      scopeKey,
      actions: [],
    },
    nowIso,
  );
}

export function skillHomePaths(skill: SkillView): string[] {
  return skillCopies(skill).map((copy) => copy.path);
}

/**
 * Copy a new projection should link to: the copy that came from (or still
 * lives in) one of this Agent's roots for the scope, else the primary copy.
 */
export function targetCopyForEnable(
  deps: ActivationRelationsDeps,
  skill: SkillView,
  agent: AgentRuntime,
  scopeKey: string,
): SkillCopyView {
  const copies = skillCopies(skill);
  for (const root of getRootsForContext(agent, scopeKey, deps.state.workspaces)) {
    const target = path.join(root.rootPath, skill.name);
    const match = copies.find(
      (copy) => samePath(copy.path, target) || (copy.originPath ? samePath(copy.originPath, target) : false),
    );
    if (match) return match;
  }
  return copies[0]!;
}

export async function enableRelation(
  deps: ActivationRelationsDeps,
  skill: SkillView,
  agent: AgentRuntime,
  scopeKey: string,
): Promise<{ changed: boolean; blockedMessage?: string }> {
  const nowIso = deps.now().toISOString();
  const home = targetCopyForEnable(deps, skill, agent, scopeKey).path;
  const homes = skillHomePaths(skill);
  const homeStat = await fs.stat(home).catch(() => null);
  if (!homeStat || !homeStat.isDirectory()) {
    throw new AppError('NOT_FOUND', '技能本体目录不存在，无法创建投影。请先刷新技能状态或采用上游版本。');
  }
  const primary = getPrimaryMaterializeRoot(agent, scopeKey, deps.state.workspaces);
  if (!primary) {
    throw new AppError('VALIDATION', '该 Agent 在此作用域没有可写入的物化根目录。');
  }
  const existing = deps.state.activations.find(
    (item) => item.skillId === skill.id && item.agentId === agent.id && item.scopeKey === scopeKey,
  );

  if (existing) {
    const blockedMessages: string[] = [];
    let changed = false;
    if (existing.targets.length === 0) {
      const root = rootRuntimeFor(deps, agent, scopeKey, primary.rootPath);
      if (!root) throw new AppError('VALIDATION', '找不到物化根目录的适配器声明。');
      const targetPath = path.join(primary.rootPath, skill.name);
      await ensureDir(primary.rootPath);
      await createDirectoryLink(home, targetPath, deps.platform);
      deps.addActivationTarget({
        skillId: skill.id,
        skillName: skill.name,
        agentId: agent.id,
        scopeKey,
        targetPath,
        root,
        createdBy: 'app',
        nowIso,
      });
      changed = true;
    }
    for (const target of existing.targets) {
      const state = await classifyLinkTarget(target.path, homes);
      if (state.status === 'active') continue;
      if (state.status === 'blocked') {
        blockedMessages.push(`${deps.display(target.path)}：${state.message}`);
        continue;
      }
      try {
        await createDirectoryLink(home, target.path, deps.platform);
        target.createdBy = 'app';
        changed = true;
      } catch (error) {
        blockedMessages.push(`${deps.display(target.path)}：${errorMessage(error)}`);
      }
    }
    if (changed) deps.markPendingDirty();
    if (changed) deps.resolveIssueByKey(activationIssueKey(skill.id, agent.id, scopeKey), nowIso);
    return {
      changed,
      ...(blockedMessages.length > 0 ? { blockedMessage: blockedMessages.join('；') } : {}),
    };
  }

  const targetPath = path.join(primary.rootPath, skill.name);
  const existingEntry = await fs.lstat(targetPath).catch(() => null);
  if (existingEntry) {
    if (existingEntry.isSymbolicLink()) {
      const linkState = await classifyLinkTarget(targetPath, homes);
      if (linkState.status === 'active') {
        const root = rootRuntimeFor(deps, agent, scopeKey, primary.rootPath);
        if (!root) throw new AppError('VALIDATION', '找不到物化根目录的适配器声明。');
        const changed = deps.addActivationTarget({
          skillId: skill.id,
          skillName: skill.name,
          agentId: agent.id,
          scopeKey,
          targetPath,
          root,
          createdBy: 'existing',
          nowIso,
        });
        if (changed) deps.markPendingDirty();
        deps.resolveIssueByKey(activationIssueKey(skill.id, agent.id, scopeKey), nowIso);
        return { changed };
      }
      const targetLabel = deps.display(targetPath);
      const skillLabel = `${skill.name}（${deps.display(home)}）`;
      if (skill.ownerScope !== SCOPE_GLOBAL) {
        const copy = await inspectLinkedDirectory(targetPath);
        if (copy.kind === 'skill' && copy.definition?.name === skill.name) {
          return {
            changed: false,
            blockedMessage: `${targetLabel} 已经链接到另一份同名的 ${skill.name}，${agent.name} 会直接读取它，无需启用。若要改读 SkillShelf 里的 ${skillLabel}，请先把 ${targetLabel} 这个链接改名或移走。`,
          };
        }
      }
      const detail = linkState.message.startsWith('目标链接指向其他位置')
        ? `${targetLabel} 已经链接到另一份技能，SkillShelf 没有覆盖它。要让 SkillShelf 里的 ${skillLabel} 在 ${agent.name} 生效，请先把 ${targetLabel} 这个链接改名或移走。`
        : `${targetLabel} 已被其他内容占用，SkillShelf 没有覆盖它。要让 SkillShelf 里的 ${skillLabel} 在 ${agent.name} 生效，请先把 ${targetLabel} 改名或移走。`;
      markActivationBlocked(deps, { skill, agent, scopeKey, detail, nowIso });
      return { changed: false, blockedMessage: detail };
    }
    if (existingEntry.isDirectory() && homes.some((item) => samePath(targetPath, item))) {
      throw new AppError('VALIDATION', '技能本体直接位于该 Agent 根目录中，无需也无法再创建投影。');
    }
    if (existingEntry.isDirectory() && skill.ownerScope !== SCOPE_GLOBAL) {
      const copy = await inspectPlainDirectory(targetPath);
      if (copy.kind === 'skill' && copy.definition?.name === skill.name) {
        return {
          changed: false,
          blockedMessage: `${deps.display(targetPath)} 里已有一份同名的 ${skill.name} 文件夹，${agent.name} 会直接读取它，无需启用。若要改读 SkillShelf 里的 ${skill.name}（${deps.display(home)}），请先把 ${deps.display(targetPath)} 改名或移走。`,
        };
      }
    }
    const detail = existingEntry.isDirectory()
      ? `${deps.display(targetPath)} 里已有一份同名的 ${skill.name} 文件夹，SkillShelf 没有覆盖它。要让 SkillShelf 里的 ${skill.name}（${deps.display(home)}）在 ${agent.name} 生效，请先把 ${deps.display(targetPath)} 这个文件夹改名或移走。`
      : `${deps.display(targetPath)} 被另一个文件占用，SkillShelf 没有覆盖它。要让 SkillShelf 里的 ${skill.name}（${deps.display(home)}）在 ${agent.name} 生效，请先移走 ${deps.display(targetPath)} 这个文件。`;
    markActivationBlocked(deps, { skill, agent, scopeKey, detail, nowIso });
    return { changed: false, blockedMessage: detail };
  }

  const root = rootRuntimeFor(deps, agent, scopeKey, primary.rootPath);
  if (!root) throw new AppError('VALIDATION', '找不到物化根目录的适配器声明。');
  try {
    await ensureDir(primary.rootPath);
    await createDirectoryLink(home, targetPath, deps.platform);
  } catch (error) {
    const detail = `${deps.display(targetPath)}：${errorMessage(error)}`;
    markActivationBlocked(deps, { skill, agent, scopeKey, detail, nowIso });
    return { changed: false, blockedMessage: detail };
  }
  deps.addActivationTarget({
    skillId: skill.id,
    skillName: skill.name,
    agentId: agent.id,
    scopeKey,
    targetPath,
    root,
    createdBy: 'app',
    nowIso,
  });
  deps.markPendingDirty();
  deps.resolveIssueByKey(activationIssueKey(skill.id, agent.id, scopeKey), nowIso);
  return { changed: true };
}

export async function disableRelation(
  deps: ActivationRelationsDeps,
  skill: SkillView,
  agent: AgentRuntime,
  scopeKey: string,
): Promise<{ changed: boolean; note?: string }> {
  const nowIso = deps.now().toISOString();
  const roots = getRootsForContext(agent, scopeKey, deps.state.workspaces).filter((root) =>
    scopeKey === SCOPE_GLOBAL
      ? root.rootScope === 'global'
      : root.rootScope === 'workspace' && root.workspaceId === scopeKey,
  );
  const existing = deps.state.activations.find(
    (item) => item.skillId === skill.id && item.agentId === agent.id && item.scopeKey === scopeKey,
  );
  const homes = skillHomePaths(skill);
  const homeReals = await Promise.all(
    homes.map(async (home) => fs.realpath(home).catch(() => path.resolve(home))),
  );
  const isAnyHomePath = (candidate: string): boolean =>
    homes.some((home) => samePath(candidate, home)) || homeReals.some((real) => samePath(candidate, real));

  // If a skill directory lives directly inside a root, it is native visibility
  // and cannot be turned off without touching the directory; refuse explicitly.
  for (const root of roots) {
    const candidate = path.join(root.rootPath, skill.name);
    const stat = await fs.lstat(candidate).catch(() => null);
    if (!stat) continue;
    if (!stat.isSymbolicLink() && stat.isDirectory() && isAnyHomePath(candidate)) {
      throw new AppError(
        'CONFLICT',
        `技能本体直接位于 ${agent.name} 的扫描目录中，无法仅通过移除投影停用；请在检查器激活矩阵中点击该格，托管本体后停用。`,
      );
    }
  }

  const candidatePaths = new Set<string>();
  for (const target of existing?.targets ?? []) candidatePaths.add(pathKey(target.path));
  for (const root of roots) candidatePaths.add(pathKey(path.join(root.rootPath, skill.name)));

  let changed = false;
  let removedCount = 0;
  let note: string | undefined;
  const leftover: string[] = [];
  for (const key of candidatePaths) {
    const candidate = existing?.targets.find((target) => pathKey(target.path) === key)?.path ?? key;
    let stat;
    try {
      stat = await fs.lstat(candidate);
    } catch {
      continue;
    }
    if (!stat.isSymbolicLink()) {
      if (stat.isDirectory() && isAnyHomePath(candidate)) {
        throw new AppError('CONFLICT', '目标位置是技能本体实体目录，无法停用。');
      }
      leftover.push(deps.display(candidate));
      continue;
    }
    let resolved: string | null = null;
    try {
      resolved = await fs.realpath(candidate);
    } catch {
      resolved = null;
    }
    if (resolved && !isAnyHomePath(resolved)) {
      leftover.push(deps.display(candidate));
      continue;
    }
    await removeDirectoryLink(candidate);
    removedCount += 1;
    changed = true;
  }
  if (removedCount === 0 && existing && existing.targets.some((target) => !leftover.includes(deps.display(target.path)))) {
    // Every recorded target was already missing; removing the stale record
    // still changes app state and is undoable.
  }
  if (existing) {
    const index = deps.state.activations.findIndex((item) => item.id === existing.id);
    if (index >= 0) {
      deps.state.activations.splice(index, 1);
      changed = true;
      deps.markPendingDirty();
    }
    deps.resolveIssueByKey(activationIssueKey(skill.id, agent.id, scopeKey), nowIso);
  }
  if (leftover.length > 0) {
    note = `以下同名位置不是指向本体的投影，未被触碰：${leftover.join('、')}`;
  }
  if (changed) deps.markPendingDirty();
  return { changed, ...(note ? { note } : {}) };
}

/** Relations of the same (skill × Agent) that would conflict with enabling in `scopeKey`. */
export function conflictRecordsFor(
  deps: ActivationRelationsDeps,
  skillId: string,
  agentId: string,
  scopeKey: string,
): ActivationRecord[] {
  return conflictingRelations(deps.state.activations, skillId, agentId, scopeKey);
}

export async function restoreRelationsDetailed(
  deps: ActivationRelationsDeps,
  skill: SkillView,
  agent: AgentRuntime,
  scopeKeys: string[],
): Promise<Map<string, string>> {
  const failures = new Map<string, string>();
  for (const oldScope of scopeKeys) {
    try {
      const result = await enableRelation(deps, skill, agent, oldScope);
      if (result.blockedMessage) failures.set(oldScope, result.blockedMessage);
    } catch (error) {
      failures.set(oldScope, errorMessage(error));
    }
  }
  return failures;
}
