import path from 'node:path';
import type {
  Issue,
  MutationResult,
  ResolveIssueRequest,
  Snapshot,
} from '@shared/contracts';
import { AppError, errorMessage } from '../errors';
import { pathExists, publishSkillHome } from '../fs-ops';
import { skillIssueKey, sourceIssueKey } from '../issues';
import {
  ensureMirror,
  mirrorDirFor,
  parsedForSource,
  type SourceDeps,
} from '../sources/operations';
import {
  buildManifestFromDirectory,
  type Manifest,
  type SkillDefinition,
} from '../skills';
import type { ConfigState } from '../store';
import {
  inspectUpstreamSkill,
  loadUpstreamSkillContents,
  UpstreamSkillError,
} from '../upstream';

export interface IssueActionDeps {
  state: ConfigState;
  libraryDir: string;
  now: () => Date;
  enqueue<T>(operation: () => Promise<T>): Promise<T>;
  reconcile(): Promise<Snapshot>;
  runRefreshJob<T>(job: () => Promise<T>): Promise<T>;
  sourceDeps(): SourceDeps;
  markPendingDirty(): void;
  resolveIssueByKey(key: string, nowIso: string): boolean;
}

async function keepLocalForIssue(deps: IssueActionDeps, issue: Issue): Promise<MutationResult> {
  return deps.enqueue(async () => {
    const nowIso = deps.now().toISOString();
    const current = deps.state.issues.find((item) => item.id === issue.id);
    if (!current || current.status !== 'open') {
      throw new AppError('CONFLICT', '该待处理项已经解决。');
    }
    const record = deps.state.remoteSkills.find((item) => item.id === issue.skillId);
    if (!record) throw new AppError('NOT_FOUND', '找不到对应的远端技能记录。');
    let manifest: Manifest;
    try {
      manifest = await buildManifestFromDirectory(record.homePath);
    } catch (error) {
      throw new AppError(
        'FS_ERROR',
        `无法读取本地本体，不能保留本地改动：${errorMessage(error)}。如果本体目录缺失，请采用上游版本。`,
      );
    }
    if (!manifest.some((entry) => entry.path === 'SKILL.md')) {
      throw new AppError('FS_ERROR', '本地本体缺少 SKILL.md，无法保留；请采用上游版本恢复。');
    }
    record.manifest = manifest;
    record.localOverride = true;
    record.lastError = undefined;
    record.pendingUpstreamCommit = undefined;
    record.upstreamRemoved = false;
    record.status = 'local-retained';
    record.statusDetail = '已保留本地改动；自动更新已暂停。';
    record.lastCheckedAt = nowIso;
    record.updatedAt = nowIso;
    deps.markPendingDirty();
    deps.resolveIssueByKey(skillIssueKey(record.id), nowIso);
    const snapshot = await deps.reconcile();
    return {
      snapshot,
      message: `已保留「${record.name}」的本地改动；该技能将暂停自动更新，不再被上游覆盖。`,
    };
  });
}

async function adoptUpstreamForIssue(deps: IssueActionDeps, issue: Issue): Promise<MutationResult> {
  if (!issue.skillId) throw new AppError('VALIDATION', '该待处理项没有关联技能。');
  const record0 = deps.state.remoteSkills.find((item) => item.id === issue.skillId);
  if (!record0) throw new AppError('NOT_FOUND', '找不到对应的远端技能记录。');
  const source0 = deps.state.sources.find((item) => item.id === record0.sourceId);
  if (!source0) throw new AppError('NOT_FOUND', '找不到对应的远端来源。');
  const sourceDeps = deps.sourceDeps();
  const parsed = parsedForSource(source0);
  const mirrorDir = mirrorDirFor(sourceDeps, parsed);
  let fetchError: unknown = null;
  try {
    await ensureMirror(sourceDeps, parsed);
  } catch (error) {
    fetchError = error;
  }

  let commit: string;
  let resolvedRef: string;
  let contents: Awaited<ReturnType<typeof loadUpstreamSkillContents>>;
  let upstreamDefinition: SkillDefinition | undefined;
  try {
    const hasCache = await pathExists(path.join(mirrorDir, 'HEAD'));
    if (!hasCache) throw fetchError ?? new AppError('GIT_FAILED', '本地没有可用的仓库缓存。');
    if (fetchError) {
      const cached = source0.lastCommit ?? record0.appliedCommit;
      commit = await sourceDeps.git.resolveCommit(mirrorDir, cached);
      resolvedRef = source0.resolvedRef;
    } else {
      const head = await sourceDeps.git.headRef(mirrorDir);
      commit = await sourceDeps.git.resolveCommit(mirrorDir, source0.ref);
      resolvedRef = source0.ref ?? head ?? source0.resolvedRef;
    }
    const tree = await sourceDeps.git.listTree(mirrorDir, commit);
    const upstream = await inspectUpstreamSkill(sourceDeps.git, mirrorDir, tree, record0.pathInSource);
    if (upstream.definition.name !== record0.name) {
      throw new UpstreamSkillError('missing', '上游同路径的技能名已经变化。');
    }
    upstreamDefinition = upstream.definition;
    contents = await loadUpstreamSkillContents(sourceDeps.git, mirrorDir, upstream);
  } catch (error) {
    if (error instanceof UpstreamSkillError && error.reason === 'missing') {
      await deps.enqueue(async () => {
        const rec = deps.state.remoteSkills.find((item) => item.id === record0.id);
        if (rec) {
          rec.upstreamRemoved = true;
          rec.pendingUpstreamCommit = undefined;
          rec.lastError = undefined;
          rec.lastCheckedAt = deps.now().toISOString();
          rec.status = 'upstream-removed';
          rec.statusDetail = '上游已不再提供该技能；本地版本已保留，不会自动删除。';
          deps.markPendingDirty();
        }
        await deps.reconcile();
      });
      throw new AppError('NOT_FOUND', '上游已不再提供这个技能，无法采用上游版本；本地内容保持不变。');
    }
    if (fetchError) throw fetchError;
    throw new AppError('GIT_FAILED', `无法采用上游版本：${errorMessage(error)}`);
  }

  return deps.enqueue(async () => {
    const record = deps.state.remoteSkills.find((item) => item.id === record0.id);
    const source = deps.state.sources.find((item) => item.id === source0.id);
    if (!record || !source) throw new AppError('NOT_FOUND', '来源或技能已被移除，无法采用上游版本。');
    const nowIso = deps.now().toISOString();
    await publishSkillHome(deps.libraryDir, record.homePath, contents.files, contents.manifest);
    record.manifest = contents.manifest;
    if (upstreamDefinition) {
      record.description = upstreamDefinition.description;
      record.invocation = {
        modelInvocable: upstreamDefinition.invocation.modelInvocable,
        userInvocable: upstreamDefinition.invocation.userInvocable,
        note: upstreamDefinition.invocation.note,
      };
    }
    record.appliedCommit = commit;
    record.updatedAt = nowIso;
    record.lastCheckedAt = nowIso;
    record.lastError = undefined;
    record.upstreamRemoved = false;
    record.pendingUpstreamCommit = undefined;
    record.localOverride = false;
    record.status = 'ready';
    record.statusDetail = undefined;
    source.lastCommit = commit;
    source.resolvedRef = resolvedRef;
    source.lastCheckedAt = nowIso;
    source.lastRefreshedAt = nowIso;
    source.lastStatus = 'ok';
    source.lastError = undefined;
    deps.resolveIssueByKey(sourceIssueKey(source.id), nowIso);
    deps.state.lastRefreshAt = nowIso;
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    return {
      snapshot,
      message: fetchError
        ? '无法连接远端，已采用本地缓存的最近上游版本，本地改动已被覆盖。'
        : '已采用上游版本，本地改动已被覆盖。',
    };
  });
}

export async function runResolveIssue(
  deps: IssueActionDeps,
  input: ResolveIssueRequest,
): Promise<MutationResult> {
  if (!input || typeof input.issueId !== 'string' || typeof input.action !== 'string') {
    throw new AppError('VALIDATION', '待处理项操作参数不合法。');
  }
  const issue = deps.state.issues.find((item) => item.id === input.issueId);
  if (!issue) throw new AppError('NOT_FOUND', '待处理项不存在或已被清理。');
  if (issue.status !== 'open') throw new AppError('CONFLICT', '该待处理项已经解决。');
  const action = issue.actions.find((item) => item.id === input.action);
  if (!action) throw new AppError('VALIDATION', '该操作不适用于这个待处理项，请刷新后重试。');

  switch (action.id) {
    case 'keep-local':
      return keepLocalForIssue(deps, issue);
    case 'adopt-upstream':
      return deps.runRefreshJob(() => adoptUpstreamForIssue(deps, issue));
    default:
      throw new AppError('VALIDATION', '未知的待处理项操作。');
  }
}
