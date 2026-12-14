import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ActivationHealth,
  ActivationOutcome,
  ActivationResult,
  ActivationTargetView,
  ActivationView,
  AddCustomAgentRequest,
  AddCustomAgentResult,
  AddLocalDirRequest,
  AddWorkspaceRequest,
  AddWorkspaceResult,
  AppInfo,
  Bootstrap,
  EffectiveCell,
  EffectiveIndex,
  EffectivePresence,
  EffectiveStatus,
  EffectiveVia,
  InstallSourceRequest,
  InstallSourceResult,
  InboxIssue,
  IssueAction,
  IssueKind,
  IssueSeverity,
  LocalDirView,
  MutationResult,
  RefreshReceipt,
  RefreshResult,
  RefreshTrigger,
  RemoveCustomAgentRequest,
  RemoveCustomAgentResult,
  RemoveLocalDirRequest,
  RemoveSourceRequest,
  RemoveWorkspaceRequest,
  RemoveWorkspaceResult,
  ResolveIssueRequest,
  ScanDiagnostic,
  SettingsView,
  SkillStatus,
  SkillView,
  Snapshot,
  SourceCandidate,
  SourcePreview,
  SourcePreviewRequest,
  SourceView,
  UpdateSettingsRequest,
  Workspace,
} from '@shared/contracts';
import {
  MAX_REFRESH_INTERVAL_MINUTES,
  MIN_REFRESH_INTERVAL_MINUTES,
} from '@shared/contracts';
import {
  buildAdapters,
  findAdapter,
  getAllRootOccurrences,
  getPrimaryMaterializeRoot,
  getRootsForContext,
  isAgentTargetable,
  toAgentView,
  type AgentRuntime,
  type RootRuntime,
} from './adapters';
import { AppError, errorMessage } from './errors';
import {
  adoptLocalDirectory,
  classifyLinkTarget,
  createDirectoryLink,
  ensureDir,
  pathExists,
  publishNewSkillHome,
  publishSkillHome,
  removeDirectoryLink,
  removeManagedHome,
  type UpstreamWriteFile,
} from './fs-ops';
import { GitClient, type GitTreeEntry } from './git';
import {
  parseGithubReference,
  resolveLocator,
  type ParsedGithubReference,
  type ResolvedLocator,
} from './github';
import {
  displayPath,
  expandHome,
  isFilesystemRoot,
  isSameOrInside,
  isSkillName,
  localSkillId,
  normalizeProjectSubdir,
  pathKey,
  randomId,
  samePath,
  sha1Hex,
  shortCommit,
} from './paths';
import {
  buildManifestFromDirectory,
  diffManifests,
  manifestEquals,
  readSkillDefinition,
  SkillValidationError,
  type Manifest,
  type SkillDefinition,
} from './skills';
import {
  configPath,
  defaultState,
  loadConfig,
  newIssue,
  pruneIssues,
  pruneReceipts,
  saveConfig,
  type ActivationRecord,
  type ConfigState,
  type LocalSkillRecord,
  type RemoteSkillRecord,
  type RemoteSourceRecord,
  type WorkspaceRecord,
} from './store';
import {
  inspectUpstreamSkill,
  loadUpstreamSkillContents,
  scanUpstreamSkills,
  UpstreamSkillError,
  type UpstreamSkill,
} from './upstream';

export interface ServiceOptions {
  homeDir: string;
  dataDir: string;
  git?: GitClient;
  /** Resolve owner/repo to the URL Git should clone. Defaults to GitHub HTTPS. */
  remoteUrl?: (parsed: ParsedGithubReference) => string;
  now?: () => Date;
  platform?: NodeJS.Platform;
}

interface Claim {
  id: string;
  name: string;
  description: string;
  origin: 'remote' | 'local';
  homePath: string;
  homeRealPath: string;
  definition: SkillDefinition;
  updatedAt: string;
  remote?: {
    record: RemoteSkillRecord;
    source?: RemoteSourceRecord;
  };
  duplicates: Array<{ path: string; displayPath: string }>;
  status: SkillStatus;
  statusLabel: string;
  statusDetail?: string;
}

interface RootEntryInfo {
  name: string;
  path: string;
  isSymbolicLink: boolean;
  isDirectory: boolean;
}

interface DirInspection {
  kind: 'missing' | 'skill' | 'invalid' | 'not-directory';
  definition?: SkillDefinition;
  reason?: string;
}

interface UndoEntry {
  skillId: string;
  agentId: string;
  scopeKey: string;
  previousEnabled: boolean;
  createdAt: string;
}

const SCOPE_GLOBAL = 'global';
const MAX_UNDO_ENTRIES = 20;

function isoNow(now: () => Date): string {
  return now().toISOString();
}

function statusLabel(status: SkillStatus): string {
  switch (status) {
    case 'ready':
      return '已就绪';
    case 'drifted':
      return '本地有改动';
    case 'conflict':
      return '与上游冲突';
    case 'update-failed':
      return '更新失败';
    case 'upstream-removed':
      return '上游已移除';
    case 'local-retained':
      return '已保留本地';
  }
}

function activationIssueKey(skillId: string, agentId: string, scopeKey: string): string {
  return `activation:${skillId}:${agentId}:${scopeKey}`;
}

function skillIssueKey(skillId: string): string {
  return `skill:${skillId}:attention`;
}

function sourceIssueKey(sourceId: string): string {
  return `source:${sourceId}:fetch`;
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function dateSortDesc(left: string | undefined, right: string | undefined): number {
  return (right ?? '').localeCompare(left ?? '');
}

export class SkillshelfService {
  homeDir: string;
  dataDir: string;
  libraryDir: string;
  cacheDir: string;
  gitCacheDir: string;
  defaultLocalDir: string;
  readonly platform: NodeJS.Platform;
  private readonly git: GitClient;
  private readonly resolveRemoteUrl: (parsed: ParsedGithubReference) => string;
  private readonly now: () => Date;

  private state: ConfigState = defaultState();
  private adapters: AgentRuntime[] = [];
  private initialized = false;
  private revision = 0;
  private lastFingerprint = '';
  private snapshot: Snapshot | null = null;
  private operationChain: Promise<unknown> = Promise.resolve();
  private readonly mirrorLocks = new Map<string, Promise<void>>();
  private readonly undoEntries = new Map<string, UndoEntry>();
  private pendingStateDirty = false;
  private readonly listeners = new Set<(snapshot: Snapshot) => void>();
  private startupWarning: string | undefined;

  constructor(options: ServiceOptions) {
    this.homeDir = path.resolve(options.homeDir);
    this.dataDir = path.resolve(options.dataDir);
    this.libraryDir = path.join(this.dataDir, 'library');
    this.cacheDir = path.join(this.dataDir, 'cache');
    this.gitCacheDir = path.join(this.cacheDir, 'git');
    this.defaultLocalDir = path.join(this.homeDir, 'Skills');
    this.platform = options.platform ?? process.platform;
    this.git = options.git ?? new GitClient();
    this.resolveRemoteUrl = options.remoteUrl ?? ((parsed) => parsed.canonicalUrl);
    this.now = options.now ?? (() => new Date());
  }

  async init(): Promise<Snapshot> {
    if (this.initialized) return this.getSnapshot();
    await this.enqueue(async () => {
      if (this.initialized) return;
      await ensureDir(this.dataDir);
      await ensureDir(this.homeDir);
      const canonicalHome = await fs.realpath(this.homeDir).catch(() => path.resolve(this.homeDir));
      const canonicalData = await fs.realpath(this.dataDir).catch(() => path.resolve(this.dataDir));
      this.homeDir = canonicalHome;
      this.dataDir = canonicalData;
      this.libraryDir = path.join(this.dataDir, 'library');
      this.cacheDir = path.join(this.dataDir, 'cache');
      this.gitCacheDir = path.join(this.cacheDir, 'git');
      this.defaultLocalDir = path.join(this.homeDir, 'Skills');
      await ensureDir(this.libraryDir);
      await ensureDir(this.cacheDir);
      await ensureDir(this.gitCacheDir);
      await ensureDir(this.defaultLocalDir);
      const loaded = await loadConfig(this.dataDir);
      this.state = loaded.state;
      this.startupWarning = loaded.warning;
      if (loaded.warning) console.warn(`[SkillShelf] ${loaded.warning}`);
      this.initialized = true;
      this.adapters = await buildAdapters(this.state, this.homeDir);
      await this.reconcileInternal();
    });
    return this.getSnapshot();
  }

  onSnapshot(listener: (snapshot: Snapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async getSnapshot(): Promise<Snapshot> {
    this.assertInitialized();
    if (!this.snapshot) await this.init();
    return this.snapshot as Snapshot;
  }

  getBootstrap(appInfo: Omit<AppInfo, 'dataDir' | 'dataDirDisplay' | 'homeDir' | 'defaultLocalDir' | 'defaultLocalDirDisplay'>): Bootstrap {
    this.assertInitialized();
    return {
      snapshot: this.snapshot as Snapshot,
      app: {
        ...appInfo,
        dataDir: this.dataDir,
        dataDirDisplay: displayPath(this.dataDir, this.homeDir),
        homeDir: this.homeDir,
        defaultLocalDir: this.defaultLocalDir,
        defaultLocalDirDisplay: displayPath(this.defaultLocalDir, this.homeDir),
      },
    };
  }

  private assertInitialized(): void {
    if (!this.initialized) throw new AppError('INTERNAL', '技能服务尚未初始化。');
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.operationChain.then(operation, operation);
    this.operationChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private display(input: string): string {
    return displayPath(input, this.homeDir);
  }

  private agentName(agentId: string): string {
    return this.adapters.find((adapter) => adapter.id === agentId)?.name ?? agentId;
  }

  private scopeLabel(scopeKey: string): string {
    if (scopeKey === SCOPE_GLOBAL) return '全局';
    return this.state.workspaces.find((workspace) => workspace.id === scopeKey)?.name ?? '未知工作区';
  }

  private workspaceDisplay(workspace: WorkspaceRecord): Workspace {
    return {
      id: workspace.id,
      name: workspace.name,
      path: workspace.path,
      displayPath: this.display(workspace.path),
      createdAt: workspace.createdAt,
    };
  }

  private emitSnapshot(snapshot: Snapshot): void {
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (error) {
        console.error('[SkillShelf] snapshot listener failed', error);
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Public inventory and scanning                                           */
  /* ---------------------------------------------------------------------- */

  async scan(): Promise<Snapshot> {
    this.assertInitialized();
    return this.enqueue(() => this.reconcileInternal());
  }

  private getLocalDirSpecs(): Array<{ path: string; isDefault: boolean }> {
    const specs: Array<{ path: string; isDefault: boolean }> = [
      { path: this.defaultLocalDir, isDefault: true },
    ];
    for (const configured of this.state.settings.localDiscoveryDirs) {
      specs.push({ path: configured, isDefault: false });
    }
    const seen = new Set<string>();
    return specs.filter((spec) => {
      const key = pathKey(spec.path);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private async localDirViews(): Promise<LocalDirView[]> {
    const views: LocalDirView[] = [];
    for (const spec of this.getLocalDirSpecs()) {
      const exists = await fs
        .stat(spec.path)
        .then((stat) => stat.isDirectory())
        .catch(() => false);
      views.push({
        path: spec.path,
        displayPath: this.display(spec.path),
        isDefault: spec.isDefault,
        exists,
      });
    }
    return views;
  }

  private async loadRootEntries(rootPath: string, cache: Map<string, Map<string, RootEntryInfo>>): Promise<Map<string, RootEntryInfo>> {
    const key = pathKey(rootPath);
    const existing = cache.get(key);
    if (existing) return existing;
    const entries = new Map<string, RootEntryInfo>();
    let dirents;
    try {
      dirents = await fs.readdir(rootPath, { withFileTypes: true });
    } catch {
      cache.set(key, entries);
      return entries;
    }
    for (const dirent of dirents) {
      if (!dirent.name || dirent.name.startsWith('.')) continue;
      const full = path.join(rootPath, dirent.name);
      let isSymbolicLink = dirent.isSymbolicLink();
      let isDirectory = dirent.isDirectory();
      if (!isSymbolicLink && !isDirectory && !dirent.isFile()) {
        try {
          const stat = await fs.lstat(full);
          isSymbolicLink = stat.isSymbolicLink();
          isDirectory = stat.isDirectory();
        } catch {
          continue;
        }
      }
      entries.set(dirent.name, { name: dirent.name, path: full, isSymbolicLink, isDirectory });
    }
    cache.set(key, entries);
    return entries;
  }

  private async inspectLinkedDirectory(targetPath: string): Promise<DirInspection> {
    let real: string;
    try {
      const stat = await fs.stat(targetPath);
      if (!stat.isDirectory()) return { kind: 'not-directory', reason: '目标不是目录。' };
      real = await fs.realpath(targetPath);
    } catch {
      return { kind: 'missing', reason: '链接目标不存在。' };
    }
    try {
      const definition = await readSkillDefinition(path.join(real, 'SKILL.md'));
      return { kind: 'skill', definition };
    } catch (error) {
      if (error instanceof SkillValidationError) {
        if (error.message === '缺少 SKILL.md。') return { kind: 'not-directory', reason: '目标目录不含 SKILL.md。' };
        return { kind: 'invalid', reason: error.message };
      }
      return { kind: 'invalid', reason: errorMessage(error) };
    }
  }

  private async inspectPlainDirectory(dir: string): Promise<DirInspection> {
    const skillFile = path.join(dir, 'SKILL.md');
    const exists = await fs
      .lstat(skillFile)
      .then(() => true)
      .catch(() => false);
    if (!exists) return { kind: 'not-directory', reason: '目录不含 SKILL.md。' };
    try {
      const definition = await readSkillDefinition(skillFile);
      return { kind: 'skill', definition };
    } catch (error) {
      return { kind: 'invalid', reason: errorMessage(error) };
    }
  }

  /** Compute the current status of remote-managed content against its baseline. */
  private async refreshRemoteClaimStatus(claim: Claim, dirtyRef: { value: boolean }): Promise<void> {
    if (!claim.remote) return;
    const record = claim.remote.record;
    const previous = {
      status: record.status,
      statusDetail: record.statusDetail,
    };
    if (record.localOverride) {
      record.status = 'local-retained';
      record.statusDetail = '已保留本地改动，自动更新已暂停。';
    } else if (record.upstreamRemoved) {
      record.status = 'upstream-removed';
      record.statusDetail = '上游已不再提供该技能；本地版本已保留，不会自动删除。';
    } else {
      let current: Manifest | null = null;
      let readableError: string | undefined;
      try {
        current = await buildManifestFromDirectory(claim.homePath);
      } catch (error) {
        readableError = `本地本体无法读取：${errorMessage(error)}`;
      }
      const drifted = !current || !manifestEquals(current, record.manifest);
      if (drifted) {
        const pending = record.pendingUpstreamCommit !== undefined;
        record.status = pending ? 'conflict' : 'drifted';
        record.statusDetail =
          readableError ??
          (pending
            ? '本地改动与上游更新冲突；自动更新已暂停，等待处理。'
            : '检测到本地改动；自动更新已暂停，等待处理。');
      } else if (record.lastError) {
        record.status = 'update-failed';
        record.statusDetail = `更新失败，上一版本仍可用：${record.lastError}`;
      } else if (record.status === 'drifted' || record.status === 'conflict' || record.status === 'update-failed') {
        record.status = 'ready';
        record.statusDetail = undefined;
        record.pendingUpstreamCommit = undefined;
      }
    }
    claim.status = record.status;
    claim.statusLabel = statusLabel(record.status);
    claim.statusDetail = record.statusDetail;
    if (!jsonEqual(previous, { status: record.status, statusDetail: record.statusDetail })) {
      dirtyRef.value = true;
    }
  }

  private addDiagnostic(diagnostics: ScanDiagnostic[], diagnostic: ScanDiagnostic): void {
    const key = `${diagnostic.code}:${pathKey(diagnostic.path)}`;
    if (diagnostics.some((item) => `${item.code}:${pathKey(item.path)}` === key)) return;
    diagnostics.push(diagnostic);
  }

  private addActivationTarget(params: {
    skillId: string;
    skillName: string;
    agentId: string;
    scopeKey: string;
    targetPath: string;
    root: RootRuntime;
    createdBy: 'app' | 'existing';
    nowIso: string;
  }): boolean {
    let record = this.state.activations.find(
      (item) =>
        item.skillId === params.skillId &&
        item.agentId === params.agentId &&
        item.scopeKey === params.scopeKey,
    );
    let changed = false;
    if (!record) {
      record = {
        id: randomId('act'),
        skillId: params.skillId,
        skillName: params.skillName,
        agentId: params.agentId,
        scopeKey: params.scopeKey,
        targets: [],
        createdAt: params.nowIso,
      };
      this.state.activations.push(record);
      changed = true;
    }
    if (record.skillName !== params.skillName) {
      record.skillName = params.skillName;
      changed = true;
    }
    if (!record.targets.some((target) => samePath(target.path, params.targetPath))) {
      record.targets.push({
        path: params.targetPath,
        rootPath: params.root.rootPath,
        rootLabel: params.root.label,
        rootScope: params.root.rootScope,
        workspaceId: params.root.workspaceId ?? (params.root.rootScope === 'workspace' ? params.scopeKey : null),
        createdBy: params.createdBy,
        addedAt: params.nowIso,
      });
      changed = true;
    }
    return changed;
  }

  private async scanLocalDiscoveryDirectory(params: {
    dir: string;
    claims: Map<string, Claim>;
    claimsById: Map<string, Claim>;
    diagnostics: ScanDiagnostic[];
    rootPaths: string[];
    nowIso: string;
  }): Promise<void> {
    const { dir, claims, claimsById, diagnostics, rootPaths, nowIso } = params;
    const dirStat = await fs.stat(dir).catch(() => null);
    if (!dirStat || !dirStat.isDirectory()) return;

    const consider = async (candidate: string, viaLink: boolean): Promise<void> => {
      let real: string;
      try {
        real = await fs.realpath(candidate);
        const stat = await fs.stat(real);
        if (!stat.isDirectory()) return;
      } catch {
        return;
      }
      if (isSameOrInside(this.dataDir, real)) return;
      if (rootPaths.some((root) => isSameOrInside(root, real))) return;
      const inspection = await this.inspectPlainDirectory(real);
      if (inspection.kind === 'not-directory') return;
      if (inspection.kind === 'invalid' || !inspection.definition) {
        this.addDiagnostic(diagnostics, {
          path: real,
          displayPath: this.display(real),
          code: 'invalid-skill',
          message: inspection.reason ?? 'SKILL.md 不合法。',
        });
        return;
      }
      const definition = inspection.definition;
      let manifest: Manifest;
      try {
        manifest = await buildManifestFromDirectory(real);
        if (!manifest.some((entry) => entry.path === 'SKILL.md')) throw new Error('清单缺少 SKILL.md');
      } catch (error) {
        this.addDiagnostic(diagnostics, {
          path: real,
          displayPath: this.display(real),
          code: 'invalid-skill',
          message: errorMessage(error),
        });
        return;
      }
      const existing = claims.get(definition.name);
      if (existing) {
        if (samePath(existing.homeRealPath, real)) return;
        if (!existing.duplicates.some((duplicate) => samePath(duplicate.path, real))) {
          existing.duplicates.push({ path: real, displayPath: this.display(real) });
        }
        this.addDiagnostic(diagnostics, {
          path: real,
          displayPath: this.display(real),
          code: 'duplicate-local',
          message: `与受管技能「${definition.name}」同名，此副本未被纳管，也不会被修改。`,
        });
        return;
      }
      let updatedAt = nowIso;
      try {
        const skillStat = await fs.stat(path.join(real, 'SKILL.md'));
        updatedAt = skillStat.mtime.toISOString();
      } catch {
        // keep scan timestamp
      }
      const id = localSkillId(real);
      const claim: Claim = {
        id,
        name: definition.name,
        description: definition.description,
        origin: 'local',
        homePath: real,
        homeRealPath: real,
        definition,
        updatedAt,
        duplicates: [],
        status: 'ready',
        statusLabel: statusLabel('ready'),
      };
      claims.set(claim.name, claim);
      claimsById.set(claim.id, claim);
      void viaLink;
      void manifest;
    };

    const rootSkill = await this.inspectPlainDirectory(dir);
    if (rootSkill.kind === 'skill' && rootSkill.definition) {
      await consider(dir, false);
      return;
    }
    let dirents;
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const sorted = dirents.filter((entry) => !entry.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of sorted) {
      const child = path.join(dir, dirent.name);
      let stat;
      try {
        stat = await fs.stat(child);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      await consider(child, dirent.isSymbolicLink());
    }
  }

  private ensureLocalSkillRecord(claim: Claim, nowIso: string): void {
    const invocation = {
      modelInvocable: claim.definition.invocation.modelInvocable,
      userInvocable: claim.definition.invocation.userInvocable,
      note: claim.definition.invocation.note,
    };
    const existing = this.state.localSkills.find(
      (record) => record.id === claim.id || samePath(record.homePath, claim.homePath),
    );
    if (existing) {
      const changed =
        existing.name !== claim.name ||
        existing.description !== claim.description ||
        existing.homePath !== claim.homePath ||
        !jsonEqual(existing.invocation, invocation);
      if (changed) {
        existing.name = claim.name;
        existing.description = claim.description;
        existing.homePath = claim.homePath;
        existing.invocation = invocation;
        existing.updatedAt = nowIso;
        this.pendingStateDirty = true;
      }
      return;
    }
    const record: LocalSkillRecord = {
      id: claim.id,
      name: claim.name,
      description: claim.description,
      homePath: claim.homePath,
      invocation,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.state.localSkills.push(record);
    this.pendingStateDirty = true;
  }

  private async computeEffective(
    claims: Claim[],
    adapters: AgentRuntime[],
    workspaces: WorkspaceRecord[],
    activationViews: ActivationView[],
    rootCache: Map<string, Map<string, RootEntryInfo>>,
  ): Promise<EffectiveIndex> {
    const effective: EffectiveIndex = {};
    const scopeKeys = [SCOPE_GLOBAL, ...workspaces.map((workspace) => workspace.id)];
    const directoryInspectionCache = new Map<string, DirInspection>();
    const linkedInspectionCache = new Map<string, DirInspection>();
    const activationBySkillAgent = new Map<string, ActivationView[]>();
    for (const view of activationViews) {
      const key = `${view.skillId}\u0000${view.agentId}`;
      const list = activationBySkillAgent.get(key);
      if (list) list.push(view);
      else activationBySkillAgent.set(key, [view]);
    }

    const inspectDirectory = async (dir: string): Promise<DirInspection> => {
      const cached = directoryInspectionCache.get(pathKey(dir));
      if (cached) return cached;
      const result = await this.inspectPlainDirectory(dir);
      directoryInspectionCache.set(pathKey(dir), result);
      return result;
    };
    const inspectLinked = async (targetPath: string): Promise<DirInspection> => {
      const cached = linkedInspectionCache.get(pathKey(targetPath));
      if (cached) return cached;
      const result = await this.inspectLinkedDirectory(targetPath);
      linkedInspectionCache.set(pathKey(targetPath), result);
      return result;
    };

    for (const claim of claims) {
      const skillCells: Record<string, Record<string, EffectiveCell>> = {};
      effective[claim.id] = skillCells;
      for (const agent of adapters) {
        const agentCells: Record<string, EffectiveCell> = {};
        skillCells[agent.id] = agentCells;
        const relationViews = activationBySkillAgent.get(`${claim.id}\u0000${agent.id}`) ?? [];
        for (const scopeKey of scopeKeys) {
          const roots = getRootsForContext(agent, scopeKey, workspaces);
          const presences: EffectivePresence[] = [];
          for (const root of roots) {
            const entries = await this.loadRootEntries(root.rootPath, rootCache);
            const entry = entries.get(claim.name);
            if (!entry) continue;
            const base = {
              path: entry.path,
              displayPath: this.display(entry.path),
              rootPath: root.rootPath,
              rootTemplate: root.template,
              rootLabel: root.label,
              rootScope: root.rootScope,
              workspaceId: root.workspaceId,
              rank: root.rank,
              matchesHome: false,
            } as const;
            if (entry.isSymbolicLink) {
              let real: string | null = null;
              try {
                real = await fs.realpath(entry.path);
              } catch {
                real = null;
              }
              if (!real) {
                presences.push({ ...base, kind: 'broken-link', detail: '链接目标不存在。' });
                continue;
              }
              if (samePath(real, claim.homeRealPath)) {
                presences.push({ ...base, kind: 'projection', matchesHome: true });
                continue;
              }
              let targetStat;
              try {
                targetStat = await fs.stat(real);
              } catch {
                targetStat = null;
              }
              if (!targetStat || !targetStat.isDirectory()) {
                presences.push({ ...base, kind: 'blocker', detail: '同名链接指向的不是目录。' });
                continue;
              }
              const inspection = await inspectLinked(entry.path);
              if (inspection.kind === 'skill') {
                presences.push({
                  ...base,
                  kind: 'unmanaged-skill',
                  occupantName: inspection.definition?.name,
                  detail: `同名链接指向其他位置：${this.display(real)}`,
                });
              } else if (inspection.kind === 'invalid') {
                presences.push({
                  ...base,
                  kind: 'blocker',
                  detail: `同名链接指向无效技能：${inspection.reason ?? 'SKILL.md 不合法'}`,
                });
              } else {
                presences.push({
                  ...base,
                  kind: 'blocker',
                  detail: inspection.reason ?? '同名链接指向不可用的目录。',
                });
              }
            } else if (entry.isDirectory) {
              if (samePath(entry.path, claim.homeRealPath)) {
                presences.push({ ...base, kind: 'native', matchesHome: true });
                continue;
              }
              const inspection = await inspectDirectory(entry.path);
              if (inspection.kind === 'skill') {
                presences.push({
                  ...base,
                  kind: 'unmanaged-skill',
                  occupantName: inspection.definition?.name,
                  detail: `同名目录（未纳管）：${this.display(entry.path)}`,
                });
              } else if (inspection.kind === 'invalid') {
                presences.push({
                  ...base,
                  kind: 'blocker',
                  detail: `同名目录不是合法技能：${inspection.reason ?? 'SKILL.md 不合法'}`,
                });
              } else {
                presences.push({ ...base, kind: 'blocker', detail: '同名目录不含 SKILL.md，占用了启用位置。' });
              }
            } else {
              presences.push({ ...base, kind: 'blocker', detail: '同名文件占用了启用位置。' });
            }
          }
          const winner = presences.find(
            (presence) =>
              presence.kind === 'projection' ||
              presence.kind === 'native' ||
              presence.kind === 'unmanaged-skill',
          );
          const blockers = presences.filter(
            (presence) => presence.kind === 'blocker' || presence.kind === 'broken-link',
          );
          let visible = false;
          let status: EffectiveStatus = 'not-visible';
          let via: EffectiveVia = 'none';
          let note = '';
          let shadowedBy: EffectivePresence | undefined;

          if (winner?.matchesHome) {
            visible = true;
            status = 'available';
            via = winner.kind === 'native' ? 'native' : winner.rootScope === 'global' ? 'global' : 'workspace';
            if (via === 'global') {
              note = scopeKey === SCOPE_GLOBAL ? '全局投影已验证，对所有工作区生效。' : '由全局投影生效，作用于所有工作区。';
            } else if (via === 'workspace') {
              note = '由本工作区的项目级投影生效。';
            } else {
              note = '技能本体直接位于该 Agent 的扫描根目录中（原生可见）。';
            }
          } else if (winner) {
            status = 'shadowed';
            via = 'other';
            shadowedBy = winner;
            note =
              winner.kind === 'unmanaged-skill'
                ? `被更高优先级的同名技能覆盖：${winner.displayPath}${
                    winner.occupantName && winner.occupantName !== claim.name
                      ? `（${winner.occupantName}）`
                      : ''
                  }。`
                : `被同名项覆盖：${winner.displayPath}。`;
          } else {
            const relevant = relationViews.filter((view) =>
              scopeKey === SCOPE_GLOBAL
                ? view.scopeKey === SCOPE_GLOBAL
                : view.scopeKey === scopeKey || view.scopeKey === SCOPE_GLOBAL,
            );
            const unhealthy = relevant.some((view) => view.status !== 'active');
            if (unhealthy) {
              status = 'inconsistent';
              note = '已记录的投影缺失或被占用，与真实文件系统不一致。';
            } else if (blockers.length > 0) {
              status = 'blocked';
              note = `同名位置被占用，无法启用：${blockers[0]!.displayPath}（${blockers[0]!.detail ?? '占用'}）。`;
            } else {
              status = 'not-visible';
              note = scopeKey === SCOPE_GLOBAL ? '未在全局启用。' : '未在此工作区启用。';
            }
          }
          agentCells[scopeKey] = {
            visible,
            status,
            via,
            ...(winner ? { winner } : {}),
            ...(shadowedBy ? { shadowedBy } : {}),
            presences,
            note,
          };
        }
      }
    }
    return effective;
  }

  private upsertIssue(
    input: {
      key: string;
      kind: IssueKind;
      severity: IssueSeverity;
      title: string;
      body: string;
      sourceId?: string;
      sourceLabel?: string;
      skillId?: string;
      skillName?: string;
      agentId?: string;
      scopeKey?: string;
      actions: IssueAction[];
    },
    nowIso: string,
  ): boolean {
    const existing = [...this.state.issues]
      .filter((issue) => issue.key === input.key)
      .sort((a, b) => dateSortDesc(a.updatedAt, b.updatedAt))[0];
    if (existing) {
      const next: InboxIssue = {
        ...existing,
        kind: input.kind,
        severity: input.severity,
        status: 'open',
        title: input.title,
        body: input.body,
        actions: input.actions,
        updatedAt: nowIso,
        resolvedAt: undefined,
        ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
        ...(input.sourceLabel !== undefined ? { sourceLabel: input.sourceLabel } : {}),
        ...(input.skillId !== undefined ? { skillId: input.skillId } : {}),
        ...(input.skillName !== undefined ? { skillName: input.skillName } : {}),
        ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
        ...(input.scopeKey !== undefined ? { scopeKey: input.scopeKey } : {}),
      };
      const unchanged =
        existing.status === 'open' &&
        existing.kind === next.kind &&
        existing.severity === next.severity &&
        existing.title === next.title &&
        existing.body === next.body &&
        jsonEqual(existing.actions, next.actions) &&
        existing.sourceId === next.sourceId &&
        existing.sourceLabel === next.sourceLabel &&
        existing.skillId === next.skillId &&
        existing.skillName === next.skillName &&
        existing.agentId === next.agentId &&
        existing.scopeKey === next.scopeKey;
      if (unchanged) return false;
      Object.assign(existing, next);
      this.pendingStateDirty = true;
      return true;
    }
    this.state.issues.push(
      newIssue({
        ...input,
        createdAt: nowIso,
        updatedAt: nowIso,
      }),
    );
    this.pendingStateDirty = true;
    return true;
  }

  private resolveIssueByKey(key: string, nowIso: string): boolean {
    let changed = false;
    for (const issue of this.state.issues) {
      if (issue.key === key && issue.status === 'open') {
        issue.status = 'resolved';
        issue.resolvedAt = nowIso;
        issue.updatedAt = nowIso;
        changed = true;
      }
    }
    if (changed) this.pendingStateDirty = true;
    return changed;
  }

  private syncRemoteIssue(claim: Claim, nowIso: string): boolean {
    if (!claim.remote) return false;
    const record = claim.remote.record;
    const source = claim.remote.source;
    const key = skillIssueKey(record.id);
    const context = {
      key,
      sourceId: record.sourceId,
      sourceLabel: source?.label,
      skillId: record.id,
      skillName: claim.name,
    };
    if (record.status === 'drifted') {
      return this.upsertIssue(
        {
          ...context,
          kind: 'drift',
          severity: 'warning',
          title: `「${claim.name}」有未应用的本地改动`,
          body:
            record.statusDetail ??
            '本地本体与上次应用的版本不一致，自动更新已暂停。可以保留本地改动，或用上游版本覆盖。',
          actions: [
            { id: 'keep-local', label: '保留本地', tone: 'primary' },
            { id: 'adopt-upstream', label: '采用上游…', tone: 'danger' },
          ],
        },
        nowIso,
      );
    }
    if (record.status === 'conflict') {
      const pending = record.pendingUpstreamCommit ? `（${shortCommit(record.pendingUpstreamCommit)}）` : '';
      return this.upsertIssue(
        {
          ...context,
          kind: 'conflict',
          severity: 'warning',
          title: `「${claim.name}」的本地改动与上游更新冲突`,
          body: `上游已有更新${pending}，但本地本体也有改动。自动更新已暂停。请保留本地改动，或采用上游版本——后者会覆盖这些本地改动。`,
          actions: [
            { id: 'keep-local', label: '保留本地', tone: 'primary' },
            { id: 'adopt-upstream', label: '采用上游…', tone: 'danger' },
          ],
        },
        nowIso,
      );
    }
    if (record.status === 'update-failed') {
      return this.upsertIssue(
        {
          ...context,
          kind: 'update-failed',
          severity: 'warning',
          title: `「${claim.name}」更新失败，上一版本仍然可用`,
          body: record.lastError ?? record.statusDetail ?? '上游更新未通过校验或未能写入，已保留上一个可用版本。',
          actions: [{ id: 'retry-refresh', label: '重试刷新', tone: 'primary' }],
        },
        nowIso,
      );
    }
    if (record.status === 'upstream-removed') {
      if (record.upstreamRemovedAcknowledged) return this.resolveIssueByKey(key, nowIso);
      return this.upsertIssue(
        {
          ...context,
          kind: 'upstream-removed',
          severity: 'info',
          title: `「${claim.name}」已从上游移除`,
          body: '该技能仍保留在本地技能库，现有激活不受影响；SkillShelf 不会自动删除它。',
          actions: [{ id: 'acknowledge', label: '知道了', tone: 'primary' }],
        },
        nowIso,
      );
    }
    return this.resolveIssueByKey(key, nowIso);
  }

  private async reconcileInternal(): Promise<Snapshot> {
    const nowIso = isoNow(this.now);
    const dirty = { value: this.pendingStateDirty };
    this.pendingStateDirty = false;
    const diagnostics: ScanDiagnostic[] = [];
    if (this.startupWarning) {
      this.addDiagnostic(diagnostics, {
        path: configPath(this.dataDir),
        displayPath: this.display(configPath(this.dataDir)),
        code: 'config-recovered',
        message: this.startupWarning,
      });
    }

    const adapters = await buildAdapters(this.state, this.homeDir);
    this.adapters = adapters;
    const workspaces = this.state.workspaces;
    const claims = new Map<string, Claim>();
    const claimsById = new Map<string, Claim>();
    const rootCache = new Map<string, Map<string, RootEntryInfo>>();
    const occurrences = getAllRootOccurrences(adapters, workspaces);
    const rootPaths = [...new Set(occurrences.map((occurrence) => occurrence.root.rootPath))];

    // 1. Remote records own their names before any local scanning, preventing a
    // stray local copy from hijacking an installed remote skill.
    for (const record of this.state.remoteSkills) {
      if (claims.has(record.name)) continue;
      const source = this.state.sources.find((item) => item.id === record.sourceId);
      const homeRealPath = await fs.realpath(record.homePath).catch(() => path.resolve(record.homePath));
      const claim: Claim = {
        id: record.id,
        name: record.name,
        description: record.description,
        origin: 'remote',
        homePath: record.homePath,
        homeRealPath,
        definition: {
          name: record.name,
          description: record.description,
          invocation: { readOnly: true, ...record.invocation },
        },
        updatedAt: record.updatedAt,
        remote: { record, source },
        duplicates: [],
        status: record.status,
        statusLabel: statusLabel(record.status),
        statusDetail: record.statusDetail,
      };
      claims.set(claim.name, claim);
      claimsById.set(claim.id, claim);
    }

    // 1b. Seeded local records are skills whose Home lives in the managed
    // library (adopted from an Agent root) or behind an adopted external link.
    // They must remain in the inventory even after their last projection is
    // disabled or their link is removed.
    for (const localRecord of [...this.state.localSkills]) {
      const real = await fs.realpath(localRecord.homePath).catch(() => null);
      if (!real) {
        this.state.localSkills = this.state.localSkills.filter((item) => item.id !== localRecord.id);
        this.addDiagnostic(diagnostics, {
          path: localRecord.homePath,
          displayPath: this.display(localRecord.homePath),
          code: 'invalid-skill',
          message: `受管本地技能「${localRecord.name}」的本体目录已不存在，已从库存移除。`,
        });
        dirty.value = true;
        continue;
      }
      const inspection = await this.inspectPlainDirectory(real);
      if (inspection.kind !== 'skill' || !inspection.definition) {
        this.state.localSkills = this.state.localSkills.filter((item) => item.id !== localRecord.id);
        this.addDiagnostic(diagnostics, {
          path: real,
          displayPath: this.display(real),
          code: 'invalid-skill',
          message: `受管本地技能「${localRecord.name}」已不是合法技能，已从库存移除：${
            inspection.reason ?? 'SKILL.md 不合法'
          }`,
        });
        dirty.value = true;
        continue;
      }
      const definition = inspection.definition;
      const existing = claims.get(definition.name);
      if (existing) {
        if (!samePath(existing.homeRealPath, real)) {
          if (!existing.duplicates.some((duplicate) => samePath(duplicate.path, real))) {
            existing.duplicates.push({ path: real, displayPath: this.display(real) });
          }
          this.addDiagnostic(diagnostics, {
            path: real,
            displayPath: this.display(real),
            code: 'duplicate-local',
            message: `与受管技能「${definition.name}」同名，此本地本体未被纳管。`,
          });
        }
        continue;
      }
      const claim: Claim = {
        id: localRecord.id,
        name: definition.name,
        description: definition.description,
        origin: 'local',
        homePath: real,
        homeRealPath: real,
        definition,
        updatedAt: localRecord.updatedAt,
        duplicates: [],
        status: 'ready',
        statusLabel: statusLabel('ready'),
      };
      claims.set(claim.name, claim);
      claimsById.set(claim.id, claim);
      this.ensureLocalSkillRecord(claim, nowIso);
    }

    // 2. Auto-discover local skills in ~/Skills and configured local folders.
    for (const spec of this.getLocalDirSpecs()) {
      const stat = await fs.stat(spec.path).catch(() => null);
      if (!stat?.isDirectory()) continue;
      const overlappingRoot = rootPaths.find((root) => isSameOrInside(root, spec.path));
      if (overlappingRoot) {
        this.addDiagnostic(diagnostics, {
          path: spec.path,
          displayPath: this.display(spec.path),
          code: 'local-dir-overlap',
          message: '本地发现目录位于某个 Agent 根目录内，已跳过扫描；请把它移到独立的技能目录。',
        });
        continue;
      }
      await this.scanLocalDiscoveryDirectory({
        dir: spec.path,
        claims,
        claimsById,
        diagnostics,
        rootPaths,
        nowIso,
      });
    }

    // 3. Adopt real local skill directories found directly inside Agent roots:
    // move the Home into the managed library, then leave a link in place so the
    // skill stays immediately available.
    for (const occurrence of occurrences) {
      const entries = await this.loadRootEntries(occurrence.root.rootPath, rootCache);
      const sortedEntries = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of sortedEntries) {
        if (entry.isSymbolicLink || !entry.isDirectory) continue;
        if (claims.has(entry.name)) continue;
        const inspection = await this.inspectPlainDirectory(entry.path);
        if (inspection.kind === 'not-directory') continue;
        if (inspection.kind === 'invalid' || !inspection.definition) {
          this.addDiagnostic(diagnostics, {
            path: entry.path,
            displayPath: this.display(entry.path),
            code: 'invalid-skill',
            message: inspection.reason ?? 'SKILL.md 不合法，未自动纳管。',
          });
          continue;
        }
        const definition = inspection.definition;
        if (definition.name !== entry.name) {
          this.addDiagnostic(diagnostics, {
            path: entry.path,
            displayPath: this.display(entry.path),
            code: 'invalid-skill',
            message: `目录名“${entry.name}”与 SKILL.md 中的 name“${definition.name}”不一致，未自动纳管。`,
          });
          continue;
        }
        if (claims.has(definition.name)) continue;
        let adopted;
        try {
          adopted = await adoptLocalDirectory(entry.path, this.libraryDir, this.platform);
        } catch (error) {
          this.addDiagnostic(diagnostics, {
            path: entry.path,
            displayPath: this.display(entry.path),
            code: 'adoption-failed',
            message: `自动纳管失败，原目录保持不变：${errorMessage(error)}`,
          });
          continue;
        }
        const homeReal = await fs.realpath(adopted.homePath);
        // The cached directory entry was read before the swap; reflect that the
        // original path is now a link when effective visibility is derived below.
        entry.isSymbolicLink = true;
        entry.isDirectory = false;
        const id = localSkillId(homeReal);
        const claim: Claim = {
          id,
          name: definition.name,
          description: definition.description,
          origin: 'local',
          homePath: homeReal,
          homeRealPath: homeReal,
          definition,
          updatedAt: nowIso,
          duplicates: [],
          status: 'ready',
          statusLabel: statusLabel('ready'),
        };
        claims.set(claim.name, claim);
        claimsById.set(claim.id, claim);
        this.ensureLocalSkillRecord(claim, nowIso);
        this.addActivationTarget({
          skillId: id,
          skillName: definition.name,
          agentId: occurrence.agentId,
          scopeKey: occurrence.scopeKey,
          targetPath: adopted.linkPath,
          root: occurrence.root,
          createdBy: 'app',
          nowIso,
        });
        dirty.value = true;
      }
    }

    // 4. Respect pre-existing links in Agent roots: adopt them as projections
    // (or, when they point at an unknown valid skill, as an external local Home).
    for (const occurrence of occurrences) {
      const entries = await this.loadRootEntries(occurrence.root.rootPath, rootCache);
      const sortedEntries = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of sortedEntries) {
        if (!entry.isSymbolicLink) continue;
        const inspection = await this.inspectLinkedDirectory(entry.path);
        if (inspection.kind === 'missing' || inspection.kind === 'not-directory') continue;
        if (inspection.kind === 'invalid' || !inspection.definition) continue;
        const definition = inspection.definition;
        if (definition.name !== entry.name) {
          this.addDiagnostic(diagnostics, {
            path: entry.path,
            displayPath: this.display(entry.path),
            code: 'invalid-skill',
            message: `链接目录名“${entry.name}”与 SKILL.md 中的 name“${definition.name}”不一致，未纳管该链接。`,
          });
          continue;
        }
        let real: string;
        try {
          real = await fs.realpath(entry.path);
        } catch {
          continue;
        }
        const existing = claims.get(definition.name);
        if (existing) {
          if (samePath(existing.homeRealPath, real)) {
            if (
              this.addActivationTarget({
                skillId: existing.id,
                skillName: existing.name,
                agentId: occurrence.agentId,
                scopeKey: occurrence.scopeKey,
                targetPath: entry.path,
                root: occurrence.root,
                createdBy: 'existing',
                nowIso,
              })
            ) {
              dirty.value = true;
            }
          }
          continue;
        }
        if (isSameOrInside(this.dataDir, real)) {
          // An orphan inside the managed library is still a legitimate external
          // Home if some external link points to it; let it be claimed below.
        }
        let manifest: Manifest;
        try {
          manifest = await buildManifestFromDirectory(real);
          if (!manifest.some((item) => item.path === 'SKILL.md')) continue;
        } catch (error) {
          this.addDiagnostic(diagnostics, {
            path: real,
            displayPath: this.display(real),
            code: 'invalid-skill',
            message: `链接指向的技能无法纳管：${errorMessage(error)}`,
          });
          continue;
        }
        const id = localSkillId(real);
        const claim: Claim = {
          id,
          name: definition.name,
          description: definition.description,
          origin: 'local',
          homePath: real,
          homeRealPath: real,
          definition,
          updatedAt: nowIso,
          duplicates: [],
          status: 'ready',
          statusLabel: statusLabel('ready'),
        };
        claims.set(claim.name, claim);
        claimsById.set(claim.id, claim);
        this.ensureLocalSkillRecord(claim, nowIso);
        this.addActivationTarget({
          skillId: id,
          skillName: definition.name,
          agentId: occurrence.agentId,
          scopeKey: occurrence.scopeKey,
          targetPath: entry.path,
          root: occurrence.root,
          createdBy: 'existing',
          nowIso,
        });
        dirty.value = true;
      }
    }

    // 5. Refresh derived remote status (drift/conflict/removed) and ensure its
    // inbox issue mirrors reality.
    for (const claim of claims.values()) {
      if (!claim.remote) continue;
      await this.refreshRemoteClaimStatus(claim, dirty);
      if (this.syncRemoteIssue(claim, nowIso)) dirty.value = true;
    }

    // 6. Verify every recorded projection against the filesystem.
    const activationViews: ActivationView[] = [];
    const activationHealth = new Map<string, ActivationView>();
    for (const record of [...this.state.activations]) {
      const claim = claimsById.get(record.skillId);
      if (!claim) {
        // The Home no longer exists in the inventory. Clean up only clearly
        // dangling links created by us; never touch valid or unmanaged paths.
        for (const target of record.targets) {
          if (target.createdBy !== 'app') continue;
          try {
            const stat = await fs.lstat(target.path);
            if (stat.isSymbolicLink()) {
              try {
                await fs.realpath(target.path);
              } catch {
                await removeDirectoryLink(target.path).catch(() => undefined);
              }
            }
          } catch {
            // already gone
          }
        }
        const index = this.state.activations.findIndex((item) => item.id === record.id);
        if (index >= 0) this.state.activations.splice(index, 1);
        this.resolveIssueByKey(activationIssueKey(record.skillId, record.agentId, record.scopeKey), nowIso);
        this.upsertIssue(
          {
            key: `orphan:${record.id}`,
            kind: 'activation-broken',
            severity: 'info',
            title: `「${record.skillName ?? record.skillId}」已不在技能库中`,
            body: `技能本体可能被移动或删除了；相关的投影记录已清理，不再跟踪这些链接（未删除任何未纳管文件）。`,
            skillId: record.skillId,
            skillName: record.skillName,
            agentId: record.agentId,
            scopeKey: record.scopeKey,
            actions: [{ id: 'acknowledge', label: '知道了', tone: 'primary' }],
          },
          nowIso,
        );
        dirty.value = true;
        continue;
      }
      const targets: ActivationTargetView[] = [];
      let active = 0;
      let blocked = 0;
      for (const target of record.targets) {
        const status = await classifyLinkTarget(target.path, claim.homePath);
        if (status.status === 'active') active += 1;
        else if (status.status === 'blocked') blocked += 1;
        targets.push({
          path: target.path,
          displayPath: this.display(target.path),
          rootPath: target.rootPath,
          rootLabel: target.rootLabel,
          rootScope: target.rootScope,
          workspaceId: target.workspaceId,
          createdBy: target.createdBy,
          status: status.status,
          ...(status.status !== 'active' ? { message: status.message } : {}),
        });
      }
      let health: ActivationHealth;
      if (targets.length > 0 && active === targets.length) health = 'active';
      else if (active > 0) health = 'partial';
      else if (blocked > 0) health = 'blocked';
      else health = 'broken';
      const message =
        health === 'active'
          ? '投影已验证。'
          : health === 'partial'
            ? `${active}/${targets.length} 个投影有效，其余投影缺失或被占用。`
            : health === 'blocked'
              ? '目标位置被占用，投影未写入或已被替换。'
              : '已记录的投影全部缺失。';
      const view: ActivationView = {
        id: record.id,
        skillId: record.skillId,
        agentId: record.agentId,
        scopeKey: record.scopeKey,
        status: health,
        message,
        targets,
        createdAt: record.createdAt,
      };
      activationViews.push(view);
      activationHealth.set(activationIssueKey(record.skillId, record.agentId, record.scopeKey), view);

      const key = activationIssueKey(record.skillId, record.agentId, record.scopeKey);
      if (health === 'active') {
        if (this.resolveIssueByKey(key, nowIso)) dirty.value = true;
      } else {
        const notes = targets
          .filter((target) => target.status !== 'active')
          .map((target) => `${target.displayPath}：${target.message ?? (target.status === 'missing' ? '投影缺失' : '目标被占用')}`)
          .join('；');
        const scope = this.scopeLabel(record.scopeKey);
        const issueTitle =
          health === 'partial'
            ? `「${claim.name}」的部分投影缺失`
            : health === 'blocked'
              ? `「${claim.name}」的投影被阻塞`
              : `「${claim.name}」的投影缺失`;
        if (
          this.upsertIssue(
            {
              key,
              kind: health === 'blocked' ? 'activation-blocked' : 'activation-broken',
              severity: 'warning',
              title: issueTitle,
              body: `${this.agentName(record.agentId)} · ${scope}：${notes || message}`,
              sourceId: claim.remote?.record.sourceId,
              sourceLabel: claim.remote?.source?.label,
              skillId: claim.id,
              skillName: claim.name,
              agentId: record.agentId,
              scopeKey: record.scopeKey,
              actions: [
                { id: 'retry-activation', label: '重试投影', tone: 'primary' },
                { id: 'forget-activation', label: '移除记录', tone: 'quiet' },
              ],
            },
            nowIso,
          )
        ) {
          dirty.value = true;
        }
      }
    }

    // 7. Derive effective visibility from real root directories.
    const effective = await this.computeEffective(
      [...claims.values()],
      adapters,
      workspaces,
      activationViews,
      rootCache,
    );

    const prunedIssues = pruneIssues(this.state.issues);
    if (prunedIssues.length !== this.state.issues.length) {
      this.state.issues = prunedIssues;
      dirty.value = true;
    }
    const prunedReceipts = pruneReceipts(this.state.receipts);
    if (prunedReceipts.length !== this.state.receipts.length) {
      this.state.receipts = prunedReceipts;
      dirty.value = true;
    }

    if (dirty.value) {
      await saveConfig(this.dataDir, this.state);
    }
    this.pendingStateDirty = false;

    const skillViews: SkillView[] = [...claims.values()]
      .map((claim) => {
        const source = claim.remote?.source;
        const remoteInfo = claim.remote
          ? {
              sourceId: claim.remote.record.sourceId,
              label: source?.label ?? claim.remote.record.sourceId,
              refLabel: source?.resolvedRef ?? '默认分支',
              subPath: source?.subPath ?? null,
              commit: claim.remote.record.appliedCommit,
              commitShort: shortCommit(claim.remote.record.appliedCommit),
            }
          : undefined;
        return {
          id: claim.id,
          name: claim.name,
          description: claim.description,
          origin: claim.origin,
          homePath: claim.homePath,
          homeDisplayPath: this.display(claim.homePath),
          ...(remoteInfo ? { remote: remoteInfo } : {}),
          status: claim.status,
          statusLabel: claim.statusLabel,
          ...(claim.statusDetail ? { statusDetail: claim.statusDetail } : {}),
          updatedAt: claim.updatedAt,
          invocation: claim.definition.invocation,
          duplicates: [...claim.duplicates].sort((a, b) => a.path.localeCompare(b.path)),
        } satisfies SkillView;
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }));

    const sourceViews: SourceView[] = this.state.sources.map((source) => {
      const installed = this.state.remoteSkills.filter((skill) => skill.sourceId === source.id);
      const commit = source.lastCommit;
      return {
        id: source.id,
        label: source.label,
        repoUrl: source.repoUrl,
        refLabel: source.resolvedRef || source.ref || '默认分支',
        subPath: source.subPath,
        resolvedRef: source.resolvedRef,
        ...(commit ? { lastCommit: commit, lastCommitShort: shortCommit(commit) } : {}),
        installedSkillNames: installed.map((skill) => skill.name),
        ...(source.lastCheckedAt ? { lastCheckedAt: source.lastCheckedAt } : {}),
        ...(source.lastRefreshedAt ? { lastRefreshedAt: source.lastRefreshedAt } : {}),
        lastStatus: source.lastStatus,
        ...(source.lastError ? { lastError: source.lastError } : {}),
        uninstalledUpstreamCount: source.uninstalledUpstream.length,
      };
    });

    const severityRank: Record<IssueSeverity, number> = { error: 0, warning: 1, info: 2 };
    const sortedIssues = [...this.state.issues].sort((a, b) => {
      if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
      if (a.status === 'open') {
        const rank = severityRank[a.severity] - severityRank[b.severity];
        if (rank !== 0) return rank;
        return dateSortDesc(a.updatedAt, b.updatedAt);
      }
      return dateSortDesc(a.resolvedAt ?? a.updatedAt, b.resolvedAt ?? b.updatedAt);
    });
    const sortedReceipts = [...this.state.receipts].sort((a, b) => dateSortDesc(a.finishedAt, b.finishedAt));
    const localDirs = await this.localDirViews();
    const settings: SettingsView = {
      refreshIntervalMinutes: this.state.settings.refreshIntervalMinutes,
      closeToTray: this.state.settings.closeToTray,
      theme: this.state.settings.theme,
    };

    const snapshot: Snapshot = {
      revision: this.revision,
      scannedAt: nowIso,
      skills: skillViews,
      workspaces: workspaces.map((workspace) => this.workspaceDisplay(workspace)),
      agents: adapters.map(toAgentView),
      activations: activationViews,
      effective,
      sources: sourceViews,
      settings,
      localDirs,
      inbox: { issues: sortedIssues, receipts: sortedReceipts },
      diagnostics: [...diagnostics].sort((a, b) => a.path.localeCompare(b.path)),
      ...(this.state.lastRefreshAt ? { lastRefreshAt: this.state.lastRefreshAt } : {}),
    };
    const fingerprint = JSON.stringify({ ...snapshot, scannedAt: '', revision: 0 });
    const changed = fingerprint !== this.lastFingerprint;
    if (changed) {
      this.revision += 1;
      this.lastFingerprint = fingerprint;
      snapshot.revision = this.revision;
      this.snapshot = snapshot;
      if (this.initialized) this.emitSnapshot(snapshot);
      else this.snapshot = snapshot;
    } else {
      snapshot.revision = this.revision;
      this.snapshot = snapshot;
    }
    return snapshot;
  }

  /* ---------------------------------------------------------------------- */
  /* Activation                                                               */
  /* ---------------------------------------------------------------------- */

  private rootRuntimeFor(agent: AgentRuntime, scopeKey: string, rootPath: string): RootRuntime | undefined {
    return getRootsForContext(agent, scopeKey, this.state.workspaces).find((root) =>
      samePath(root.rootPath, rootPath),
    );
  }

  private markActivationBlocked(params: {
    skill: SkillView;
    agent: AgentRuntime;
    scopeKey: string;
    detail: string;
    nowIso: string;
    acknowledge?: boolean;
  }): void {
    const { skill, agent, scopeKey, detail, nowIso } = params;
    const key = activationIssueKey(skill.id, agent.id, scopeKey);
    const actions: IssueAction[] = [{ id: 'retry-activation', label: '重试投影', tone: 'primary' }];
    if (params.acknowledge) actions.push({ id: 'acknowledge', label: '知道了', tone: 'quiet' });
    this.upsertIssue(
      {
        key,
        kind: 'activation-blocked',
        severity: 'warning',
        title: `「${skill.name}」未能为 ${agent.name} 启用`,
        body: `${agent.name} · ${this.scopeLabel(scopeKey)}：${detail}`,
        sourceId: skill.remote?.sourceId,
        sourceLabel: skill.remote?.label,
        skillId: skill.id,
        skillName: skill.name,
        agentId: agent.id,
        scopeKey,
        actions,
      },
      nowIso,
    );
  }

  private async enableRelation(
    skill: SkillView,
    agent: AgentRuntime,
    scopeKey: string,
  ): Promise<{ changed: boolean; blockedMessage?: string }> {
    const nowIso = isoNow(this.now);
    const homeStat = await fs.stat(skill.homePath).catch(() => null);
    if (!homeStat || !homeStat.isDirectory()) {
      throw new AppError('NOT_FOUND', '技能本体目录不存在，无法创建投影。请先刷新技能状态或采用上游版本。');
    }
    const primary = getPrimaryMaterializeRoot(agent, scopeKey, this.state.workspaces);
    if (!primary) {
      throw new AppError('VALIDATION', '该 Agent 在此作用域没有可写入的物化根目录。');
    }
    const existing = this.state.activations.find(
      (item) => item.skillId === skill.id && item.agentId === agent.id && item.scopeKey === scopeKey,
    );

    if (existing) {
      const blockedMessages: string[] = [];
      let changed = false;
      if (existing.targets.length === 0) {
        const root = this.rootRuntimeFor(agent, scopeKey, primary.rootPath);
        if (!root) throw new AppError('VALIDATION', '找不到物化根目录的适配器声明。');
        const targetPath = path.join(primary.rootPath, skill.name);
        await ensureDir(primary.rootPath);
        await createDirectoryLink(skill.homePath, targetPath, this.platform);
        this.addActivationTarget({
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
        const state = await classifyLinkTarget(target.path, skill.homePath);
        if (state.status === 'active') continue;
        if (state.status === 'blocked') {
          blockedMessages.push(`${this.display(target.path)}：${state.message}`);
          continue;
        }
        try {
          await createDirectoryLink(skill.homePath, target.path, this.platform);
          target.createdBy = 'app';
          changed = true;
        } catch (error) {
          blockedMessages.push(`${this.display(target.path)}：${errorMessage(error)}`);
        }
      }
      if (changed) this.pendingStateDirty = true;
      if (changed) this.resolveIssueByKey(activationIssueKey(skill.id, agent.id, scopeKey), nowIso);
      return {
        changed,
        ...(blockedMessages.length > 0 ? { blockedMessage: blockedMessages.join('；') } : {}),
      };
    }

    const targetPath = path.join(primary.rootPath, skill.name);
    const existingEntry = await fs.lstat(targetPath).catch(() => null);
    if (existingEntry) {
      if (existingEntry.isSymbolicLink()) {
        const linkState = await classifyLinkTarget(targetPath, skill.homePath);
        if (linkState.status === 'active') {
          const root = this.rootRuntimeFor(agent, scopeKey, primary.rootPath);
          if (!root) throw new AppError('VALIDATION', '找不到物化根目录的适配器声明。');
          const changed = this.addActivationTarget({
            skillId: skill.id,
            skillName: skill.name,
            agentId: agent.id,
            scopeKey,
            targetPath,
            root,
            createdBy: 'existing',
            nowIso,
          });
          if (changed) this.pendingStateDirty = true;
          this.resolveIssueByKey(activationIssueKey(skill.id, agent.id, scopeKey), nowIso);
          return { changed };
        }
        const detail = `${this.display(targetPath)}：${linkState.message}`;
        this.markActivationBlocked({ skill, agent, scopeKey, detail, nowIso, acknowledge: true });
        return { changed: false, blockedMessage: detail };
      }
      if (existingEntry.isDirectory() && samePath(targetPath, skill.homePath)) {
        throw new AppError('VALIDATION', '技能本体直接位于该 Agent 根目录中，无需也无法再创建投影。');
      }
      const detail = existingEntry.isDirectory()
        ? `${this.display(targetPath)}：目标位置被一个实体目录占用。`
        : `${this.display(targetPath)}：目标位置被其他文件占用。`;
      this.markActivationBlocked({ skill, agent, scopeKey, detail, nowIso, acknowledge: true });
      return { changed: false, blockedMessage: detail };
    }

    const root = this.rootRuntimeFor(agent, scopeKey, primary.rootPath);
    if (!root) throw new AppError('VALIDATION', '找不到物化根目录的适配器声明。');
    try {
      await ensureDir(primary.rootPath);
      await createDirectoryLink(skill.homePath, targetPath, this.platform);
    } catch (error) {
      const detail = `${this.display(targetPath)}：${errorMessage(error)}`;
      this.markActivationBlocked({ skill, agent, scopeKey, detail, nowIso, acknowledge: true });
      return { changed: false, blockedMessage: detail };
    }
    this.addActivationTarget({
      skillId: skill.id,
      skillName: skill.name,
      agentId: agent.id,
      scopeKey,
      targetPath,
      root,
      createdBy: 'app',
      nowIso,
    });
    this.pendingStateDirty = true;
    this.resolveIssueByKey(activationIssueKey(skill.id, agent.id, scopeKey), nowIso);
    return { changed: true };
  }

  private async disableRelation(
    skill: SkillView,
    agent: AgentRuntime,
    scopeKey: string,
  ): Promise<{ changed: boolean; note?: string }> {
    const nowIso = isoNow(this.now);
    const roots = getRootsForContext(agent, scopeKey, this.state.workspaces);
    const existing = this.state.activations.find(
      (item) => item.skillId === skill.id && item.agentId === agent.id && item.scopeKey === scopeKey,
    );
    const homeReal = await fs.realpath(skill.homePath).catch(() => path.resolve(skill.homePath));

    // If the Home itself lives directly inside a root, it is native visibility
    // and cannot be turned off without touching the Home; refuse explicitly.
    for (const root of roots) {
      const candidate = path.join(root.rootPath, skill.name);
      const stat = await fs.lstat(candidate).catch(() => null);
      if (!stat) continue;
      if (!stat.isSymbolicLink() && stat.isDirectory() && samePath(candidate, homeReal)) {
        throw new AppError(
          'CONFLICT',
          `技能本体直接位于 ${agent.name} 的扫描目录中，无法仅通过移除投影停用；请先将本体迁入本地技能目录。`,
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
        if (stat.isDirectory() && samePath(candidate, homeReal)) {
          throw new AppError('CONFLICT', '目标位置是技能本体实体目录，无法停用。');
        }
        leftover.push(this.display(candidate));
        continue;
      }
      let resolved: string | null = null;
      try {
        resolved = await fs.realpath(candidate);
      } catch {
        resolved = null;
      }
      if (resolved && !samePath(resolved, homeReal)) {
        leftover.push(this.display(candidate));
        continue;
      }
      await removeDirectoryLink(candidate);
      removedCount += 1;
      changed = true;
    }
    if (removedCount === 0 && existing && existing.targets.some((target) => !leftover.includes(this.display(target.path)))) {
      // Every recorded target was already missing; removing the stale record
      // still changes app state and is undoable.
    }
    if (existing) {
      const index = this.state.activations.findIndex((item) => item.id === existing.id);
      if (index >= 0) {
        this.state.activations.splice(index, 1);
        changed = true;
        this.pendingStateDirty = true;
      }
      this.resolveIssueByKey(activationIssueKey(skill.id, agent.id, scopeKey), nowIso);
    }
    if (leftover.length > 0) {
      note = `以下同名位置不是指向本体的投影，未被触碰：${leftover.join('、')}`;
    }
    if (changed) this.pendingStateDirty = true;
    return { changed, ...(note ? { note } : {}) };
  }

  async setActivation(input: {
    skillId: string;
    agentId: string;
    scopeKey: string;
    enabled: boolean;
  }): Promise<ActivationResult> {
    this.assertInitialized();
    return this.setActivationInternal(input, { recordUndo: true });
  }

  private async setActivationInternal(
    input: { skillId: string; agentId: string; scopeKey: string; enabled: boolean },
    options: { recordUndo: boolean },
  ): Promise<ActivationResult> {
    return this.enqueue(async () => {
      const snapshotBefore = this.snapshot;
      if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
      if (
        typeof input.skillId !== 'string' ||
        typeof input.agentId !== 'string' ||
        typeof input.scopeKey !== 'string' ||
        typeof input.enabled !== 'boolean'
      ) {
        throw new AppError('VALIDATION', '激活请求参数不合法。');
      }
      const scopeKey = input.scopeKey;
      if (scopeKey !== SCOPE_GLOBAL && !this.state.workspaces.some((workspace) => workspace.id === scopeKey)) {
        throw new AppError('NOT_FOUND', '所选工作区不存在，可能已被移除。');
      }
      const agent = findAdapter(this.adapters, input.agentId);
      if (!agent) throw new AppError('NOT_FOUND', '找不到目标 Agent。');
      if (!isAgentTargetable(agent)) {
        throw new AppError('VALIDATION', `尚未探测到 ${agent.name} 的根目录，无法作为目标使用。`);
      }
      const skill = snapshotBefore.skills.find((item) => item.id === input.skillId);
      if (!skill) throw new AppError('NOT_FOUND', '技能已不在库存中，请刷新后重试。');
      const nowIso = isoNow(this.now);
      let changed = false;
      let blockedMessage: string | undefined;
      let disableNote: string | undefined;
      if (input.enabled) {
        const result = await this.enableRelation(skill, agent, scopeKey);
        changed = result.changed;
        blockedMessage = result.blockedMessage;
      } else {
        const result = await this.disableRelation(skill, agent, scopeKey);
        changed = result.changed;
        disableNote = result.note;
      }
      const snapshot = await this.reconcileInternal();
      const relation = snapshot.activations.find(
        (item) => item.skillId === skill.id && item.agentId === agent.id && item.scopeKey === scopeKey,
      );
      const scope = this.scopeLabel(scopeKey);
      let outcome: ActivationOutcome;
      let verified: boolean;
      let message: string;
      if (input.enabled) {
        if (relation?.status === 'active') {
          outcome = 'active';
          verified = true;
          message = changed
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
      if (options.recordUndo && changed) {
        undoToken = randomId('undo', 8);
        this.undoEntries.set(undoToken, {
          skillId: skill.id,
          agentId: agent.id,
          scopeKey,
          previousEnabled: !input.enabled,
          createdAt: nowIso,
        });
        while (this.undoEntries.size > MAX_UNDO_ENTRIES) {
          const oldestKey = this.undoEntries.keys().next().value as string | undefined;
          if (!oldestKey) break;
          this.undoEntries.delete(oldestKey);
        }
      }
      return {
        verified,
        outcome,
        message,
        snapshot,
        ...(undoToken ? { undoToken } : {}),
      };
    });
  }

  async undo(input: { undoToken: string }): Promise<ActivationResult> {
    this.assertInitialized();
    if (!input || typeof input.undoToken !== 'string') {
      throw new AppError('UNDO_EXPIRED', '撤销信息无效。');
    }
    const entry = this.undoEntries.get(input.undoToken);
    if (!entry) throw new AppError('UNDO_EXPIRED', '撤销已过期或已使用。');
    this.undoEntries.delete(input.undoToken);
    return this.setActivationInternal(
      {
        skillId: entry.skillId,
        agentId: entry.agentId,
        scopeKey: entry.scopeKey,
        enabled: entry.previousEnabled,
      },
      { recordUndo: false },
    );
  }

  /* ---------------------------------------------------------------------- */
  /* Workspaces, local discovery, custom Agents and settings                 */
  /* ---------------------------------------------------------------------- */

  private uniqueWorkspaceName(base: string): string {
    const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 48) || '工作区';
    const used = new Set(this.state.workspaces.map((workspace) => workspace.name.toLowerCase()));
    if (!used.has(clean.toLowerCase())) return clean;
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${clean} ${index}`;
      if (!used.has(candidate.toLowerCase())) return candidate;
    }
    return `${clean} ${Date.now()}`;
  }

  async addWorkspace(input: AddWorkspaceRequest): Promise<AddWorkspaceResult> {
    this.assertInitialized();
    return this.enqueue(async () => {
      if (!input || typeof input.path !== 'string') {
        throw new AppError('VALIDATION', '请输入项目目录路径。');
      }
      const raw = expandHome(input.path, this.homeDir);
      if (!path.isAbsolute(raw)) throw new AppError('VALIDATION', '工作区路径必须是绝对路径。');
      let stat;
      try {
        stat = await fs.stat(raw);
      } catch {
        throw new AppError('VALIDATION', '该目录不存在，请检查路径。');
      }
      if (!stat.isDirectory()) throw new AppError('VALIDATION', '工作区路径必须是一个目录。');
      const resolved = await fs.realpath(raw);
      if (isFilesystemRoot(resolved)) throw new AppError('VALIDATION', '不能把磁盘根目录注册为工作区。');
      if (samePath(resolved, this.homeDir)) throw new AppError('VALIDATION', '不能把用户主目录本身注册为工作区。');
      if (isSameOrInside(this.dataDir, resolved)) {
        throw new AppError('VALIDATION', '不能把应用数据目录或其子目录注册为工作区。');
      }
      if (this.state.workspaces.some((workspace) => samePath(workspace.path, resolved))) {
        throw new AppError('CONFLICT', '这个目录已经是一个已注册的工作区。');
      }
      if (
        this.state.workspaces.some(
          (workspace) => isSameOrInside(workspace.path, resolved) || isSameOrInside(resolved, workspace.path),
        )
      ) {
        throw new AppError('CONFLICT', '该目录与已注册工作区重叠（相同或互相包含），请选择独立的项目根目录。');
      }
      const nameInput = typeof input.name === 'string' ? input.name.trim() : '';
      const baseName = nameInput || path.basename(resolved) || '工作区';
      const workspace: WorkspaceRecord = {
        id: randomId('ws', 8),
        name: this.uniqueWorkspaceName(baseName),
        path: resolved,
        createdAt: isoNow(this.now),
      };
      this.state.workspaces.push(workspace);
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return {
        snapshot,
        workspaceId: workspace.id,
        message: `已添加工作区「${workspace.name}」；只注册项目并读取其中的 Agent 技能目录，不会修改项目文件。`,
      };
    });
  }

  private async removeActivationRecords(
    predicate: (record: ActivationRecord) => boolean,
    options: { removeExistingLinks: boolean },
  ): Promise<{ removedLinks: string[]; leftExistingLinks: string[] }> {
    const records = this.state.activations.filter(predicate);
    const removedLinks: string[] = [];
    const leftExistingLinks: string[] = [];
    const snapshot = this.snapshot;
    for (const record of records) {
      const skill = snapshot?.skills.find((item) => item.id === record.skillId);
      for (const target of record.targets) {
        if (target.createdBy === 'existing' && !options.removeExistingLinks) {
          leftExistingLinks.push(this.display(target.path));
          continue;
        }
        let stat;
        try {
          stat = await fs.lstat(target.path);
        } catch {
          continue;
        }
        if (!stat.isSymbolicLink()) {
          leftExistingLinks.push(this.display(target.path));
          continue;
        }
        let resolved: string | null = null;
        try {
          resolved = await fs.realpath(target.path);
        } catch {
          resolved = null;
        }
        if (skill && resolved && !samePath(resolved, skill.homePath)) {
          leftExistingLinks.push(this.display(target.path));
          continue;
        }
        if (!skill && resolved) {
          leftExistingLinks.push(this.display(target.path));
          continue;
        }
        try {
          await removeDirectoryLink(target.path);
          removedLinks.push(this.display(target.path));
        } catch {
          leftExistingLinks.push(this.display(target.path));
        }
      }
      const index = this.state.activations.findIndex((item) => item.id === record.id);
      if (index >= 0) this.state.activations.splice(index, 1);
      this.resolveIssueByKey(activationIssueKey(record.skillId, record.agentId, record.scopeKey), isoNow(this.now));
    }
    if (removedLinks.length > 0 || records.length > 0) this.pendingStateDirty = true;
    return { removedLinks, leftExistingLinks };
  }

  async removeWorkspace(input: RemoveWorkspaceRequest): Promise<RemoveWorkspaceResult> {
    this.assertInitialized();
    return this.enqueue(async () => {
      const workspace = this.state.workspaces.find((item) => item.id === input?.workspaceId);
      if (!workspace) throw new AppError('NOT_FOUND', '工作区不存在，可能已被移除。');
      const cleaned = await this.removeActivationRecords(
        (record) => record.scopeKey === workspace.id,
        { removeExistingLinks: false },
      );
      const nowIso = isoNow(this.now);
      for (const issue of this.state.issues) {
        if (issue.status === 'open' && issue.scopeKey === workspace.id && issue.kind.startsWith('activation-')) {
          issue.status = 'resolved';
          issue.resolvedAt = nowIso;
          issue.updatedAt = nowIso;
          this.pendingStateDirty = true;
        }
      }
      this.state.workspaces = this.state.workspaces.filter((item) => item.id !== workspace.id);
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return {
        snapshot,
        removedLinks: cleaned.removedLinks,
        leftExistingLinks: cleaned.leftExistingLinks,
        message:
          cleaned.removedLinks.length > 0
            ? `已移除工作区「${workspace.name}」并清理 ${cleaned.removedLinks.length} 个由本应用创建的投影；技能本体与未纳管文件均未触碰。`
            : `已移除工作区「${workspace.name}」；未删除任何文件。`,
      };
    });
  }

  private async agentRootPaths(): Promise<string[]> {
    const adapters = await buildAdapters(this.state, this.homeDir);
    return getAllRootOccurrences(adapters, this.state.workspaces).map((occurrence) => occurrence.root.rootPath);
  }

  async addLocalDir(input: AddLocalDirRequest): Promise<MutationResult> {
    this.assertInitialized();
    return this.enqueue(async () => {
      if (!input || typeof input.path !== 'string') throw new AppError('VALIDATION', '请输入本地技能目录路径。');
      const raw = expandHome(input.path, this.homeDir);
      if (!path.isAbsolute(raw)) throw new AppError('VALIDATION', '本地技能目录必须是绝对路径。');
      let stat;
      try {
        stat = await fs.stat(raw);
      } catch {
        throw new AppError('VALIDATION', '本地技能目录不存在，请先创建文件夹。');
      }
      if (!stat.isDirectory()) throw new AppError('VALIDATION', '本地技能目录必须是一个文件夹。');
      const resolved = await fs.realpath(raw);
      if (isFilesystemRoot(resolved)) throw new AppError('VALIDATION', '不能把磁盘根目录加入本地发现。');
      if (samePath(resolved, this.homeDir)) throw new AppError('VALIDATION', '不能把用户主目录本身作为本地技能目录。');
      if (isSameOrInside(this.dataDir, resolved)) {
        throw new AppError('VALIDATION', '不能选择应用数据目录或其子目录作为本地发现目录。');
      }
      if (samePath(resolved, this.defaultLocalDir) || this.state.settings.localDiscoveryDirs.some((dir) => samePath(dir, resolved))) {
        throw new AppError('CONFLICT', '该目录已经在本地发现列表中。');
      }
      const roots = await this.agentRootPaths();
      if (roots.some((root) => isSameOrInside(root, resolved))) {
        throw new AppError(
          'VALIDATION',
          '本地发现目录不能位于 Agent 根目录内（否则技能会绕过激活直接可见）。请选择独立的技能目录，例如 ~/Skills。',
        );
      }
      this.state.settings.localDiscoveryDirs.push(resolved);
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return {
        snapshot,
        message: `已添加本地发现目录 ${this.display(resolved)}；其中的合法技能会自动出现，内容不会被改写。`,
      };
    });
  }

  async removeLocalDir(input: RemoveLocalDirRequest): Promise<MutationResult> {
    this.assertInitialized();
    return this.enqueue(async () => {
      const rawPath = expandHome(input?.path ?? '', this.homeDir);
      const resolvedInput = await fs.realpath(rawPath).catch(() => path.resolve(rawPath));
      const target = this.state.settings.localDiscoveryDirs.find(
        (dir) => samePath(dir, input?.path ?? '') || samePath(dir, resolvedInput),
      );
      if (!target) {
        if (samePath(input?.path ?? '', this.defaultLocalDir) || samePath(resolvedInput, this.defaultLocalDir)) {
          throw new AppError('VALIDATION', '默认的 ~/Skills 目录不能被移除。');
        }
        throw new AppError('NOT_FOUND', '该本地发现目录不在列表中。');
      }
      this.state.settings.localDiscoveryDirs = this.state.settings.localDiscoveryDirs.filter(
        (dir) => !samePath(dir, target),
      );
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return {
        snapshot,
        message: `已停止扫描 ${this.display(target)}；不会删除其中的任何文件，也不会删除已安装技能的投影记录以外的内容。`,
      };
    });
  }

  async addCustomAgent(input: AddCustomAgentRequest): Promise<AddCustomAgentResult> {
    this.assertInitialized();
    return this.enqueue(async () => {
      if (!input || typeof input.name !== 'string' || typeof input.globalDir !== 'string' || typeof input.projectSubdir !== 'string') {
        throw new AppError('VALIDATION', '请完整填写自定义 Agent 的名称、全局目录与项目内目录。');
      }
      const name = input.name.trim();
      if (!name || name.length > 40) throw new AppError('VALIDATION', 'Agent 名称需为 1–40 个字符。');
      if (/[\u0000-\u001f\u007f]/.test(name)) throw new AppError('VALIDATION', 'Agent 名称包含非法字符。');
      const adapters = await buildAdapters(this.state, this.homeDir);
      if (adapters.some((adapter) => adapter.name.toLowerCase() === name.toLowerCase())) {
        throw new AppError('CONFLICT', `已存在名为“${name}”的 Agent。`);
      }
      const rawGlobal = expandHome(input.globalDir, this.homeDir);
      if (!path.isAbsolute(rawGlobal)) throw new AppError('VALIDATION', '全局目录必须是绝对路径。');
      const globalDir = await fs.realpath(rawGlobal).catch(() => path.resolve(rawGlobal));
      if (isFilesystemRoot(globalDir)) throw new AppError('VALIDATION', '全局目录不能是磁盘根目录。');
      if (isSameOrInside(this.dataDir, globalDir)) {
        throw new AppError('VALIDATION', '全局目录不能位于应用数据目录内。');
      }
      if (isSameOrInside(globalDir, this.homeDir) || isSameOrInside(globalDir, this.defaultLocalDir)) {
        throw new AppError(
          'VALIDATION',
          '自定义 Agent 的全局目录不能是用户主目录或包含本地发现目录（例如 ~/Skills）。请使用独立的目录，例如 ~/.myagent/skills。',
        );
      }
      for (const localDir of this.getLocalDirSpecs()) {
        if (isSameOrInside(globalDir, localDir.path) || isSameOrInside(localDir.path, globalDir)) {
          throw new AppError('VALIDATION', '自定义 Agent 的全局目录不能与本地技能目录重叠。');
        }
      }
      let projectSubdir: string;
      try {
        projectSubdir = normalizeProjectSubdir(input.projectSubdir);
      } catch (error) {
        throw new AppError('VALIDATION', errorMessage(error));
      }
      const effectiveWhen =
        typeof input.effectiveWhen === 'string' && input.effectiveWhen.trim()
          ? input.effectiveWhen.trim().slice(0, 120)
          : '新会话启动时';
      const record = {
        id: randomId('custom', 8),
        name,
        globalDir,
        projectSubdir,
        effectiveWhen,
        createdAt: isoNow(this.now),
      };
      this.state.customAgents.push(record);
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return {
        snapshot,
        agentId: record.id,
        message: `已添加自定义 Agent「${name}」。它的验证级别为“未验证”，请确认其目录约定与运行时行为一致。`,
      };
    });
  }

  async removeCustomAgent(input: RemoveCustomAgentRequest): Promise<RemoveCustomAgentResult> {
    this.assertInitialized();
    return this.enqueue(async () => {
      const agent = this.state.customAgents.find((item) => item.id === input?.agentId);
      if (!agent) throw new AppError('NOT_FOUND', '自定义 Agent 不存在，可能已被移除。');
      const cleaned = await this.removeActivationRecords(
        (record) => record.agentId === agent.id,
        { removeExistingLinks: false },
      );
      const nowIso = isoNow(this.now);
      for (const issue of this.state.issues) {
        if (
          issue.status === 'open' &&
          issue.agentId === agent.id &&
          issue.kind.startsWith('activation-')
        ) {
          issue.status = 'resolved';
          issue.resolvedAt = nowIso;
          issue.updatedAt = nowIso;
          this.pendingStateDirty = true;
        }
      }
      this.state.customAgents = this.state.customAgents.filter((item) => item.id !== agent.id);
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return {
        snapshot,
        removedLinks: cleaned.removedLinks,
        leftExistingLinks: cleaned.leftExistingLinks,
        message: `已移除自定义 Agent「${agent.name}」及其由本应用创建的投影；技能本体和未纳管文件均保留。`,
      };
    });
  }

  async updateSettings(input: UpdateSettingsRequest): Promise<MutationResult> {
    this.assertInitialized();
    return this.enqueue(async () => {
      if (!input || typeof input !== 'object') throw new AppError('VALIDATION', '设置内容不合法。');
      if (input.refreshIntervalMinutes !== undefined) {
        const minutes = input.refreshIntervalMinutes;
        if (
          typeof minutes !== 'number' ||
          !Number.isInteger(minutes) ||
          minutes < MIN_REFRESH_INTERVAL_MINUTES ||
          minutes > MAX_REFRESH_INTERVAL_MINUTES
        ) {
          throw new AppError(
            'VALIDATION',
            `自动刷新间隔必须是 ${MIN_REFRESH_INTERVAL_MINUTES}–${MAX_REFRESH_INTERVAL_MINUTES} 分钟之间的整数。`,
          );
        }
        this.state.settings.refreshIntervalMinutes = minutes;
      }
      if (input.closeToTray !== undefined) {
        if (typeof input.closeToTray !== 'boolean') throw new AppError('VALIDATION', '托盘设置必须是布尔值。');
        this.state.settings.closeToTray = input.closeToTray;
      }
      if (input.theme !== undefined) {
        if (input.theme !== 'system' && input.theme !== 'light' && input.theme !== 'dark') {
          throw new AppError('VALIDATION', '主题设置不合法。');
        }
        this.state.settings.theme = input.theme;
      }
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return { snapshot, message: '设置已保存。' };
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Remote sources: preview, install, refresh, remove                       */
  /* ---------------------------------------------------------------------- */

  private mirrorDirFor(parsed: ParsedGithubReference): string {
    return path.join(this.gitCacheDir, sha1Hex(parsed.canonicalUrl).slice(0, 20));
  }

  private async withMirrorLock<T>(mirrorDir: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.mirrorLocks.get(mirrorDir) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => gate);
    this.mirrorLocks.set(mirrorDir, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.mirrorLocks.get(mirrorDir) === tail) this.mirrorLocks.delete(mirrorDir);
    }
  }

  private async ensureMirror(parsed: ParsedGithubReference): Promise<string> {
    const mirrorDir = this.mirrorDirFor(parsed);
    await this.withMirrorLock(mirrorDir, async () => {
      await this.git.ensureMirror(this.resolveRemoteUrl(parsed), mirrorDir);
    });
    return mirrorDir;
  }

  private parsedForSource(source: RemoteSourceRecord): ParsedGithubReference {
    return {
      owner: source.owner,
      repo: source.repo,
      label: source.label,
      canonicalUrl: source.repoUrl,
      treeSegments: null,
    };
  }

  private findExistingSource(parsed: ParsedGithubReference, locator: ResolvedLocator): RemoteSourceRecord | undefined {
    const subPath = locator.subPath ?? null;
    return this.state.sources.find(
      (source) =>
        source.owner === parsed.owner &&
        source.repo === parsed.repo &&
        (source.subPath ?? null) === subPath &&
        ((source.ref ?? null) === (locator.ref ?? null) || source.resolvedRef === locator.resolvedRef),
    );
  }

  private validatePreviewInput(input: SourcePreviewRequest): void {
    if (!input || typeof input !== 'object' || typeof input.reference !== 'string') {
      throw new AppError('VALIDATION', '请输入 GitHub 仓库地址或 owner/repo。');
    }
    if (input.ref !== undefined && typeof input.ref !== 'string') {
      throw new AppError('VALIDATION', '分支或标签名不合法。');
    }
    if (input.subPath !== undefined && typeof input.subPath !== 'string') {
      throw new AppError('VALIDATION', '子目录不合法。');
    }
  }

  private async inspectRemote(
    parsed: ParsedGithubReference,
    input: { ref?: string; subPath?: string },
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
    const mirrorDir = await this.ensureMirror(parsed);
    const [refs, head] = await Promise.all([this.git.listRefs(mirrorDir), this.git.headRef(mirrorDir)]);
    const locator = resolveLocator(
      parsed,
      { ref: input.ref?.trim() ? input.ref : undefined, subPath: input.subPath?.trim() ? input.subPath : undefined },
      refs,
      head,
    );
    const commit = await this.git.resolveCommit(mirrorDir, locator.ref);
    const resolvedRef = locator.ref ?? head ?? locator.resolvedRef;
    const tree = await this.git.listTree(mirrorDir, commit);
    const scan = await scanUpstreamSkills(this.git, mirrorDir, tree, locator.subPath);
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

  async previewSource(input: SourcePreviewRequest): Promise<SourcePreview> {
    this.assertInitialized();
    this.validatePreviewInput(input);
    const parsed = parseGithubReference(input.reference);
    const inspected = await this.inspectRemote(parsed, { ref: input.ref, subPath: input.subPath });
    const existingSource = this.findExistingSource(parsed, inspected.locator);
    const snapshot = this.snapshot;
    const installedNames = new Set<string>();
    for (const record of this.state.remoteSkills) installedNames.add(record.name);
    const localNames = new Set(
      (snapshot?.skills ?? []).filter((skill) => skill.origin === 'local').map((skill) => skill.name),
    );
    const candidates: SourceCandidate[] = inspected.skills.map((skill) => {
      const name = skill.definition.name;
      const alreadyInstalled = Boolean(
        existingSource &&
          this.state.remoteSkills.some(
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
      subPath: inspected.locator.subPath,
      commit: inspected.commit,
      commitShort: shortCommit(inspected.commit),
      candidates,
      warnings: inspected.warnings,
      ...(existingSource ? { existingSourceId: existingSource.id } : {}),
    };
  }

  async installSource(input: InstallSourceRequest): Promise<InstallSourceResult> {
    this.assertInitialized();
    this.validatePreviewInput(input);
    if (!Array.isArray(input.selectedNames) || input.selectedNames.some((name) => typeof name !== 'string')) {
      throw new AppError('VALIDATION', '请选择要安装的技能。');
    }
    const selectedNames = [...new Set(input.selectedNames.map((name) => name.trim()).filter(Boolean))];
    if (selectedNames.length === 0) throw new AppError('VALIDATION', '请至少选择一个要安装的技能。');
    for (const name of selectedNames) {
      if (!isSkillName(name)) throw new AppError('VALIDATION', `技能名“${name}”不合法。`);
    }
    if (input.commit !== undefined && !/^[0-9a-f]{40,64}$/i.test(input.commit)) {
      throw new AppError('VALIDATION', '预览提交标识不合法。');
    }

    const parsed = parseGithubReference(input.reference);
    const inspected = await this.inspectRemote(parsed, { ref: input.ref, subPath: input.subPath });
    let commit = inspected.commit;
    if (input.commit) {
      const pinned = await this.git.resolveCommit(inspected.mirrorDir, input.commit);
      const pinnedTree = await this.git.listTree(inspected.mirrorDir, pinned);
      const pinnedScan = await scanUpstreamSkills(this.git, inspected.mirrorDir, pinnedTree, inspected.locator.subPath);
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

    // Read and verify every selected file before touching the library.
    const prepared = new Map<string, { skill: UpstreamSkill; files: UpstreamWriteFile[]; manifest: Manifest }>();
    for (const skill of selectedSkills) {
      const contents = await loadUpstreamSkillContents(this.git, inspected.mirrorDir, skill);
      prepared.set(skill.definition.name, {
        skill,
        files: contents.files,
        manifest: contents.manifest,
      });
    }

    return this.enqueue(async () => {
      await this.reconcileInternal();
      const nowIso = isoNow(this.now);
      const existingSource = this.findExistingSource(parsed, inspected.locator);
      const freshSnapshot = this.snapshot as Snapshot;
      const occupied = new Map(freshSnapshot.skills.map((skill) => [skill.name, skill]));
      const toInstall: Array<{ name: string; skill: UpstreamSkill }> = [];
      for (const skill of selectedSkills) {
        const name = skill.definition.name;
        const existing = occupied.get(name);
        if (existing) {
          if (existing.origin === 'remote' && existing.remote?.sourceId === existingSource?.id) {
            continue;
          }
          throw new AppError(
            'CONFLICT',
            `技能库中已存在同名技能「${name}」，为避免覆盖已保留现有内容。请先重命名或移除冲突项。`,
          );
        }
        toInstall.push({ name, skill });
      }
      if (toInstall.length === 0) {
        throw new AppError('CONFLICT', '所选技能均已安装，没有需要新增的内容。');
      }

      const sourceRecord: RemoteSourceRecord =
        existingSource ??
        ({
          id: randomId('src', 8),
          owner: parsed.owner,
          repo: parsed.repo,
          label: parsed.label,
          repoUrl: parsed.canonicalUrl,
          ref: inspected.locator.ref,
          resolvedRef: inspected.resolvedRef,
          subPath: inspected.locator.subPath,
          lastCommit: commit,
          lastCheckedAt: nowIso,
          lastRefreshedAt: nowIso,
          lastStatus: 'ok',
          uninstalledUpstream: [],
          createdAt: nowIso,
        } as RemoteSourceRecord);

      const createdHomes: string[] = [];
      const newRecords: RemoteSkillRecord[] = [];
      try {
        for (const item of toInstall) {
          const data = prepared.get(item.name);
          if (!data) throw new AppError('INTERNAL', '缺少已准备的技能内容。');
          const suffix = crypto.randomBytes(6).toString('hex');
          const id = `remote_${suffix}`;
          const homePath = path.join(this.libraryDir, `remote-${suffix}`);
          await publishNewSkillHome(this.libraryDir, homePath, data.files, data.manifest);
          createdHomes.push(homePath);
          newRecords.push({
            id,
            name: item.name,
            description: item.skill.definition.description,
            sourceId: sourceRecord.id,
            pathInSource: item.skill.pathInSource,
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
          await removeManagedHome(this.libraryDir, home).catch(() => undefined);
        }
        throw error;
      }

      if (!existingSource) this.state.sources.push(sourceRecord);
      this.state.remoteSkills.push(...newRecords);
      sourceRecord.resolvedRef = inspected.resolvedRef;
      sourceRecord.lastCommit = commit;
      sourceRecord.lastCheckedAt = nowIso;
      sourceRecord.lastRefreshedAt = nowIso;
      sourceRecord.lastStatus = 'ok';
      sourceRecord.lastError = undefined;
      const installedNames = new Set(
        this.state.remoteSkills.filter((record) => record.sourceId === sourceRecord.id).map((record) => record.name),
      );
      const occupiedNames = new Set([
        ...this.state.remoteSkills.map((record) => record.name),
        ...(this.snapshot?.skills ?? []).map((skill) => skill.name),
      ]);
      sourceRecord.uninstalledUpstream = inspected.skills
        .filter((skill) => !installedNames.has(skill.definition.name) && !occupiedNames.has(skill.definition.name))
        .map((skill) => ({ name: skill.definition.name, pathInSource: skill.pathInSource }));
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      const installedNamesResult = newRecords.map((record) => record.name);
      return {
        snapshot,
        sourceId: sourceRecord.id,
        installedNames: installedNamesResult,
        message: `已安装 ${installedNamesResult.length} 个技能到技能库：${installedNamesResult.join('、')}。可在库存中为 Agent 启用。`,
      };
    });
  }

  private async refreshOneSource(
    sourceId: string,
    trigger: RefreshTrigger,
  ): Promise<{ receipt: RefreshReceipt; snapshot: Snapshot } | null> {
    const startedAt = isoNow(this.now);
    const initialSource = this.state.sources.find((item) => item.id === sourceId);
    if (!initialSource) return null;
    const sourceCopy = { ...initialSource, uninstalledUpstream: [...initialSource.uninstalledUpstream] };
    const parsed = this.parsedForSource(sourceCopy);

    let fresh: {
      mirrorDir: string;
      commit: string;
      resolvedRef: string;
      tree: GitTreeEntry[];
      skills: UpstreamSkill[];
    };
    try {
      const mirrorDir = await this.ensureMirror(parsed);
      const head = await this.git.headRef(mirrorDir);
      const commit = await this.git.resolveCommit(mirrorDir, sourceCopy.ref);
      const resolvedRef = sourceCopy.ref ?? head ?? sourceCopy.resolvedRef;
      const tree = await this.git.listTree(mirrorDir, commit);
      const scan = await scanUpstreamSkills(this.git, mirrorDir, tree, sourceCopy.subPath);
      fresh = { mirrorDir, commit, resolvedRef, tree, skills: scan.skills };
    } catch (error) {
      return this.enqueue(async () => {
        const source = this.state.sources.find((item) => item.id === sourceId);
        if (!source) return null;
        const nowIso = isoNow(this.now);
        const message = errorMessage(error);
        source.lastCheckedAt = nowIso;
        source.lastRefreshedAt = nowIso;
        source.lastStatus = 'failed';
        source.lastError = message;
        this.upsertIssue(
          {
            key: sourceIssueKey(source.id),
            kind: 'source-failed',
            severity: 'error',
            title: `无法检查来源「${source.label}」`,
            body: `本次未改动任何技能，已有库存与激活不受影响。${message}`,
            sourceId: source.id,
            sourceLabel: source.label,
            actions: [
              { id: 'retry-refresh', label: '重试刷新', tone: 'primary' },
              { id: 'acknowledge', label: '知道了', tone: 'quiet' },
            ],
          },
          nowIso,
        );
        const receipt: RefreshReceipt = {
          id: randomId('receipt', 8),
          sourceId: source.id,
          sourceLabel: source.label,
          trigger,
          outcome: 'failed',
          title: '无法检查来源',
          summary: `${source.label} · ${message}`,
          startedAt,
          finishedAt: nowIso,
          changes: [{ kind: 'failed', detail: message }],
        };
        this.state.receipts.push(receipt);
        this.state.receipts = pruneReceipts(this.state.receipts);
        this.state.lastRefreshAt = nowIso;
        this.pendingStateDirty = true;
        const snapshot = await this.reconcileInternal();
        return { receipt, snapshot };
      });
    }

    return this.enqueue(async () => {
      const source = this.state.sources.find((item) => item.id === sourceId);
      if (!source) return null;
      const nowIso = isoNow(this.now);
      const changes: RefreshReceipt['changes'] = [];
      let updatedCount = 0;
      let removedCount = 0;
      let keptCount = 0;
      let failedCount = 0;
      let skippedCount = 0;
      let newCount = 0;
      let anyAttention = false;
      const records = this.state.remoteSkills.filter((record) => record.sourceId === sourceId);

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
          upstream = await inspectUpstreamSkill(this.git, fresh.mirrorDir, fresh.tree, record.pathInSource);
        } catch (error) {
          if (error instanceof UpstreamSkillError) problem = error;
          else throw error;
        }

        if (problem?.reason === 'missing') {
          if (!record.upstreamRemoved) record.upstreamRemovedAcknowledged = false;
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
          record.upstreamRemovedAcknowledged = false;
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
          if (!record.upstreamRemoved) record.upstreamRemovedAcknowledged = false;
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
          expected = await loadUpstreamSkillContents(this.git, fresh.mirrorDir, upstream);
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
          record.upstreamRemovedAcknowledged = false;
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
          record.upstreamRemovedAcknowledged = false;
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
          await publishSkillHome(this.libraryDir, record.homePath, expected.files, expected.manifest);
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
          record.upstreamRemovedAcknowledged = false;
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
          record.upstreamRemovedAcknowledged = false;
          failedCount += 1;
          anyAttention = true;
          changes.push({ kind: 'failed', skillName: record.name, detail: reason });
        }
      }

      const allInstalledNames = new Set(this.state.remoteSkills.map((record) => record.name));
      const localNames = new Set(
        (this.snapshot?.skills ?? []).filter((skill) => skill.origin === 'local').map((skill) => skill.name),
      );
      const previousUninstalled = new Set(
        source.uninstalledUpstream.map((item) => `${item.name}\u0000${item.pathInSource}`),
      );
      const currentUninstalled = fresh.skills.filter(
        (skill) => !allInstalledNames.has(skill.definition.name) && !localNames.has(skill.definition.name),
      );
      const newCandidates = currentUninstalled.filter(
        (skill) => !previousUninstalled.has(`${skill.definition.name}\u0000${skill.pathInSource}`),
      );
      newCount = newCandidates.length;
      for (const skill of newCandidates) {
        changes.push({
          kind: 'new-upstream',
          skillName: skill.definition.name,
          detail: `上游新增技能「${skill.definition.name}」（${skill.pathInSource || '.'}）；不会自动安装。`,
        });
      }

      source.lastCommit = fresh.commit;
      source.resolvedRef = fresh.resolvedRef;
      source.lastCheckedAt = nowIso;
      source.lastRefreshedAt = nowIso;
      source.lastStatus = anyAttention ? 'attention' : 'ok';
      source.lastError = undefined;
      source.uninstalledUpstream = currentUninstalled.map((skill) => ({
        name: skill.definition.name,
        pathInSource: skill.pathInSource,
      }));
      this.resolveIssueByKey(sourceIssueKey(source.id), nowIso);

      const outcome: RefreshReceipt['outcome'] = anyAttention
        ? 'attention'
        : updatedCount > 0
          ? 'updated'
          : 'up-to-date';
      let title: string;
      if (failedCount > 0) title = updatedCount > 0 ? '部分技能更新失败' : '技能更新失败';
      else if (keptCount > 0) title = '本地改动已保护';
      else if (removedCount > 0) title = '上游技能已移除';
      else if (updatedCount > 0) title = `${updatedCount} 个技能已更新`;
      else if (newCount > 0) title = '发现上游新增技能（未自动安装）';
      else title = '检查完成，无变更';
      const summaryParts = [`${fresh.resolvedRef} @ ${shortCommit(fresh.commit)}`];
      if (updatedCount > 0) summaryParts.push(`${updatedCount} 个已更新`);
      if (keptCount > 0) summaryParts.push(`${keptCount} 个本地改动已保护`);
      if (removedCount > 0) summaryParts.push(`${removedCount} 个上游已移除`);
      if (failedCount > 0) summaryParts.push(`${failedCount} 个失败`);
      if (skippedCount > 0) summaryParts.push(`${skippedCount} 个暂停自动更新`);
      if (newCount > 0) summaryParts.push(`${newCount} 个新技能未自动安装`);
      if (changes.length === 0) summaryParts.push('无变更');
      const receipt: RefreshReceipt = {
        id: randomId('receipt', 8),
        sourceId: source.id,
        sourceLabel: source.label,
        trigger,
        outcome,
        title,
        summary: `${source.label} · ${summaryParts.join(' · ')}`,
        startedAt,
        finishedAt: nowIso,
        changes,
      };
      this.state.receipts.push(receipt);
      this.state.receipts = pruneReceipts(this.state.receipts);
      this.state.lastRefreshAt = nowIso;
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return { receipt, snapshot };
    });
  }

  private async runRefreshJob<T>(job: () => Promise<T>): Promise<T> {
    const run = this.refreshChain.then(job, job);
    this.refreshChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private refreshChain: Promise<unknown> = Promise.resolve();

  async refreshAll(trigger: RefreshTrigger = 'manual'): Promise<RefreshResult> {
    this.assertInitialized();
    return this.runRefreshJob(async () => {
      const sourceIds = this.state.sources.map((source) => source.id);
      if (sourceIds.length === 0) {
        const snapshot = await this.scan();
        return { snapshot, receipts: [] };
      }
      const receipts: RefreshReceipt[] = [];
      for (const sourceId of sourceIds) {
        const result = await this.refreshOneSource(sourceId, trigger);
        if (result) receipts.push(result.receipt);
      }
      const snapshot = await this.getSnapshot();
      return { snapshot, receipts };
    });
  }

  async refreshSource(sourceId: string, trigger: RefreshTrigger = 'manual'): Promise<RefreshResult> {
    this.assertInitialized();
    return this.runRefreshJob(async () => {
      if (!this.state.sources.some((source) => source.id === sourceId)) {
        throw new AppError('NOT_FOUND', '来源不存在，可能已被移除。');
      }
      const result = await this.refreshOneSource(sourceId, trigger);
      if (!result) throw new AppError('NOT_FOUND', '来源不存在，可能已被移除。');
      return { snapshot: result.snapshot, receipts: [result.receipt] };
    });
  }

  async removeSource(input: RemoveSourceRequest): Promise<MutationResult> {
    this.assertInitialized();
    return this.enqueue(async () => {
      const source = this.state.sources.find((item) => item.id === input?.sourceId);
      if (!source) throw new AppError('NOT_FOUND', '来源不存在，可能已被移除。');
      const skills = this.state.remoteSkills.filter((record) => record.sourceId === source.id);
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
      const cleaned = await this.removeActivationRecords(
        (record) => ids.has(record.skillId),
        { removeExistingLinks: true },
      );
      for (const skill of skills) {
        await removeManagedHome(this.libraryDir, skill.homePath);
      }
      const nowIso = isoNow(this.now);
      this.state.remoteSkills = this.state.remoteSkills.filter((record) => record.sourceId !== source.id);
      this.state.sources = this.state.sources.filter((item) => item.id !== source.id);
      if (cleaned.leftExistingLinks.length > 0) {
        // Unlinked leftovers are not ours to delete; mention in the message.
      }
      for (const issue of this.state.issues) {
        if (issue.status !== 'open') continue;
        const skillRelated = issue.skillId !== undefined && ids.has(issue.skillId);
        const sourceRelated = issue.sourceId === source.id;
        if (skillRelated || sourceRelated) {
          issue.status = 'resolved';
          issue.resolvedAt = nowIso;
          issue.updatedAt = nowIso;
        }
      }
      this.resolveIssueByKey(sourceIssueKey(source.id), nowIso);
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      const names = skills.map((skill) => skill.name);
      return {
        snapshot,
        message: `已移除来源「${source.label}」并卸载 ${skills.length} 个受管技能${
          names.length > 0 ? `（${names.join('、')}）` : ''
        }；仅删除这些受管技能的本体与投影，本地技能与未纳管文件均未触碰。`,
      };
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Inbox actions                                                            */
  /* ---------------------------------------------------------------------- */

  private async keepLocalForIssue(issue: InboxIssue): Promise<MutationResult> {
    return this.enqueue(async () => {
      const nowIso = isoNow(this.now);
      const current = this.state.issues.find((item) => item.id === issue.id);
      if (!current || current.status !== 'open') {
        throw new AppError('CONFLICT', '该待处理项已经解决。');
      }
      const record = this.state.remoteSkills.find((item) => item.id === issue.skillId);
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
      record.upstreamRemovedAcknowledged = false;
      record.status = 'local-retained';
      record.statusDetail = '已保留本地改动；自动更新已暂停。';
      record.lastCheckedAt = nowIso;
      record.updatedAt = nowIso;
      this.pendingStateDirty = true;
      this.resolveIssueByKey(skillIssueKey(record.id), nowIso);
      const snapshot = await this.reconcileInternal();
      return {
        snapshot,
        message: `已保留「${record.name}」的本地改动；该技能将暂停自动更新，不再被上游覆盖。`,
      };
    });
  }

  private async adoptUpstreamForIssue(issue: InboxIssue): Promise<MutationResult> {
    if (!issue.skillId) throw new AppError('VALIDATION', '该待处理项没有关联技能。');
    const record0 = this.state.remoteSkills.find((item) => item.id === issue.skillId);
    if (!record0) throw new AppError('NOT_FOUND', '找不到对应的远端技能记录。');
    const source0 = this.state.sources.find((item) => item.id === record0.sourceId);
    if (!source0) throw new AppError('NOT_FOUND', '找不到对应的远端来源。');
    const parsed = this.parsedForSource(source0);
    const mirrorDir = this.mirrorDirFor(parsed);
    let fetchError: unknown = null;
    try {
      await this.ensureMirror(parsed);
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
        commit = await this.git.resolveCommit(mirrorDir, cached);
        resolvedRef = source0.resolvedRef;
      } else {
        const head = await this.git.headRef(mirrorDir);
        commit = await this.git.resolveCommit(mirrorDir, source0.ref);
        resolvedRef = source0.ref ?? head ?? source0.resolvedRef;
      }
      const tree = await this.git.listTree(mirrorDir, commit);
      const upstream = await inspectUpstreamSkill(this.git, mirrorDir, tree, record0.pathInSource);
      if (upstream.definition.name !== record0.name) {
        throw new UpstreamSkillError('missing', '上游同路径的技能名已经变化。');
      }
      upstreamDefinition = upstream.definition;
      contents = await loadUpstreamSkillContents(this.git, mirrorDir, upstream);
    } catch (error) {
      if (error instanceof UpstreamSkillError && error.reason === 'missing') {
        await this.enqueue(async () => {
          const rec = this.state.remoteSkills.find((item) => item.id === record0.id);
          if (rec) {
            rec.upstreamRemoved = true;
            rec.upstreamRemovedAcknowledged = false;
            rec.pendingUpstreamCommit = undefined;
            rec.lastError = undefined;
            rec.lastCheckedAt = isoNow(this.now);
            rec.status = 'upstream-removed';
            rec.statusDetail = '上游已不再提供该技能；本地版本已保留，不会自动删除。';
            this.pendingStateDirty = true;
          }
          await this.reconcileInternal();
        });
        throw new AppError('NOT_FOUND', '上游已不再提供这个技能，无法采用上游版本；本地内容保持不变。');
      }
      if (fetchError) throw fetchError;
      throw new AppError('GIT_FAILED', `无法采用上游版本：${errorMessage(error)}`);
    }

    return this.enqueue(async () => {
      const record = this.state.remoteSkills.find((item) => item.id === record0.id);
      const source = this.state.sources.find((item) => item.id === source0.id);
      if (!record || !source) throw new AppError('NOT_FOUND', '来源或技能已被移除，无法采用上游版本。');
      const nowIso = isoNow(this.now);
      const oldCommit = record.appliedCommit;
      await publishSkillHome(this.libraryDir, record.homePath, contents.files, contents.manifest);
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
      record.upstreamRemovedAcknowledged = false;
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
      this.resolveIssueByKey(sourceIssueKey(source.id), nowIso);
      const receipt: RefreshReceipt = {
        id: randomId('receipt', 8),
        sourceId: source.id,
        sourceLabel: source.label,
        trigger: 'manual',
        outcome: 'updated',
        title: '已采用上游版本',
        summary: `${source.label} · ${resolvedRef} @ ${shortCommit(commit)} · 已覆盖本地改动`,
        startedAt: nowIso,
        finishedAt: nowIso,
        changes: [
          {
            kind: 'updated',
            skillName: record.name,
            detail: `已用上游版本覆盖本地内容（${shortCommit(oldCommit)} → ${shortCommit(commit)}）。`,
          },
        ],
      };
      this.state.receipts.push(receipt);
      this.state.receipts = pruneReceipts(this.state.receipts);
      this.state.lastRefreshAt = nowIso;
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return {
        snapshot,
        message: fetchError
          ? '无法连接远端，已采用本地缓存的最近上游版本，本地改动已被覆盖。'
          : '已采用上游版本，本地改动已被覆盖。',
      };
    });
  }

  private async retryRefreshForIssue(issue: InboxIssue): Promise<MutationResult> {
    let result: RefreshResult;
    if (issue.sourceId && this.state.sources.some((source) => source.id === issue.sourceId)) {
      result = await this.refreshSource(issue.sourceId, 'manual');
    } else {
      result = await this.refreshAll('manual');
    }
    const failed = result.receipts.find(
      (receipt) => receipt.outcome === 'failed' || receipt.changes.some((change) => change.kind === 'failed'),
    );
    if (failed) {
      const detail =
        failed.changes.find((change) => change.kind === 'failed')?.detail ?? failed.summary;
      throw new AppError('GIT_FAILED', `刷新未成功：${detail}`);
    }
    const message =
      result.receipts.length === 0
        ? '当前没有远端来源可刷新。'
        : result.receipts.length === 1
          ? result.receipts[0]!.title
          : `已刷新 ${result.receipts.length} 个来源。`;
    return { snapshot: result.snapshot, message };
  }

  private async retryActivationForIssue(issue: InboxIssue): Promise<MutationResult> {
    if (!issue.skillId || !issue.agentId || !issue.scopeKey) {
      throw new AppError('VALIDATION', '该待处理项缺少激活上下文。');
    }
    const result = await this.setActivationInternal(
      { skillId: issue.skillId, agentId: issue.agentId, scopeKey: issue.scopeKey, enabled: true },
      { recordUndo: false },
    );
    if (result.outcome === 'active') {
      return { snapshot: result.snapshot, message: result.message };
    }
    throw new AppError(result.outcome === 'blocked' ? 'CONFLICT' : 'FS_ERROR', result.message);
  }

  private async forgetActivationForIssue(issue: InboxIssue): Promise<MutationResult> {
    if (!issue.skillId || !issue.agentId || !issue.scopeKey) {
      throw new AppError('VALIDATION', '该待处理项缺少激活上下文。');
    }
    const result = await this.setActivationInternal(
      { skillId: issue.skillId, agentId: issue.agentId, scopeKey: issue.scopeKey, enabled: false },
      { recordUndo: false },
    );
    const relation = result.snapshot.activations.find(
      (item) =>
        item.skillId === issue.skillId && item.agentId === issue.agentId && item.scopeKey === issue.scopeKey,
    );
    if (relation) throw new AppError('CONFLICT', result.message);
    return this.enqueue(async () => {
      const nowIso = isoNow(this.now);
      const current = this.state.issues.find((item) => item.id === issue.id);
      if (current && current.status === 'open') {
        current.status = 'resolved';
        current.resolvedAt = nowIso;
        current.updatedAt = nowIso;
        this.pendingStateDirty = true;
      }
      const snapshot = await this.reconcileInternal();
      return {
        snapshot,
        message: '已移除失效的激活记录；技能本体与未纳管内容不受影响。',
      };
    });
  }

  async resolveIssue(input: ResolveIssueRequest): Promise<MutationResult> {
    this.assertInitialized();
    if (!input || typeof input.issueId !== 'string' || typeof input.action !== 'string') {
      throw new AppError('VALIDATION', '待处理项操作参数不合法。');
    }
    const issue = this.state.issues.find((item) => item.id === input.issueId);
    if (!issue) throw new AppError('NOT_FOUND', '待处理项不存在或已被清理。');
    if (issue.status !== 'open') throw new AppError('CONFLICT', '该待处理项已经解决。');
    const action = issue.actions.find((item) => item.id === input.action);
    if (!action) throw new AppError('VALIDATION', '该操作不适用于这个待处理项，请刷新后重试。');

    switch (action.id) {
      case 'acknowledge':
        return this.enqueue(async () => {
          const nowIso = isoNow(this.now);
          const current = this.state.issues.find((item) => item.id === issue.id);
          if (!current || current.status !== 'open') {
            throw new AppError('CONFLICT', '该待处理项已经解决。');
          }
          if (current.kind === 'upstream-removed' && current.skillId) {
            const record = this.state.remoteSkills.find((item) => item.id === current.skillId);
            if (record) {
              record.upstreamRemovedAcknowledged = true;
              this.pendingStateDirty = true;
            }
          }
          current.status = 'resolved';
          current.resolvedAt = nowIso;
          current.updatedAt = nowIso;
          this.pendingStateDirty = true;
          const snapshot = await this.reconcileInternal();
          return { snapshot, message: '已确认，这条提醒不再显示。' };
        });
      case 'keep-local':
        return this.keepLocalForIssue(issue);
      case 'adopt-upstream':
        return this.runRefreshJob(() => this.adoptUpstreamForIssue(issue));
      case 'retry-refresh':
        return this.retryRefreshForIssue(issue);
      case 'retry-activation':
        return this.retryActivationForIssue(issue);
      case 'forget-activation':
        return this.forgetActivationForIssue(issue);
      default:
        throw new AppError('VALIDATION', '未知的待处理项操作。');
    }
  }
}
