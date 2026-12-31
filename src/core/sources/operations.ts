import crypto from 'node:crypto';
import path from 'node:path';
import type {
  InstallSourceRequest,
  InstallSourceResult,
  InstallSourceSkillsRequest,
  MutationResult,
  RefreshReport,
  RefreshResult,
  RefreshTrigger,
  RemoveSourceRequest,
  Snapshot,
  SourceCandidate,
  SourcePreview,
  SourcePreviewRequest,
} from '@shared/contracts';
import { AppError, errorMessage } from '../errors';
import {
  ensureDir,
  pathExists,
  publishNewSkillHome,
  publishSkillHome,
  removeManagedHome,
  type UpstreamWriteFile,
} from '../fs-ops';
import type { GitClient, GitTreeEntry } from '../git';
import {
  parseGithubReference,
  resolveLocator,
  type ParsedGithubReference,
  type ResolvedLocator,
} from '../github';
import {
  jsonEqual,
  sourceIssueKey,
  type IssueInput,
} from '../issues';
import {
  isSkillName,
  randomId,
  readableSegment,
  repoSlug,
  samePath,
  shortCommit,
} from '../paths';
import { SCOPE_GLOBAL } from '../scan/claims';
import {
  buildManifestFromDirectory,
  diffManifests,
  manifestEquals,
  type Manifest,
} from '../skills';
import type {
  ActivationRecord,
  ConfigState,
  RemoteSkillRecord,
  RemoteSourceRecord,
  SourceCatalogRecord,
} from '../store';
import {
  inspectUpstreamSkill,
  loadUpstreamSkillContents,
  scanUpstreamSkills,
  UpstreamSkillError,
  type UpstreamSkill,
} from '../upstream';

export interface SourceDeps {
  state: ConfigState;
  git: GitClient;
  resolveRemoteUrl: (parsed: ParsedGithubReference) => string;
  mirrorLocks: Map<string, Promise<void>>;
  libraryDir: string;
  gitCacheDir: string;
  now: () => Date;
  enqueue<T>(operation: () => Promise<T>): Promise<T>;
  reconcile(): Promise<Snapshot>;
  currentSnapshot(): Snapshot | null;
  getSnapshot(): Promise<Snapshot>;
  scan(): Promise<Snapshot>;
  runRefreshJob<T>(job: () => Promise<T>): Promise<T>;
  markPendingDirty(): void;
  upsertIssue(input: IssueInput, nowIso: string): boolean;
  resolveIssueByKey(key: string, nowIso: string): boolean;
  removeActivationRecords(
    predicate: (record: ActivationRecord) => boolean,
    options: { removeExistingLinks: boolean },
  ): Promise<{ removedLinks: string[]; leftExistingLinks: string[] }>;
}

export function mirrorDirFor(deps: SourceDeps, parsed: ParsedGithubReference): string {
  return path.join(deps.gitCacheDir, repoSlug(parsed.owner, parsed.repo));
}

/** Pick a readable, collision-free Home path: library/<owner>--<repo>/<skill>. */
async function chooseRemoteHomePath(
  deps: SourceDeps,
  source: Pick<RemoteSourceRecord, 'owner' | 'repo'>,
  name: string,
  pathInSource: string,
): Promise<string> {
  const sourceRoot = path.join(deps.libraryDir, repoSlug(source.owner, source.repo));
  await ensureDir(sourceRoot);
  const taken = async (candidate: string): Promise<boolean> => {
    if (await pathExists(candidate)) return true;
    return deps.state.remoteSkills.some((record) => samePath(record.homePath, candidate));
  };
  const candidates: string[] = [readableSegment(name, 'skill')];
  if (pathInSource && pathInSource !== '.') {
    const segments = pathInSource.split('/').filter(Boolean);
    const parent = segments.length >= 2 ? segments[segments.length - 2] : '';
    if (parent) candidates.push(readableSegment(`${parent}-${name}`, 'skill'));
  }
  for (const base of candidates) {
    const direct = path.join(sourceRoot, base);
    if (!(await taken(direct))) return direct;
  }
  const base = candidates[candidates.length - 1]!;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = path.join(sourceRoot, `${base}-${index}`);
    if (!(await taken(candidate))) return candidate;
  }
  throw new AppError('CONFLICT', `无法为技能「${name}」生成不重名的目录。`);
}

function catalogFromSkills(skills: UpstreamSkill[]): SourceCatalogRecord[] {
  return skills.map((skill) => ({
    name: skill.definition.name,
    pathInSource: skill.pathInSource || '.',
    description: skill.definition.description,
    skillFile: skill.skillFile,
  }));
}

async function withMirrorLock<T>(
  deps: SourceDeps,
  mirrorDir: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = deps.mirrorLocks.get(mirrorDir) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => gate);
  deps.mirrorLocks.set(mirrorDir, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (deps.mirrorLocks.get(mirrorDir) === tail) deps.mirrorLocks.delete(mirrorDir);
  }
}

export async function ensureMirror(deps: SourceDeps, parsed: ParsedGithubReference): Promise<string> {
  const mirrorDir = mirrorDirFor(deps, parsed);
  await withMirrorLock(deps, mirrorDir, async () => {
    await deps.git.ensureMirror(deps.resolveRemoteUrl(parsed), mirrorDir);
  });
  return mirrorDir;
}

export function parsedForSource(source: RemoteSourceRecord): ParsedGithubReference {
  return {
    owner: source.owner,
    repo: source.repo,
    label: source.label,
    canonicalUrl: source.repoUrl,
    treeSegments: null,
  };
}

/** One canonical repository maps to one source, regardless of ref/subdirectory hints used when adding it. */
function findExistingSource(
  deps: SourceDeps,
  parsed: ParsedGithubReference,
): RemoteSourceRecord | undefined {
  const owner = parsed.owner.toLowerCase();
  const repo = parsed.repo.toLowerCase();
  return deps.state.sources.find(
    (source) => source.owner.toLowerCase() === owner && source.repo.toLowerCase() === repo,
  );
}

function validatePreviewInput(input: SourcePreviewRequest): void {
  if (!input || typeof input !== 'object' || typeof input.reference !== 'string') {
    throw new AppError('VALIDATION', '请输入 GitHub 仓库地址或 owner/repo。');
  }
  if (input.ref !== undefined && typeof input.ref !== 'string') {
    throw new AppError('VALIDATION', '分支或标签名不合法。');
  }
}

async function inspectRemote(
  deps: SourceDeps,
  parsed: ParsedGithubReference,
  input: { ref?: string },
): Promise<{
  parsed: ParsedGithubReference;
  locator: ResolvedLocator;
  mirrorDir: string;
  commit: string;
  tree: GitTreeEntry[];
  resolvedRef: string;
  skills: UpstreamSkill[];
  warnings: string[];
}> {
  const mirrorDir = await ensureMirror(deps, parsed);
  const [refs, head] = await Promise.all([deps.git.listRefs(mirrorDir), deps.git.headRef(mirrorDir)]);
  const locator = resolveLocator(
    parsed,
    { ref: input.ref?.trim() ? input.ref : undefined },
    refs,
    head,
  );
  const commit = await deps.git.resolveCommit(mirrorDir, locator.ref);
  const resolvedRef = locator.ref ?? head ?? locator.resolvedRef;
  const tree = await deps.git.listTree(mirrorDir, commit);
  // The source always covers the complete repository; a subdirectory only narrows the initial selection in the UI.
  const scan = await scanUpstreamSkills(deps.git, mirrorDir, tree);
  return {
    parsed,
    locator,
    mirrorDir,
    commit,
    tree,
    resolvedRef,
    skills: scan.skills,
    warnings: scan.warnings,
  };
}

export async function previewSource(
  deps: SourceDeps,
  input: SourcePreviewRequest,
): Promise<SourcePreview> {
  validatePreviewInput(input);
  const parsed = parseGithubReference(input.reference);
  const inspected = await inspectRemote(deps, parsed, { ref: input.ref });
  const existingSource = findExistingSource(deps, parsed);
  const snapshot = deps.currentSnapshot();
  const installedNames = new Set<string>();
  for (const record of deps.state.remoteSkills) installedNames.add(record.name);
  const localNames = new Set(
    (snapshot?.skills ?? []).filter((skill) => skill.ownerScope === SCOPE_GLOBAL && skill.origin === 'local').map((skill) => skill.name),
  );
  const candidates: SourceCandidate[] = inspected.skills.map((skill) => {
    const name = skill.definition.name;
    const alreadyInstalled = Boolean(
      existingSource &&
        deps.state.remoteSkills.some(
          (record) => record.sourceId === existingSource.id && record.name === name,
        ),
    );
    let installable = true;
    let reason: string | undefined;
    if (alreadyInstalled) {
      installable = false;
      reason = '已从此来源安装';
    } else if (installedNames.has(name)) {
      installable = false;
      reason = '技能库中已存在同名技能';
    } else if (localNames.has(name)) {
      installable = false;
      reason = '与本地技能同名，不能覆盖';
    }
    return {
      name,
      description: skill.definition.description,
      pathInSource: skill.pathInSource || '.',
      skillFile: skill.skillFile,
      alreadyInstalled,
      installable,
      ...(reason ? { reason } : {}),
    };
  });
  return {
    reference: input.reference.trim(),
    repositoryLabel: parsed.label,
    repoUrl: parsed.canonicalUrl,
    resolvedRef: inspected.resolvedRef,
    refLabel: inspected.resolvedRef,
    commit: inspected.commit,
    commitShort: shortCommit(inspected.commit),
    candidates,
    warnings: inspected.warnings,
    ...(existingSource ? { existingSourceId: existingSource.id } : {}),
  };
}

async function applyInstall(
  deps: SourceDeps,
  params: {
    parsed: ParsedGithubReference;
    commit: string;
    resolvedRef: string;
    allSkills: UpstreamSkill[];
    selectedSkills: UpstreamSkill[];
    prepared: Map<string, { skill: UpstreamSkill; files: UpstreamWriteFile[]; manifest: Manifest }>;
  },
): Promise<InstallSourceResult> {
  const { parsed, commit, resolvedRef, allSkills, selectedSkills, prepared } = params;
  return deps.enqueue(async () => {
    await deps.reconcile();
    const nowIso = deps.now().toISOString();
    const existingSource = findExistingSource(deps, parsed);
    const freshSnapshot = deps.currentSnapshot() as Snapshot;
    const occupied = new Map(freshSnapshot.skills.map((skill) => [skill.name, skill]));
    const toInstall: Array<{ name: string; skill: UpstreamSkill }> = [];
    let alreadyCount = 0;
    for (const skill of selectedSkills) {
      const name = skill.definition.name;
      const existing = occupied.get(name);
      if (existing) {
        if (existing.origin === 'remote' && existing.remote?.sourceId === existingSource?.id) {
          alreadyCount += 1;
          continue;
        }
        throw new AppError(
          'CONFLICT',
          `技能库中已存在同名技能「${name}」，为避免覆盖已保留现有内容。请先重命名或移除冲突项。`,
        );
      }
      toInstall.push({ name, skill });
    }

    let sourceRecord = existingSource;
    const createdSource = !sourceRecord;
    if (!sourceRecord) {
      sourceRecord = {
        id: randomId('src', 8),
        owner: parsed.owner,
        repo: parsed.repo,
        label: parsed.label,
        repoUrl: parsed.canonicalUrl,
        ref: null,
        resolvedRef,
        lastCommit: commit,
        lastCheckedAt: nowIso,
        lastRefreshedAt: nowIso,
        lastStatus: 'ok',
        catalog: catalogFromSkills(allSkills),
        createdAt: nowIso,
      };
    }
    const source = sourceRecord;
    const createdHomes: string[] = [];
    const newRecords: RemoteSkillRecord[] = [];
    try {
      for (const item of toInstall) {
        const data = prepared.get(item.name);
        if (!data) throw new AppError('INTERNAL', '缺少已准备的技能内容。');
        const homePath = await chooseRemoteHomePath(deps, source, item.name, item.skill.pathInSource || '.');
        await publishNewSkillHome(deps.libraryDir, homePath, data.files, data.manifest);
        createdHomes.push(homePath);
        newRecords.push({
          id: `remote_${crypto.randomBytes(6).toString('hex')}`,
          name: item.name,
          description: item.skill.definition.description,
          sourceId: source.id,
          pathInSource: item.skill.pathInSource || '.',
          homePath,
          installedAt: nowIso,
          updatedAt: nowIso,
          appliedCommit: commit,
          manifest: data.manifest,
          status: 'ready',
          localOverride: false,
          upstreamRemoved: false,
          lastCheckedAt: nowIso,
          invocation: item.skill.definition.invocation,
        });
      }
    } catch (error) {
      for (const home of createdHomes) {
        await removeManagedHome(deps.libraryDir, home).catch(() => undefined);
      }
      throw error;
    }

    if (createdSource) deps.state.sources.push(source);
    deps.state.remoteSkills.push(...newRecords);
    source.catalog = catalogFromSkills(allSkills);
    source.resolvedRef = resolvedRef;
    source.lastCommit = commit;
    source.lastCheckedAt = nowIso;
    source.lastRefreshedAt = nowIso;
    source.lastStatus = 'ok';
    source.lastError = undefined;
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    const installedNamesResult = newRecords.map((record) => record.name);
    let message: string;
    if (installedNamesResult.length > 0) {
      message = `已收录 ${installedNamesResult.length} 个技能到书架：${installedNamesResult.join('、')}。可在库存中为 Agent 启用。`;
    } else if (alreadyCount > 0) {
      message = '所选技能均已在书架中，没有重复收录。';
    } else if (createdSource) {
      message = `已添加来源「${source.label}」，暂未收录技能；可在来源页随时从完整仓库补装。`;
    } else {
      message = `已更新来源「${source.label}」的仓库目录。`;
    }
    return { snapshot, sourceId: source.id, installedNames: installedNamesResult, message };
  });
}

export async function installSource(
  deps: SourceDeps,
  input: InstallSourceRequest,
): Promise<InstallSourceResult> {
  validatePreviewInput(input);
  if (!Array.isArray(input.selectedNames) || input.selectedNames.some((name) => typeof name !== 'string')) {
    throw new AppError('VALIDATION', '请选择要收录的技能。');
  }
  const selectedNames = [...new Set(input.selectedNames.map((name) => name.trim()).filter(Boolean))];
  for (const name of selectedNames) {
    if (!isSkillName(name)) throw new AppError('VALIDATION', `技能名“${name}”不合法。`);
  }
  if (input.commit !== undefined && !/^[0-9a-f]{40,64}$/i.test(input.commit)) {
    throw new AppError('VALIDATION', '预览提交标识不合法。');
  }

  const parsed = parseGithubReference(input.reference);
  const inspected = await inspectRemote(deps, parsed, { ref: input.ref });
  let commit = inspected.commit;
  if (input.commit) {
    const pinned = await deps.git.resolveCommit(inspected.mirrorDir, input.commit);
    const pinnedTree = await deps.git.listTree(inspected.mirrorDir, pinned);
    const pinnedScan = await scanUpstreamSkills(deps.git, inspected.mirrorDir, pinnedTree);
    commit = pinned;
    inspected.tree = pinnedTree;
    inspected.skills = pinnedScan.skills;
    inspected.warnings = pinnedScan.warnings;
  }
  const skillByName = new Map(inspected.skills.map((skill) => [skill.definition.name, skill]));
  const selectedSkills: UpstreamSkill[] = [];
  for (const name of selectedNames) {
    const skill = skillByName.get(name);
    if (!skill) {
      throw new AppError(
        'NOT_FOUND',
        `在上游提交中找不到技能「${name}」，它可能刚被上游移除或改名。请重新扫描来源。`,
      );
    }
    selectedSkills.push(skill);
  }
  const prepared = new Map<string, { skill: UpstreamSkill; files: UpstreamWriteFile[]; manifest: Manifest }>();
  for (const skill of selectedSkills) {
    const contents = await loadUpstreamSkillContents(deps.git, inspected.mirrorDir, skill);
    prepared.set(skill.definition.name, { skill, files: contents.files, manifest: contents.manifest });
  }
  return applyInstall(deps, {
    parsed,
    commit,
    resolvedRef: inspected.resolvedRef,
    allSkills: inspected.skills,
    selectedSkills,
    prepared,
  });
}

/** Add more skills from a source that is already in the shelf, using its cached repository snapshot. */
export async function installSourceSkills(
  deps: SourceDeps,
  input: InstallSourceSkillsRequest,
): Promise<InstallSourceResult> {
  if (!input || typeof input.sourceId !== 'string') throw new AppError('VALIDATION', '来源参数不合法。');
  if (!Array.isArray(input.selectedNames) || input.selectedNames.some((name) => typeof name !== 'string')) {
    throw new AppError('VALIDATION', '请选择要收录的技能。');
  }
  const selectedNames = [...new Set(input.selectedNames.map((name) => name.trim()).filter(Boolean))];
  if (selectedNames.length === 0) throw new AppError('VALIDATION', '请至少选择一个要收录的技能。');
  for (const name of selectedNames) {
    if (!isSkillName(name)) throw new AppError('VALIDATION', `技能名“${name}”不合法。`);
  }
  const source0 = deps.state.sources.find((source) => source.id === input.sourceId);
  if (!source0) throw new AppError('NOT_FOUND', '来源不存在，可能已被移除。');
  const parsed = parsedForSource(source0);
  const mirrorDir = mirrorDirFor(deps, parsed);
  if (!(await pathExists(path.join(mirrorDir, 'HEAD')))) {
    await ensureMirror(deps, parsed);
  }
  const commit = source0.lastCommit ?? (await deps.git.resolveCommit(mirrorDir, source0.ref));
  const tree = await deps.git.listTree(mirrorDir, commit);
  const scan = await scanUpstreamSkills(deps.git, mirrorDir, tree);
  const byName = new Map(scan.skills.map((skill) => [skill.definition.name, skill]));
  const selectedSkills: UpstreamSkill[] = [];
  for (const name of selectedNames) {
    const skill = byName.get(name);
    if (!skill) {
      throw new AppError('NOT_FOUND', `来源当前提交中找不到技能「${name}」，请刷新来源后重试。`);
    }
    selectedSkills.push(skill);
  }
  const prepared = new Map<string, { skill: UpstreamSkill; files: UpstreamWriteFile[]; manifest: Manifest }>();
  for (const skill of selectedSkills) {
    const contents = await loadUpstreamSkillContents(deps.git, mirrorDir, skill);
    prepared.set(skill.definition.name, { skill, files: contents.files, manifest: contents.manifest });
  }
  return applyInstall(deps, {
    parsed,
    commit,
    resolvedRef: source0.resolvedRef,
    allSkills: scan.skills,
    selectedSkills,
    prepared,
  });
}

export async function refreshOneSource(
  deps: SourceDeps,
  sourceId: string,
  _trigger: RefreshTrigger,
): Promise<{ report: RefreshReport; snapshot: Snapshot } | null> {
  const initialSource = deps.state.sources.find((item) => item.id === sourceId);
  if (!initialSource) return null;
  const sourceCopy = { ...initialSource };
  const parsed = parsedForSource(sourceCopy);

  let fresh: {
    mirrorDir: string;
    commit: string;
    resolvedRef: string;
    tree: GitTreeEntry[];
    skills: UpstreamSkill[];
  };
  try {
    const mirrorDir = await ensureMirror(deps, parsed);
    const head = await deps.git.headRef(mirrorDir);
    const commit = await deps.git.resolveCommit(mirrorDir, sourceCopy.ref);
    const resolvedRef = sourceCopy.ref ?? head ?? sourceCopy.resolvedRef;
    const tree = await deps.git.listTree(mirrorDir, commit);
    const scan = await scanUpstreamSkills(deps.git, mirrorDir, tree);
    fresh = { mirrorDir, commit, resolvedRef, tree, skills: scan.skills };
  } catch (error) {
    return deps.enqueue(async () => {
      const source = deps.state.sources.find((item) => item.id === sourceId);
      if (!source) return null;
      const nowIso = deps.now().toISOString();
      const message = errorMessage(error);
      source.lastCheckedAt = nowIso;
      source.lastRefreshedAt = nowIso;
      source.lastStatus = 'failed';
      source.lastError = message;
      deps.upsertIssue(
        {
          key: sourceIssueKey(source.id),
          kind: 'source-failed',
          severity: 'error',
          title: `无法检查来源「${source.label}」`,
          body: `本次未改动任何技能，已有库存与激活不受影响。${message}`,
          sourceId: source.id,
          sourceLabel: source.label,
          actions: [],
        },
        nowIso,
      );
      const report: RefreshReport = {
        sourceId: source.id,
        sourceLabel: source.label,
        outcome: 'failed',
        title: '无法检查来源',
        summary: `${source.label} · ${message}`,
        changes: [{ kind: 'failed', detail: message }],
      };
      deps.state.lastRefreshAt = nowIso;
      deps.markPendingDirty();
      const snapshot = await deps.reconcile();
      return { report, snapshot };
    });
  }

  return deps.enqueue(async () => {
    const source = deps.state.sources.find((item) => item.id === sourceId);
    if (!source) return null;
    const nowIso = deps.now().toISOString();
    const changes: RefreshReport['changes'] = [];
    let updatedCount = 0;
    let removedCount = 0;
    let keptCount = 0;
    let failedCount = 0;
    let skippedCount = 0;
    let anyAttention = false;
    const records = deps.state.remoteSkills.filter((record) => record.sourceId === sourceId);

    for (const record of records) {
      if (record.localOverride) {
        record.lastCheckedAt = nowIso;
        skippedCount += 1;
        changes.push({
          kind: 'skipped',
          skillName: record.name,
          detail: '已保留本地改动，自动更新暂停。',
        });
        continue;
      }

      let upstream: UpstreamSkill | null = null;
      let problem: UpstreamSkillError | null = null;
      try {
        upstream = await inspectUpstreamSkill(deps.git, fresh.mirrorDir, fresh.tree, record.pathInSource);
      } catch (error) {
        if (error instanceof UpstreamSkillError) problem = error;
        else throw error;
      }

      if (problem?.reason === 'missing') {
        record.upstreamRemoved = true;
        record.pendingUpstreamCommit = undefined;
        record.lastError = undefined;
        record.lastCheckedAt = nowIso;
        record.status = 'upstream-removed';
        record.statusDetail = '上游已不再提供该技能；本地版本已保留，不会自动删除。';
        removedCount += 1;
        anyAttention = true;
        changes.push({
          kind: 'removed',
          skillName: record.name,
          detail: '上游已移除该技能；本地版本保留，相关激活不受影响。',
        });
        continue;
      }
      if (problem || !upstream) {
        const reason = problem?.message ?? '上游技能无法读取。';
        record.upstreamRemoved = false;
        record.lastCheckedAt = nowIso;
        record.lastError = reason;
        record.pendingUpstreamCommit = undefined;
        record.status = 'update-failed';
        record.statusDetail = `更新失败，上一版本仍可用：${reason}`;
        failedCount += 1;
        anyAttention = true;
        changes.push({ kind: 'failed', skillName: record.name, detail: reason });
        continue;
      }
      if (upstream.definition.name !== record.name) {
        record.upstreamRemoved = true;
        record.pendingUpstreamCommit = undefined;
        record.lastError = undefined;
        record.lastCheckedAt = nowIso;
        record.status = 'upstream-removed';
        record.statusDetail = `上游同路径的技能名已变为“${upstream.definition.name}”；旧技能保留并标记为上游已移除。`;
        removedCount += 1;
        anyAttention = true;
        changes.push({
          kind: 'removed',
          skillName: record.name,
          detail: `上游同路径已变为其他技能（${upstream.definition.name}）；旧版本保留，不会自动替换。`,
        });
        continue;
      }

      let expected: Awaited<ReturnType<typeof loadUpstreamSkillContents>>;
      try {
        expected = await loadUpstreamSkillContents(deps.git, fresh.mirrorDir, upstream);
      } catch (error) {
        const reason = errorMessage(error);
        record.lastError = reason;
        record.lastCheckedAt = nowIso;
        record.status = 'update-failed';
        record.statusDetail = `更新失败，上一版本仍可用：${reason}`;
        record.upstreamRemoved = false;
        failedCount += 1;
        anyAttention = true;
        changes.push({ kind: 'failed', skillName: record.name, detail: reason });
        continue;
      }

      const current = await buildManifestFromDirectory(record.homePath).catch(() => null);
      if (current && manifestEquals(current, expected.manifest)) {
        const commitChanged = record.appliedCommit !== fresh.commit;
        const nextInvocation = {
          modelInvocable: upstream.definition.invocation.modelInvocable,
          userInvocable: upstream.definition.invocation.userInvocable,
          note: upstream.definition.invocation.note,
        };
        const metaChanged =
          record.description !== upstream.definition.description ||
          !jsonEqual(record.invocation, nextInvocation);
        record.appliedCommit = fresh.commit;
        record.manifest = expected.manifest;
        record.description = upstream.definition.description;
        record.invocation = nextInvocation;
        record.upstreamRemoved = false;
        record.lastError = undefined;
        record.pendingUpstreamCommit = undefined;
        record.lastCheckedAt = nowIso;
        record.status = 'ready';
        record.statusDetail = undefined;
        if (commitChanged || metaChanged) record.updatedAt = nowIso;
        continue;
      }

      const localDrift = !current || !manifestEquals(current, record.manifest);
      const upstreamDiffersFromBaseline = !manifestEquals(expected.manifest, record.manifest);
      if (localDrift) {
        const conflict = upstreamDiffersFromBaseline;
        record.status = conflict ? 'conflict' : 'drifted';
        record.pendingUpstreamCommit = conflict ? fresh.commit : undefined;
        record.lastCheckedAt = nowIso;
        record.lastError = undefined;
        record.upstreamRemoved = false;
        record.statusDetail = conflict
          ? '本地改动与上游更新冲突；自动更新已暂停，等待处理。'
          : '检测到本地改动；自动更新已暂停，等待处理。';
        keptCount += 1;
        anyAttention = true;
        changes.push({
          kind: 'kept',
          skillName: record.name,
          detail: conflict
            ? '本地改动与上游更新冲突，未覆盖本地内容。'
            : '检测到本地改动，未覆盖本地内容。',
        });
        continue;
      }

      const oldCommit = record.appliedCommit;
      const diff = diffManifests(record.manifest, expected.manifest);
      const parts: string[] = [];
      if (diff.added.length > 0) parts.push(`新增 ${diff.added.length}`);
      if (diff.changed.length > 0) parts.push(`修改 ${diff.changed.length}`);
      if (diff.removed.length > 0) parts.push(`删除 ${diff.removed.length}`);
      try {
        await publishSkillHome(deps.libraryDir, record.homePath, expected.files, expected.manifest);
        record.appliedCommit = fresh.commit;
        record.manifest = expected.manifest;
        record.description = upstream.definition.description;
        record.invocation = {
          modelInvocable: upstream.definition.invocation.modelInvocable,
          userInvocable: upstream.definition.invocation.userInvocable,
          note: upstream.definition.invocation.note,
        };
        record.updatedAt = nowIso;
        record.lastCheckedAt = nowIso;
        record.status = 'ready';
        record.statusDetail = undefined;
        record.lastError = undefined;
        record.upstreamRemoved = false;
        record.pendingUpstreamCommit = undefined;
        updatedCount += 1;
        changes.push({
          kind: 'updated',
          skillName: record.name,
          detail: `已从 ${shortCommit(oldCommit)} 更新到 ${shortCommit(fresh.commit)}${
            parts.length > 0 ? `（${parts.join('、')}）` : ''
          }。`,
        });
      } catch (error) {
        const reason = errorMessage(error);
        record.lastError = reason;
        record.lastCheckedAt = nowIso;
        record.status = 'update-failed';
        record.statusDetail = `更新失败，上一版本仍可用：${reason}`;
        record.upstreamRemoved = false;
        failedCount += 1;
        anyAttention = true;
        changes.push({ kind: 'failed', skillName: record.name, detail: reason });
      }
    }

    source.lastCommit = fresh.commit;
    source.resolvedRef = fresh.resolvedRef;
    source.lastCheckedAt = nowIso;
    source.lastRefreshedAt = nowIso;
    source.lastStatus = anyAttention ? 'attention' : 'ok';
    source.lastError = undefined;
    source.catalog = catalogFromSkills(fresh.skills);
    deps.resolveIssueByKey(sourceIssueKey(source.id), nowIso);

    const outcome: RefreshReport['outcome'] = anyAttention
      ? 'attention'
      : updatedCount > 0
        ? 'updated'
        : 'up-to-date';
    let title: string;
    if (failedCount > 0) title = updatedCount > 0 ? '部分技能更新失败' : '技能更新失败';
    else if (keptCount > 0) title = '本地改动已保护';
    else if (removedCount > 0) title = '上游技能已移除';
    else if (updatedCount > 0) title = `${updatedCount} 个技能已更新`;
    else title = '检查完成，无变更';
    const summaryParts = [`${fresh.resolvedRef} @ ${shortCommit(fresh.commit)}`];
    if (updatedCount > 0) summaryParts.push(`${updatedCount} 个已更新`);
    if (keptCount > 0) summaryParts.push(`${keptCount} 个本地改动已保护`);
    if (removedCount > 0) summaryParts.push(`${removedCount} 个上游已移除`);
    if (failedCount > 0) summaryParts.push(`${failedCount} 个失败`);
    if (skippedCount > 0) summaryParts.push(`${skippedCount} 个暂停自动更新`);
    if (changes.length === 0) summaryParts.push('无变更');
    const report: RefreshReport = {
      sourceId: source.id,
      sourceLabel: source.label,
      outcome,
      title,
      summary: `${source.label} · ${summaryParts.join(' · ')}`,
      changes,
    };
    deps.state.lastRefreshAt = nowIso;
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    return { report, snapshot };
  });
}

export async function refreshAll(
  deps: SourceDeps,
  trigger: RefreshTrigger = 'manual',
): Promise<RefreshResult> {
  return deps.runRefreshJob(async () => {
    const sourceIds = deps.state.sources.map((source) => source.id);
    if (sourceIds.length === 0) {
      const snapshot = await deps.scan();
      return { snapshot, reports: [] };
    }
    const reports: RefreshReport[] = [];
    for (const sourceId of sourceIds) {
      const result = await refreshOneSource(deps, sourceId, trigger);
      if (result) reports.push(result.report);
    }
    const snapshot = await deps.getSnapshot();
    return { snapshot, reports };
  });
}

export async function refreshSource(
  deps: SourceDeps,
  sourceId: string,
  trigger: RefreshTrigger = 'manual',
): Promise<RefreshResult> {
  return deps.runRefreshJob(async () => {
    if (!deps.state.sources.some((source) => source.id === sourceId)) {
      throw new AppError('NOT_FOUND', '来源不存在，可能已被移除。');
    }
    const result = await refreshOneSource(deps, sourceId, trigger);
    if (!result) throw new AppError('NOT_FOUND', '来源不存在，可能已被移除。');
    return { snapshot: result.snapshot, reports: [result.report] };
  });
}

export async function removeSource(
  deps: SourceDeps,
  input: RemoveSourceRequest,
): Promise<MutationResult> {
  return deps.enqueue(async () => {
    const source = deps.state.sources.find((item) => item.id === input?.sourceId);
    if (!source) throw new AppError('NOT_FOUND', '来源不存在，可能已被移除。');
    const skills = deps.state.remoteSkills.filter((record) => record.sourceId === source.id);
    const changedSkills = skills.filter(
      (record) => record.localOverride || record.status === 'drifted' || record.status === 'conflict',
    );
    if (changedSkills.length > 0 && !input.force) {
      throw new AppError(
        'LOCAL_CHANGES_PRESENT',
        `来源「${source.label}」中有 ${changedSkills.length} 个技能包含本地改动。移除来源会同时删除这些受管技能及其改动，请确认后再执行。`,
        { skillNames: changedSkills.map((record) => record.name) },
      );
    }
    const ids = new Set(skills.map((skill) => skill.id));
    const cleaned = await deps.removeActivationRecords(
      (record) => ids.has(record.skillId),
      { removeExistingLinks: true },
    );
    for (const skill of skills) {
      await removeManagedHome(deps.libraryDir, skill.homePath);
    }
    const nowIso = deps.now().toISOString();
    deps.state.remoteSkills = deps.state.remoteSkills.filter((record) => record.sourceId !== source.id);
    deps.state.sources = deps.state.sources.filter((item) => item.id !== source.id);
    if (cleaned.leftExistingLinks.length > 0) {
      // Unlinked leftovers are not ours to delete; mention in the message.
    }
    for (const issue of deps.state.issues) {
      if (issue.status !== 'open') continue;
      const skillRelated = issue.skillId !== undefined && ids.has(issue.skillId);
      const sourceRelated = issue.sourceId === source.id;
      if (skillRelated || sourceRelated) {
        issue.status = 'resolved';
        issue.resolvedAt = nowIso;
        issue.updatedAt = nowIso;
      }
    }
    deps.resolveIssueByKey(sourceIssueKey(source.id), nowIso);
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    const names = skills.map((skill) => skill.name);
    return {
      snapshot,
      message: `已移除来源「${source.label}」并卸载 ${skills.length} 个受管技能${
        names.length > 0 ? `（${names.join('、')}）` : ''
      }；仅删除这些受管技能的本体与投影，本地技能与未纳管文件均未触碰。`,
    };
  });
}
