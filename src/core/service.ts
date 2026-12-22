import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ActivationHealth,
  ActivationOutcome,
  ActivationRecoveryView,
  ActivationRequest,
  ActivationResult,
  ActivationScopeStateView,
  ActivationTargetView,
  ActivationView,
  AdoptEnableOptions,
  AdoptEnableResultView,
  AgentScopeReferenceView,
  AddCustomAgentRequest,
  AddCustomAgentResult,
  AddLocalDirRequest,
  AddWorkspaceRequest,
  AddWorkspaceResult,
  AppInfo,
  BatchActivationItem,
  BatchActivationRequest,
  BatchActivationResult,
  BatchRemoveItem,
  BatchRemoveSkillsRequest,
  BatchRemoveSkillsResult,
  BatchSummary,
  Bootstrap,
  AdoptSkillRequest,
  AdoptSkillResult,
  ConvertNativeSkillRequest,
  ConvertNativeSkillResult,
  ConvertedProjectionView,
  EffectiveCell,
  EffectiveIndex,
  EffectivePresence,
  EffectiveStatus,
  EffectiveVia,
  InstallSourceRequest,
  InstallSourceResult,
  InstallSourceSkillsRequest,
  Issue,
  IssueAction,
  IssueKind,
  IssueSeverity,
  LocalDirView,
  MutationResult,
  RefreshReport,
  RefreshResult,
  RefreshTrigger,
  RemoveCustomAgentRequest,
  RemoveCustomAgentResult,
  RemoveLocalDirRequest,
  RemoveSourceRequest,
  RemoveWorkspaceRequest,
  RemoveWorkspaceResult,
  ResolveIssueRequest,
  RestoreTrashEntryRequest,
  DeleteTrashEntryRequest,
  ScanDiagnostic,
  SettingsView,
  SkillCopyView,
  SkillStatus,
  SkillView,
  Snapshot,
  SourceCandidate,
  SourceCatalogSkill,
  SourcePreview,
  SourcePreviewRequest,
  SourceView,
  StoppedAgentView,
  TrashEntryView,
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
  classifyLinkTarget,
  createDirectoryLink,
  ensureDir,
  pathExists,
  publishNewSkillHome,
  publishSkillHome,
  relocateSkillHome,
  removeDirectoryLink,
  removeManagedHome,
  restoreAdoptedDirectory,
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
  defaultLocalDiscoveryDir,
  displayPath,
  expandHome,
  isFilesystemRoot,
  isSameOrInside,
  isSkillName,
  isStrictlyInside,
  localSkillId,
  normalizeProjectSubdir,
  pathKey,
  randomId,
  readableSegment,
  repoSlug,
  samePath,
  shortCommit,
  workspaceSkillId,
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
  saveConfig,
  type ActivationRecord,
  type ConfigState,
  type LocalSkillRecord,
  type ManagedWorkspaceSkillRecord,
  type RemoteSkillRecord,
  type RemoteSourceRecord,
  type SourceCatalogRecord,
  type TrashEntryRecord,
  type TrashExtraCopyRecord,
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

interface ClaimCopy {
  /** Current physical directory of this copy (real path when local). */
  homePath: string;
  homeRealPath: string;
  /** True when the directory lives in SkillShelf's managed library. */
  managed: boolean;
  /** Original directory a managed copy was moved out of. */
  originPath?: string;
  /** Record in `localSkills` / `managedWorkspaceSkills` holding this copy. */
  recordId?: string;
  definition: SkillDefinition;
  updatedAt: string;
}

interface Claim {
  id: string;
  name: string;
  description: string;
  origin: 'remote' | 'local';
  /** `'global'` or the owning workspace id. */
  ownerScope: string;
  /** Primary copy fields; mirrors `copies[0]` after normalization. */
  homePath: string;
  homeRealPath: string;
  definition: SkillDefinition;
  updatedAt: string;
  remote?: {
    record: RemoteSkillRecord;
    source?: RemoteSourceRecord;
  };
  /** Every physical directory of this skill; the primary copy comes first after normalization. */
  copies: ClaimCopy[];
  duplicates: Array<{ path: string; displayPath: string }>;
  status: SkillStatus;
  statusLabel: string;
  statusDetail?: string;
  /** Workspace skill whose Home is hosted in SkillShelf's managed library. */
  managedHome?: boolean;
  /** True when the Home lives in SkillShelf's library (or is a remote copy); false when discovered in place. */
  managed?: boolean;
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
  /** For a cross-scope move: the scopes the Agent was moved away from. */
  movedFromScopeKeys?: string[];
  createdAt: string;
}

interface NativeUndoEntry {
  skillId: string;
  stoppedAgentIds: string[];
  /** Primary adopted copy (kept for messages and older callers). */
  originalHomePath: string;
  managedHomePath: string;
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
    oldScopeKeys: string[];
    retainedAgentIds: string[];
    affectedReaderIds: string[];
  };
  createdAt: string;
}

interface RecoveryEntry {
  skillId: string;
  agentId: string;
  oldScopeKeys: string[];
  targetScopeKey: string;
}

interface AdoptedCopyInfo {
  originPath: string;
  originDisplayPath: string;
  managedHomePath: string;
  managedHomeDisplayPath: string;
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
  trashDir: string;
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
  private readonly nativeUndoEntries = new Map<string, NativeUndoEntry>();
  private readonly recoveryEntries = new Map<string, RecoveryEntry>();
  private pendingStateDirty = false;
  private readonly listeners = new Set<(snapshot: Snapshot) => void>();
  private startupWarning: string | undefined;

  constructor(options: ServiceOptions) {
    this.homeDir = path.resolve(options.homeDir);
    this.dataDir = path.resolve(options.dataDir);
    this.libraryDir = path.join(this.dataDir, 'library');
    this.cacheDir = path.join(this.dataDir, 'cache');
    this.gitCacheDir = path.join(this.cacheDir, 'repos');
    this.trashDir = path.join(this.dataDir, 'trash');
    this.defaultLocalDir = defaultLocalDiscoveryDir(this.homeDir);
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
      this.gitCacheDir = path.join(this.cacheDir, 'repos');
      this.trashDir = path.join(this.dataDir, 'trash');
      this.defaultLocalDir = defaultLocalDiscoveryDir(this.homeDir);
      await ensureDir(this.libraryDir);
      await ensureDir(this.cacheDir);
      await ensureDir(this.gitCacheDir);
      await ensureDir(this.trashDir);
      const loaded = await loadConfig(this.dataDir);
      this.state = loaded.state;
      this.startupWarning = loaded.warning;
      if (loaded.warning) console.warn(`[SkillShelf] ${loaded.warning}`);
      await this.migrateIgnoredLocalSkills();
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

  /** Managed library location reserved for a workspace-owned skill Home. */
  private managedWorkspaceHomePath(workspaceId: string, name: string): string {
    return path.join(this.libraryDir, 'workspaces', workspaceId, name);
  }

  /** Primary managed directory for a local (global-shelf) skill copy. */
  private managedLocalHomePath(name: string): string {
    return path.join(this.libraryDir, 'local', name);
  }

  /** Managed directory reserved for the primary copy of any local skill. */
  private primaryManagedPath(ownerScope: string, name: string): string {
    return ownerScope === SCOPE_GLOBAL
      ? this.managedLocalHomePath(name)
      : this.managedWorkspaceHomePath(ownerScope, name);
  }

  /**
   * Move already-relocated directories back in reverse order. Returns one readable
   * description per directory that could not be moved, so callers never claim a rollback
   * that did not happen.
   */
  private async rollbackRelocations(
    moves: Array<{ sourceDir: string; targetDir: string }>,
  ): Promise<string[]> {
    const failures: string[] = [];
    for (const move of [...moves].reverse()) {
      try {
        await relocateSkillHome(move);
      } catch (error) {
        failures.push(
          `${this.display(move.sourceDir)} 无法移到 ${this.display(move.targetDir)}（${errorMessage(error)}）`,
        );
      }
    }
    return failures;
  }

  /** Readable, collision-free managed directory for an extra copy of a skill. */
  private async pickManagedCopyPath(
    ownerScope: string,
    name: string,
    originPath: string,
    taken: string[],
  ): Promise<string> {
    const primary = this.primaryManagedPath(ownerScope, name);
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

  private makeClaimCopy(claim: Claim, overrides?: Partial<ClaimCopy>): ClaimCopy {
    const definition = overrides?.definition ?? claim.definition;
    return {
      homePath: overrides?.homePath ?? claim.homePath,
      homeRealPath: overrides?.homeRealPath ?? claim.homeRealPath,
      managed: overrides?.managed ?? Boolean(claim.managed),
      ...(overrides?.originPath ? { originPath: overrides.originPath } : {}),
      ...(overrides?.recordId ? { recordId: overrides.recordId } : {}),
      definition,
      updatedAt: overrides?.updatedAt ?? claim.updatedAt,
    };
  }

  private addClaimCopy(claim: Claim, copy: ClaimCopy): boolean {
    if (
      claim.copies.some(
        (item) =>
          samePath(item.homeRealPath, copy.homeRealPath) || Boolean(copy.recordId && item.recordId === copy.recordId),
      )
    ) {
      return false;
    }
    claim.copies.push(copy);
    return true;
  }

  private findClaimCopy(claim: Claim, target: string): ClaimCopy | undefined {
    return claim.copies.find((copy) => samePath(copy.homePath, target) || samePath(copy.homeRealPath, target));
  }

  /**
   * Keep the primary copy stable: a managed record whose id is the skill row id
   * stays primary; otherwise the first in-place directory does.
   */
  private normalizeClaimCopies(claim: Claim): void {
    if (claim.copies.length === 0) return;
    const primary =
      claim.copies.find((copy) => copy.recordId === claim.id) ??
      claim.copies.find((copy) => !copy.managed) ??
      claim.copies[0]!;
    claim.copies = [primary, ...claim.copies.filter((copy) => copy !== primary)];
    claim.homePath = primary.homePath;
    claim.homeRealPath = primary.homeRealPath;
    claim.description = primary.definition.description;
    claim.definition = primary.definition;
    claim.updatedAt = primary.updatedAt;
    claim.managed = Boolean(claim.remote) || primary.managed;
    if (claim.ownerScope !== SCOPE_GLOBAL && !claim.remote) {
      if (primary.managed) claim.managedHome = true;
      else delete claim.managedHome;
    }
  }

  private copyView(copy: ClaimCopy): SkillCopyView {
    return {
      path: copy.homePath,
      displayPath: this.display(copy.homePath),
      managed: copy.managed,
      ...(copy.originPath
        ? { originPath: copy.originPath, originDisplayPath: this.display(copy.originPath) }
        : {}),
    };
  }

  /**
   * Workspace skill row ids stay stable when the first copy moves into the
   * library and another physical copy remains in the project.
   */
  private managedWorkspaceRowIds(): Map<string, string> {
    const map = new Map<string, string>();
    for (const record of this.state.managedWorkspaceSkills) {
      const key = `${record.ownerScope}\u0000${record.name}`;
      const rowId = record.skillId ?? record.id;
      if (!map.has(key)) map.set(key, rowId);
    }
    return map;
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

  private inferLegacyIgnoredOwner(
    real: string,
  ): { ownerScope: string; skillId: string; managedKind?: 'local' | 'workspace' } | null {
    const localRoot = path.join(this.libraryDir, 'local');
    if (isStrictlyInside(localRoot, real)) {
      if (!samePath(path.dirname(real), localRoot)) return null;
      return { ownerScope: SCOPE_GLOBAL, skillId: localSkillId(real), managedKind: 'local' };
    }
    const workspaceRoot = path.join(this.libraryDir, 'workspaces');
    if (isStrictlyInside(workspaceRoot, real)) {
      const rel = path.relative(workspaceRoot, real).split(path.sep);
      if (rel.length !== 2 || !rel[0]) return null;
      return { ownerScope: rel[0], skillId: workspaceSkillId(rel[0], real), managedKind: 'workspace' };
    }
    if (isSameOrInside(this.dataDir, real)) return null;
    const workspace = this.state.workspaces.find((item) => isSameOrInside(item.path, real));
    if (workspace) return { ownerScope: workspace.id, skillId: workspaceSkillId(workspace.id, real) };
    return { ownerScope: SCOPE_GLOBAL, skillId: localSkillId(real) };
  }

  /**
   * Move directories that an older configuration skipped through
   * `ignoredLocalSkills` into the recycle bin so they become visible and
   * recoverable there.
   */
  private async migrateIgnoredLocalSkills(): Promise<void> {
    const pending = this.state.ignoredLocalSkills;
    if (pending.length === 0) return;
    const remaining: string[] = [];
    for (const raw of pending) {
      const rawPath = path.resolve(raw);
      const rawStat = await fs.lstat(rawPath).catch(() => null);
      if (!rawStat) continue;
      if (!rawStat.isDirectory() || rawStat.isSymbolicLink()) {
        remaining.push(raw);
        continue;
      }
      const real = await fs.realpath(rawPath).catch(() => null);
      if (!real) {
        remaining.push(raw);
        continue;
      }
      const owner = this.inferLegacyIgnoredOwner(real);
      if (!owner) {
        remaining.push(raw);
        continue;
      }
      const inspection = await this.inspectPlainDirectory(real);
      if (inspection.kind !== 'skill' || !inspection.definition) {
        remaining.push(raw);
        continue;
      }
      const definition = inspection.definition;
      const entryId = randomId('trash', 8);
      const trashPath = path.join(
        this.trashDir,
        `${entryId}--${readableSegment(definition.name, 'skill')}`,
      );
      try {
        await ensureDir(this.trashDir);
        await relocateSkillHome({ sourceDir: real, targetDir: trashPath });
      } catch {
        remaining.push(raw);
        continue;
      }
      this.state.trash.push({
        id: entryId,
        skillId: owner.skillId,
        name: definition.name,
        description: definition.description,
        ownerScope: owner.ownerScope,
        invocation: {
          modelInvocable: definition.invocation.modelInvocable,
          userInvocable: definition.invocation.userInvocable,
          note: definition.invocation.note,
        },
        originalHomePath: real,
        trashPath,
        removedAt: isoNow(this.now),
        ...(owner.managedKind ? { managedKind: owner.managedKind } : {}),
      });
      this.pendingStateDirty = true;
    }
    if (remaining.length !== pending.length) {
      this.state.ignoredLocalSkills = remaining;
      this.pendingStateDirty = true;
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
    const dirReal = await fs.realpath(dir).catch(() => path.resolve(dir));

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
      if (this.isIgnoredLocalPath(real)) return;
      // Skills physically inside the scanned shared root (e.g. ~/.agents/skills)
      // belong here; links that resolve into a different Agent root do not.
      if (rootPaths.some((root) => isSameOrInside(root, real) && !isSameOrInside(dirReal, root))) return;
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
      let updatedAt = nowIso;
      try {
        const skillStat = await fs.stat(path.join(real, 'SKILL.md'));
        updatedAt = skillStat.mtime.toISOString();
      } catch {
        // keep scan timestamp
      }
      if (existing) {
        if (existing.origin === 'local' && existing.ownerScope === SCOPE_GLOBAL) {
          // Another real directory with the same local skill name: a further
          // copy of the same skill row.
          this.addClaimCopy(
            existing,
            this.makeClaimCopy(existing, { homePath: real, homeRealPath: real, managed: false, definition, updatedAt }),
          );
          return;
        }
        if (existing.copies.some((copy) => samePath(copy.homeRealPath, real))) return;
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
      const id = localSkillId(real);
      const claim: Claim = {
        id,
        name: definition.name,
        description: definition.description,
        origin: 'local',
        ownerScope: SCOPE_GLOBAL,
        homePath: real,
        homeRealPath: real,
        definition,
        updatedAt,
        copies: [],
        duplicates: [],
        status: 'ready',
        statusLabel: statusLabel('ready'),
      };
      claim.copies.push(this.makeClaimCopy(claim, { managed: false }));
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

  private ensureLocalSkillRecord(claim: Claim, nowIso: string, adoptedOrigin?: 'global'): void {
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
      ...(adoptedOrigin ? { adoptedOrigin } : {}),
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
      const copies = claim.copies;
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
              const matchedCopy = copies.find((copy) => samePath(real, copy.homeRealPath));
              if (matchedCopy) {
                presences.push({
                  ...base,
                  kind: 'projection',
                  matchesHome: true,
                  matchedCopyPath: matchedCopy.homePath,
                });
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
              const matchedCopy = copies.find(
                (copy) => samePath(entry.path, copy.homeRealPath) || samePath(entry.path, copy.homePath),
              );
              if (matchedCopy) {
                presences.push({
                  ...base,
                  kind: 'native',
                  matchesHome: true,
                  matchedCopyPath: matchedCopy.homePath,
                });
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
            note = `${agent.name} 会先读取自己目录里的同名技能 ${claim.name}（${winner.displayPath}）。SkillShelf 里的 ${claim.name}（${this.display(claim.homePath)}）在 ${agent.name} 里不会生效。要让 SkillShelf 里的 ${claim.name} 生效，请先把 ${winner.displayPath} 改名或移走。`;
          } else {
            const relevant = relationViews.filter((view) =>
              scopeKey === SCOPE_GLOBAL
                ? view.scopeKey === SCOPE_GLOBAL
                : view.scopeKey === scopeKey || view.scopeKey === SCOPE_GLOBAL,
            );
            const unhealthy = relevant.some((view) => view.status !== 'active');
            if (unhealthy) {
              status = 'inconsistent';
              note = '已记录的启用链接被占用或被替换；可以点“重试投影”重新建立。';
            } else if (blockers.length > 0) {
              status = 'blocked';
              note = `无法启用：${blockers[0]!.displayPath} 已被占用（${blockers[0]!.detail ?? '同名项占位'}）。要让 SkillShelf 里的 ${claim.name}（${this.display(claim.homePath)}）生效，请先把 ${blockers[0]!.displayPath} 改名或移走。`;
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
      const next: Issue = {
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


  /**
   * Undo the old automatic adoption of workspace-root skills. A library copy
   * referenced by exactly one workspace link is moved back to its project path
   * automatically. Ambiguous cases stay in the global shelf and surface a
   * resolveable notice instead of guessing.
   */
  private findWorkspaceRestoreTarget(
    localRecord: LocalSkillRecord,
  ):
    | { relation: ActivationRecord; target: ActivationRecord['targets'][number]; workspace: WorkspaceRecord }
    | undefined {
    const relations = this.state.activations.filter((item) => item.skillId === localRecord.id);
    if (relations.length === 0) return undefined;
    if (relations.some((item) => item.scopeKey === SCOPE_GLOBAL)) return undefined;
    const scopeKeys = [...new Set(relations.map((item) => item.scopeKey))];
    if (scopeKeys.length !== 1) return undefined;
    const workspace = this.state.workspaces.find((item) => item.id === scopeKeys[0]);
    if (!workspace) return undefined;
    const targets = relations.flatMap((relation) =>
      relation.targets.map((target) => ({ relation, target })),
    );
    if (targets.length !== 1) return undefined;
    const entry = targets[0]!;
    if (entry.target.rootScope !== 'workspace') return undefined;
    if (!isSameOrInside(workspace.path, entry.target.path)) return undefined;
    if (isSameOrInside(this.dataDir, entry.target.path)) return undefined;
    return { relation: entry.relation, target: entry.target, workspace };
  }

  private async recoverWorkspaceAdoptedSkills(
    dirtyRef: { value: boolean },
    diagnostics: ScanDiagnostic[],
    nowIso: string,
  ): Promise<void> {
    const localRoot = path.join(this.libraryDir, 'local');
    for (const record of [...this.state.localSkills]) {
      if (record.adoptedOrigin) continue;
      const issueKey = `workspace-adoption:${record.id}`;
      const real = await fs.realpath(record.homePath).catch(() => null);
      if (!real || !isSameOrInside(localRoot, real)) {
        this.resolveIssueByKey(issueKey, nowIso);
        continue;
      }
      if (record.keptInGlobal) {
        this.resolveIssueByKey(issueKey, nowIso);
        continue;
      }
      const relations = this.state.activations.filter((item) => item.skillId === record.id);
      const workspaceRelations = relations.filter((item) => item.scopeKey !== SCOPE_GLOBAL);
      if (workspaceRelations.length === 0) {
        this.resolveIssueByKey(issueKey, nowIso);
        continue;
      }
      const candidate = this.findWorkspaceRestoreTarget(record);
      let restoreFailed = false;
      if (candidate) {
        const linkStat = await fs.lstat(candidate.target.path).catch(() => null);
        const linkReal = await fs.realpath(candidate.target.path).catch(() => null);
        if (linkStat?.isSymbolicLink() && linkReal && samePath(linkReal, real)) {
          try {
            await restoreAdoptedDirectory({
              libraryDir: this.libraryDir,
              homePath: real,
              originalPath: candidate.target.path,
              platform: this.platform,
            });
          } catch (error) {
            restoreFailed = true;
            this.addDiagnostic(diagnostics, {
              path: candidate.target.path,
              displayPath: this.display(candidate.target.path),
              code: 'adoption-failed',
              message: `此前从工作区收进书库的技能「${record.name}」无法自动归还到项目：${errorMessage(error)}`,
            });
          }
          if (!restoreFailed) {
            for (const relation of relations) {
              this.resolveIssueByKey(activationIssueKey(record.id, relation.agentId, relation.scopeKey), nowIso);
            }
            this.state.activations = this.state.activations.filter((item) => item.skillId !== record.id);
            this.state.localSkills = this.state.localSkills.filter((item) => item.id !== record.id);
            this.resolveIssueByKey(issueKey, nowIso);
            dirtyRef.value = true;
            this.pendingStateDirty = true;
            continue;
          }
        }
      }

      const workspaceIds = [...new Set(workspaceRelations.map((item) => item.scopeKey))];
      const singleWorkspace =
        workspaceIds.length === 1 ? this.state.workspaces.find((item) => item.id === workspaceIds[0]) : undefined;
      const actions: IssueAction[] = [];
      if (candidate && !restoreFailed) {
        actions.push({
          id: 'restore-to-workspace',
          label: `还回「${candidate.workspace.name}」`,
          tone: 'primary',
        });
      }
      actions.push({ id: 'keep-in-global', label: '留在全局书库', tone: 'quiet' });
      const body =
        candidate && !restoreFailed
          ? `它此前被自动收进了受管书库，原项目位置仍是指向书库的链接。可以把它还回「${candidate.workspace.name}」的项目目录，或明确保留在全局书库。`
          : '它此前被自动收进了受管书库，目前同时被全局启用、被多个工作区使用，或原位置链接已经变化，无法确定唯一的归还位置。它会继续留在全局书库；如需归还项目，可先停用相关激活。';
      this.upsertIssue(
        {
          key: issueKey,
          kind: 'workspace-adoption',
          severity: 'info',
          title: `「${record.name}」此前从工作区收进了全局书库`,
          body,
          skillId: record.id,
          skillName: record.name,
          ...(singleWorkspace ? { scopeKey: singleWorkspace.id } : {}),
          actions,
        },
        nowIso,
      );
    }
  }

  private async reconcileInternal(): Promise<Snapshot> {
    const nowIso = isoNow(this.now);
    const dirty = { value: this.pendingStateDirty };
    this.pendingStateDirty = false;
    const diagnostics: ScanDiagnostic[] = [];
    for (const entry of [...this.state.trash]) {
      const candidates = [
        {
          primary: true as const,
          trashPath: entry.trashPath,
          originalHomePath: entry.originalHomePath,
          description: entry.description,
          invocation: entry.invocation,
          ...(entry.managedKind ? { managedKind: entry.managedKind } : {}),
          ...(entry.recordId ? { recordId: entry.recordId } : {}),
          ...(entry.originPath ? { originPath: entry.originPath } : {}),
          ...(entry.adoptedOrigin ? { adoptedOrigin: entry.adoptedOrigin } : {}),
          ...(entry.keptInGlobal ? { keptInGlobal: true } : {}),
        },
        ...(entry.extraCopies ?? []).map((copy) => ({
          primary: false as const,
          trashPath: copy.trashPath,
          originalHomePath: copy.originalHomePath,
          description: copy.description,
          invocation: copy.invocation,
          ...(copy.managedKind ? { managedKind: copy.managedKind } : {}),
          ...(copy.recordId ? { recordId: copy.recordId } : {}),
          ...(copy.originPath ? { originPath: copy.originPath } : {}),
          ...(copy.adoptedOrigin ? { adoptedOrigin: copy.adoptedOrigin } : {}),
          ...(copy.keptInGlobal ? { keptInGlobal: true } : {}),
        })),
      ];
      const alive: typeof candidates = [];
      for (const candidate of candidates) {
        const stat = await fs.stat(candidate.trashPath).catch(() => null);
        if (stat?.isDirectory()) alive.push(candidate);
      }
      if (alive.length === 0) {
        this.state.trash = this.state.trash.filter((item) => item.id !== entry.id);
        dirty.value = true;
        continue;
      }
      if (alive.length !== candidates.length) {
        const [first, ...rest] = alive;
        entry.trashPath = first!.trashPath;
        entry.originalHomePath = first!.originalHomePath;
        entry.description = first!.description;
        entry.invocation = first!.invocation;
        if (first!.managedKind) entry.managedKind = first!.managedKind;
        else delete entry.managedKind;
        if (first!.recordId) entry.recordId = first!.recordId;
        else delete entry.recordId;
        if (first!.originPath) entry.originPath = first!.originPath;
        else delete entry.originPath;
        if (first!.adoptedOrigin) entry.adoptedOrigin = first!.adoptedOrigin;
        else delete entry.adoptedOrigin;
        if (first!.keptInGlobal) entry.keptInGlobal = true;
        else delete entry.keptInGlobal;
        if (rest.length > 0) {
          entry.extraCopies = rest.map((copy) => ({
            trashPath: copy.trashPath,
            originalHomePath: copy.originalHomePath,
            description: copy.description,
            invocation: copy.invocation,
            ...(copy.managedKind ? { managedKind: copy.managedKind } : {}),
            ...(copy.recordId ? { recordId: copy.recordId } : {}),
            ...(copy.originPath ? { originPath: copy.originPath } : {}),
            ...(copy.adoptedOrigin ? { adoptedOrigin: copy.adoptedOrigin } : {}),
            ...(copy.keptInGlobal ? { keptInGlobal: true as const } : {}),
          }));
        } else {
          delete entry.extraCopies;
        }
        dirty.value = true;
      }
    }
    await this.recoverWorkspaceAdoptedSkills(dirty, diagnostics, nowIso);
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
    const workspaceClaims = new Map<string, Map<string, Claim>>();
    const rootCache = new Map<string, Map<string, RootEntryInfo>>();
    const occurrences = getAllRootOccurrences(adapters, workspaces);
    const rootPaths = [...new Set(occurrences.map((occurrence) => occurrence.root.rootPath))];

    const workspaceClaimsFor = (workspaceId: string): Map<string, Claim> => {
      let map = workspaceClaims.get(workspaceId);
      if (!map) {
        map = new Map();
        workspaceClaims.set(workspaceId, map);
      }
      return map;
    };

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
        ownerScope: SCOPE_GLOBAL,
        homePath: record.homePath,
        homeRealPath,
        definition: {
          name: record.name,
          description: record.description,
          invocation: { readOnly: true, ...record.invocation },
        },
        updatedAt: record.updatedAt,
        remote: { record, source },
        copies: [],
        duplicates: [],
        status: record.status,
        statusLabel: statusLabel(record.status),
        statusDetail: record.statusDetail,
        managed: true,
      };
      claim.copies.push(this.makeClaimCopy(claim, { managed: true }));
      claims.set(claim.name, claim);
      claimsById.set(claim.id, claim);
    }

    // 1b. Seeded local records are global-shelf skills whose Home lives in the
    // managed library or in a discovery directory. They remain in the global
    // shelf even after their last projection is disabled or their link removed.
    for (const localRecord of [...this.state.localSkills]) {
      const real = await fs.realpath(localRecord.homePath).catch(() => null);
      if (!real) {
        this.resolveIssueByKey(`workspace-adoption:${localRecord.id}`, nowIso);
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
      if (this.isIgnoredLocalPath(real)) {
        this.resolveIssueByKey(`workspace-adoption:${localRecord.id}`, nowIso);
        this.state.localSkills = this.state.localSkills.filter((item) => item.id !== localRecord.id);
        dirty.value = true;
        continue;
      }
      const inspection = await this.inspectPlainDirectory(real);
      if (inspection.kind !== 'skill' || !inspection.definition) {
        this.resolveIssueByKey(`workspace-adoption:${localRecord.id}`, nowIso);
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
      const rowId = localRecord.skillId ?? localRecord.id;
      const existing = claims.get(definition.name);
      if (existing) {
        if (existing.origin === 'remote') {
          if (!existing.duplicates.some((duplicate) => samePath(duplicate.path, real))) {
            existing.duplicates.push({ path: real, displayPath: this.display(real) });
          }
          this.addDiagnostic(diagnostics, {
            path: real,
            displayPath: this.display(real),
            code: 'duplicate-local',
            message: `与受管技能「${definition.name}」同名，此本地本体未被纳管。`,
          });
          continue;
        }
        if (existing.copies.some((copy) => samePath(copy.homeRealPath, real))) continue;
        const rowKey = localRecord.skillId ?? localRecord.id;
        if (existing.id === rowKey || claimsById.get(rowKey) === existing) {
          this.addClaimCopy(
            existing,
            this.makeClaimCopy(existing, {
              homePath: real,
              homeRealPath: real,
              managed: true,
              definition,
              updatedAt: localRecord.updatedAt,
              recordId: localRecord.id,
              originPath: localRecord.originPath,
            }),
          );
          continue;
        }
        if (!existing.duplicates.some((duplicate) => samePath(duplicate.path, real))) {
          existing.duplicates.push({ path: real, displayPath: this.display(real) });
        }
        this.addDiagnostic(diagnostics, {
          path: real,
          displayPath: this.display(real),
          code: 'duplicate-local',
          message: `与受管技能「${definition.name}」同名，此本地本体未被纳管。`,
        });
        continue;
      }
      const claim: Claim = {
        id: rowId,
        name: definition.name,
        description: definition.description,
        origin: 'local',
        ownerScope: SCOPE_GLOBAL,
        homePath: real,
        homeRealPath: real,
        definition,
        updatedAt: localRecord.updatedAt,
        copies: [],
        duplicates: [],
        status: 'ready',
        statusLabel: statusLabel('ready'),
        managed: true,
      };
      claim.copies.push(
        this.makeClaimCopy(claim, {
          managed: true,
          definition,
          updatedAt: localRecord.updatedAt,
          recordId: localRecord.id,
          originPath: localRecord.originPath,
        }),
      );
      claims.set(claim.name, claim);
      claimsById.set(claim.id, claim);
      this.ensureLocalSkillRecord(claim, nowIso);
    }

    // 2. Auto-discover local skills in ~/.agents/skills and configured local folders.
    for (const spec of this.getLocalDirSpecs()) {
      const stat = await fs.stat(spec.path).catch(() => null);
      if (!stat?.isDirectory()) continue;
      const overlappingRoot = rootPaths.find((root) => isSameOrInside(root, spec.path));
      // The default ~/.agents/skills directory is itself a shared Agent root;
      // scan it in place instead of flagging overlap. Nested directories inside
      // another Agent root stay skipped.
      if (overlappingRoot && !samePath(overlappingRoot, spec.path)) {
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

    // 3. Real local skill directories found directly inside GLOBAL Agent
    // roots are indexed in place, read-only. Nothing is moved, copied, linked
    // or recorded; they are only taken under management when the user asks
    // to stop or re-scope them.
    for (const occurrence of occurrences) {
      if (occurrence.scopeKey !== SCOPE_GLOBAL) continue;
      const entries = await this.loadRootEntries(occurrence.root.rootPath, rootCache);
      const sortedEntries = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of sortedEntries) {
        if (entry.isSymbolicLink || !entry.isDirectory) continue;
        const real = await fs.realpath(entry.path).catch(() => path.resolve(entry.path));
        if (this.isIgnoredLocalPath(real)) continue;
        const existing = claims.get(entry.name);
        if (existing && existing.origin === 'remote') continue;
        if (existing && existing.copies.some((copy) => samePath(copy.homeRealPath, real))) continue;
        const inspection = await this.inspectPlainDirectory(real);
        if (inspection.kind === 'not-directory') continue;
        if (inspection.kind === 'invalid' || !inspection.definition) {
          this.addDiagnostic(diagnostics, {
            path: entry.path,
            displayPath: this.display(entry.path),
            code: 'invalid-skill',
            message: inspection.reason ?? 'SKILL.md 不合法，未纳入书架。',
          });
          continue;
        }
        const definition = inspection.definition;
        if (definition.name !== entry.name) {
          this.addDiagnostic(diagnostics, {
            path: entry.path,
            displayPath: this.display(entry.path),
            code: 'invalid-skill',
            message: `目录名“${entry.name}”与 SKILL.md 中的 name“${definition.name}”不一致，未纳入书架。`,
          });
          continue;
        }
        if (claims.has(definition.name) && !existing) continue;
        let updatedAt = nowIso;
        try {
          const skillStat = await fs.stat(path.join(real, 'SKILL.md'));
          updatedAt = skillStat.mtime.toISOString();
        } catch {
          // keep scan timestamp
        }
        if (existing) {
          if (existing.ownerScope === SCOPE_GLOBAL && existing.origin === 'local') {
            this.addClaimCopy(
              existing,
              this.makeClaimCopy(existing, {
                homePath: real,
                homeRealPath: real,
                managed: false,
                definition,
                updatedAt,
              }),
            );
          }
          continue;
        }
        const id = localSkillId(real);
        const claim: Claim = {
          id,
          name: definition.name,
          description: definition.description,
          origin: 'local',
          ownerScope: SCOPE_GLOBAL,
          homePath: real,
          homeRealPath: real,
          definition,
          updatedAt,
          copies: [],
          duplicates: [],
          status: 'ready',
          statusLabel: statusLabel('ready'),
        };
        claim.copies.push(this.makeClaimCopy(claim, { managed: false }));
        claims.set(claim.name, claim);
        claimsById.set(claim.id, claim);
      }
    }

    // 3b. Workspace roots are indexed read-only: a real skill directory stays
    // where it is and becomes a skill owned by that workspace. Nothing is moved,
    // copied into the library, or linked on registration.
    const managedWorkspaceRowIds = this.managedWorkspaceRowIds();
    for (const occurrence of occurrences) {
      if (occurrence.scopeKey === SCOPE_GLOBAL) continue;
      const workspaceId = occurrence.scopeKey;
      const ownerClaims = workspaceClaimsFor(workspaceId);
      const entries = await this.loadRootEntries(occurrence.root.rootPath, rootCache);
      const sortedEntries = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of sortedEntries) {
        if (entry.isSymbolicLink || !entry.isDirectory) continue;
        const real = await fs.realpath(entry.path).catch(() => path.resolve(entry.path));
        if (this.isIgnoredLocalPath(real)) continue;
        // Another Agent root in the same project may legitimately carry its
        // own copy of the same skill name; every valid directory is a real copy
        // of the same skill row.
        if (ownerClaims.has(entry.name)) {
          const owner = ownerClaims.get(entry.name)!;
          if (owner.copies.some((copy) => samePath(copy.homeRealPath, real))) continue;
          const inspection = await this.inspectPlainDirectory(real);
          if (inspection.kind === 'skill' && inspection.definition?.name === entry.name) {
            let updatedAt = nowIso;
            try {
              const stat = await fs.stat(path.join(real, 'SKILL.md'));
              updatedAt = stat.mtime.toISOString();
            } catch {
              // keep scan timestamp
            }
            this.addClaimCopy(
              owner,
              this.makeClaimCopy(owner, {
                homePath: real,
                homeRealPath: real,
                managed: false,
                definition: inspection.definition,
                updatedAt,
              }),
            );
          }
          continue;
        }
        const inspection = await this.inspectPlainDirectory(real);
        if (inspection.kind === 'not-directory') continue;
        if (inspection.kind === 'invalid' || !inspection.definition) {
          this.addDiagnostic(diagnostics, {
            path: real,
            displayPath: this.display(real),
            code: 'invalid-skill',
            message: inspection.reason ?? 'SKILL.md 不合法，未纳入工作区书架。',
          });
          continue;
        }
        const definition = inspection.definition;
        if (definition.name !== entry.name) {
          this.addDiagnostic(diagnostics, {
            path: real,
            displayPath: this.display(real),
            code: 'invalid-skill',
            message: `目录名“${entry.name}”与 SKILL.md 中的 name“${definition.name}”不一致，未纳入工作区书架。`,
          });
          continue;
        }
        let updatedAt = nowIso;
        try {
          const stat = await fs.stat(path.join(real, 'SKILL.md'));
          updatedAt = stat.mtime.toISOString();
        } catch {
          // keep scan timestamp
        }
        const rowId = managedWorkspaceRowIds.get(`${workspaceId}\u0000${definition.name}`);
        const id = rowId ?? workspaceSkillId(workspaceId, real);
        const claim: Claim = {
          id,
          name: definition.name,
          description: definition.description,
          origin: 'local',
          ownerScope: workspaceId,
          homePath: real,
          homeRealPath: real,
          definition,
          updatedAt,
          copies: [],
          duplicates: [],
          status: 'ready',
          statusLabel: statusLabel('ready'),
        };
        claim.copies.push(this.makeClaimCopy(claim, { managed: false }));
        ownerClaims.set(claim.name, claim);
        claimsById.set(claim.id, claim);
      }
    }

    // 3c. Managed workspace Homes live in SkillShelf's library after an explicit
    // native adoption. They are loaded from config records instead of project
    // roots and stay owned by their workspace.
    for (const record of [...this.state.managedWorkspaceSkills]) {
      const workspace = this.state.workspaces.find((item) => item.id === record.ownerScope);
      const dropRecord = (message?: string): void => {
        this.state.managedWorkspaceSkills = this.state.managedWorkspaceSkills.filter(
          (item) => item.id !== record.id,
        );
        if (message) {
          this.addDiagnostic(diagnostics, {
            path: record.homePath,
            displayPath: this.display(record.homePath),
            code: 'invalid-skill',
            message,
          });
        }
        dirty.value = true;
      };
      if (!workspace) {
        dropRecord();
        continue;
      }
      const real = await fs.realpath(record.homePath).catch(() => null);
      if (!real) {
        dropRecord(`受管工作区技能「${record.name}」的本体目录已不存在，已从库存移除。`);
        continue;
      }
      if (this.isIgnoredLocalPath(real)) {
        dropRecord();
        continue;
      }
      const inspection = await this.inspectPlainDirectory(real);
      if (inspection.kind !== 'skill' || !inspection.definition || inspection.definition.name !== record.name) {
        dropRecord(
          `受管工作区技能「${record.name}」已不是合法技能，已从库存移除：${
            inspection.reason ?? 'SKILL.md 不合法或名称不一致'
          }`,
        );
        continue;
      }
      const definition = inspection.definition;
      const invocation = {
        modelInvocable: definition.invocation.modelInvocable,
        userInvocable: definition.invocation.userInvocable,
        note: definition.invocation.note,
      };
      if (
        record.homePath !== real ||
        record.description !== definition.description ||
        !jsonEqual(record.invocation, invocation)
      ) {
        record.homePath = real;
        record.description = definition.description;
        record.invocation = invocation;
        record.updatedAt = nowIso;
        dirty.value = true;
      }
      const ownerClaims = workspaceClaimsFor(workspace.id);
      const existing = ownerClaims.get(record.name);
      let updatedAt = record.updatedAt;
      try {
        const skillStat = await fs.stat(path.join(real, 'SKILL.md'));
        updatedAt = skillStat.mtime.toISOString();
      } catch {
        // keep record timestamp
      }
      if (existing) {
        if (record.id !== existing.id && record.skillId !== existing.id) {
          record.skillId = existing.id;
          dirty.value = true;
        }
        this.addClaimCopy(
          existing,
          this.makeClaimCopy(existing, {
            homePath: real,
            homeRealPath: real,
            managed: true,
            originPath: record.originPath,
            recordId: record.id,
            definition,
            updatedAt,
          }),
        );
        continue;
      }
      const rowId = record.skillId ?? record.id;
      const claim: Claim = {
        id: rowId,
        name: definition.name,
        description: definition.description,
        origin: 'local',
        ownerScope: workspace.id,
        homePath: real,
        homeRealPath: real,
        definition,
        updatedAt,
        copies: [],
        duplicates: [],
        status: 'ready',
        statusLabel: statusLabel('ready'),
        managedHome: true,
        managed: true,
      };
      claim.copies.push(
        this.makeClaimCopy(claim, {
          homePath: real,
          homeRealPath: real,
          managed: true,
          originPath: record.originPath,
          recordId: record.id,
          definition,
          updatedAt,
        }),
      );
      ownerClaims.set(claim.name, claim);
      claimsById.set(claim.id, claim);
    }

    for (const claim of claimsById.values()) {
      this.normalizeClaimCopies(claim);
    }

    // 4. Respect pre-existing links in Agent roots: adopt them as projections
    // of the matching global or workspace skill (or, when they point at an
    // unknown valid skill, as a skill Home at the link target).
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
        if (this.isIgnoredLocalPath(real)) continue;
        const inWorkspace = occurrence.scopeKey !== SCOPE_GLOBAL;
        const ownerClaims = inWorkspace ? workspaceClaimsFor(occurrence.scopeKey) : undefined;

        // Any existing link pointing at a known Home is a projection of that
        // skill in the scope where the link sits, regardless of which shelf
        // owns the skill (a global-shelf skill can be enabled in a workspace
        // and a workspace skill can be enabled globally).
        const homeOwner = [...claimsById.values()].find((item) =>
          item.copies.some((copy) => samePath(copy.homeRealPath, real)),
        );
        if (homeOwner) {
          if (
            this.addActivationTarget({
              skillId: homeOwner.id,
              skillName: homeOwner.name,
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
          continue;
        }

        const globalExisting = claims.get(definition.name);
        const ownerExisting = ownerClaims?.get(definition.name);
        if (ownerExisting) {
          if (this.findClaimCopy(ownerExisting, real)) {
            if (
              this.addActivationTarget({
                skillId: ownerExisting.id,
                skillName: ownerExisting.name,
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
          } else {
            if (!ownerExisting.duplicates.some((duplicate) => samePath(duplicate.path, real))) {
              ownerExisting.duplicates.push({ path: real, displayPath: this.display(real) });
            }
            this.addDiagnostic(diagnostics, {
              path: real,
              displayPath: this.display(real),
              code: 'duplicate-local',
              message: `与工作区技能「${definition.name}」同名，此链接未被纳管。`,
            });
          }
          continue;
        }
        if (globalExisting && !inWorkspace) continue;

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
        if (inWorkspace && ownerClaims) {
          const rowId = managedWorkspaceRowIds.get(`${occurrence.scopeKey}\u0000${definition.name}`);
          const id = rowId ?? workspaceSkillId(occurrence.scopeKey, real);
          const claim: Claim = {
            id,
            name: definition.name,
            description: definition.description,
            origin: 'local',
            ownerScope: occurrence.scopeKey,
            homePath: real,
            homeRealPath: real,
            definition,
            updatedAt: nowIso,
            copies: [],
            duplicates: [],
            status: 'ready',
            statusLabel: statusLabel('ready'),
          };
          claim.copies.push(this.makeClaimCopy(claim, { managed: false }));
          ownerClaims.set(claim.name, claim);
          claimsById.set(claim.id, claim);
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
          continue;
        }
        const id = localSkillId(real);
        const claim: Claim = {
          id,
          name: definition.name,
          description: definition.description,
          origin: 'local',
          ownerScope: SCOPE_GLOBAL,
          homePath: real,
          homeRealPath: real,
          definition,
          updatedAt: nowIso,
          copies: [],
          duplicates: [],
          status: 'ready',
          statusLabel: statusLabel('ready'),
          managed: true,
        };
        claim.copies.push(this.makeClaimCopy(claim, { managed: true }));
        claims.set(claim.name, claim);
        claimsById.set(claim.id, claim);
        this.ensureLocalSkillRecord(claim, nowIso, 'global');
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
    // issue state mirrors reality.
    for (const claim of claimsById.values()) {
      if (!claim.remote) continue;
      await this.refreshRemoteClaimStatus(claim, dirty);
      if (this.syncRemoteIssue(claim, nowIso)) dirty.value = true;
    }

    // 6. Verify every recorded projection against the filesystem and reconcile
    // the record with reality. Missing projections are forgotten automatically;
    // only occupied targets need a decision from the user.
    const activationViews: ActivationView[] = [];
    const activationHealth = new Map<string, ActivationView>();
    for (const record of [...this.state.activations]) {
      const claim = claimsById.get(record.skillId);
      const issueKey = activationIssueKey(record.skillId, record.agentId, record.scopeKey);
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
        if (this.resolveIssueByKey(issueKey, nowIso)) dirty.value = true;
        dirty.value = true;
        continue;
      }
      const targets: ActivationTargetView[] = [];
      const keptTargets: typeof record.targets = [];
      let active = 0;
      for (const target of record.targets) {
        const status = await classifyLinkTarget(
          target.path,
          claim.copies.map((copy) => copy.homePath),
        );
        if (status.status === 'missing') {
          // The projection is gone. Drop it from the record; remove our own
          // dangling link if one is left behind, never other files.
          if (target.createdBy === 'app') {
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
          continue;
        }
        keptTargets.push(target);
        if (status.status === 'active') active += 1;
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
      if (keptTargets.length !== record.targets.length) {
        record.targets = keptTargets;
        dirty.value = true;
      }
      if (keptTargets.length === 0) {
        // Every recorded projection is gone; forget the stale relation so the
        // shelf reflects the real state without asking for confirmation.
        const index = this.state.activations.findIndex((item) => item.id === record.id);
        if (index >= 0) {
          this.state.activations.splice(index, 1);
          dirty.value = true;
        }
        if (this.resolveIssueByKey(issueKey, nowIso)) dirty.value = true;
        continue;
      }
      let health: ActivationHealth;
      if (active === targets.length) health = 'active';
      else if (active > 0) health = 'partial';
      else health = 'blocked';
      const message =
        health === 'active'
          ? '投影已验证。'
          : health === 'partial'
            ? `${active}/${targets.length} 个投影有效，其余投影被占用。`
            : '目标位置被占用，投影未写入或已被替换。';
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
          .map((target) => `${target.displayPath}：${target.message ?? '目标被占用'}`)
          .join('；');
        const scope = this.scopeLabel(record.scopeKey);
        const issueTitle =
          health === 'partial'
            ? `「${claim.name}」的部分投影未生效`
            : `「${claim.name}」的投影被阻塞`;
        if (
          this.upsertIssue(
            {
              key,
              kind: 'activation-blocked',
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

    // Records are now reconciled silently; close any orphan notice an earlier
    // version left open so it does not linger without an owner.
    for (const issue of this.state.issues) {
      if (issue.status === 'open' && issue.key.startsWith('orphan:')) {
        issue.status = 'resolved';
        issue.resolvedAt = nowIso;
        issue.updatedAt = nowIso;
        dirty.value = true;
      }
    }

    // 7. Derive effective visibility from real root directories.
    const effective = await this.computeEffective(
      [...claimsById.values()],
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

    if (dirty.value) {
      await saveConfig(this.dataDir, this.state);
    }
    this.pendingStateDirty = false;

    const skillViews: SkillView[] = [...claimsById.values()]
      .map((claim) => {
        const source = claim.remote?.source;
        const remoteInfo = claim.remote
          ? {
              sourceId: claim.remote.record.sourceId,
              label: source?.label ?? claim.remote.record.sourceId,
              refLabel: source?.resolvedRef ?? '默认分支',
              subPath: source?.subPath ?? null,
              pathInSource: claim.remote.record.pathInSource,
              commit: claim.remote.record.appliedCommit,
              commitShort: shortCommit(claim.remote.record.appliedCommit),
            }
          : undefined;
        const managedPath =
          claim.ownerScope !== SCOPE_GLOBAL
            ? this.managedWorkspaceHomePath(claim.ownerScope, claim.name)
            : undefined;
        const managed = Boolean(claim.managed || claim.remote);
        return {
          id: claim.id,
          name: claim.name,
          description: claim.description,
          origin: claim.origin,
          ownerScope: claim.ownerScope,
          placement: managed ? 'managed' : 'in-place',
          homePath: claim.homePath,
          homeDisplayPath: this.display(claim.homePath),
          ...(claim.managedHome ? { managedHome: true as const } : {}),
          ...(managedPath
            ? {
                managedHomePath: managedPath,
                managedHomeDisplayPath: this.display(managedPath),
              }
            : {}),
          ...(remoteInfo ? { remote: remoteInfo } : {}),
          status: claim.status,
          statusLabel: claim.statusLabel,
          ...(claim.statusDetail ? { statusDetail: claim.statusDetail } : {}),
          updatedAt: claim.updatedAt,
          invocation: claim.definition.invocation,
          copies: claim.copies.map((copy) => this.copyView(copy)),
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
        skills: this.sourceCatalogView(source),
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
    const localDirs = await this.localDirViews();
    const trash: TrashEntryView[] = this.state.trash
      .map((entry) => {
        const workspace = this.state.workspaces.find((item) => item.id === entry.ownerScope);
        return {
          id: entry.id,
          skillId: entry.skillId,
          name: entry.name,
          description: entry.description,
          ownerScope: entry.ownerScope,
          ownerScopeLabel:
            entry.ownerScope === SCOPE_GLOBAL ? '全局' : (workspace?.name ?? '已移除的工作区'),
          originalHomePath: entry.originalHomePath,
          originalHomeDisplayPath: this.display(entry.originalHomePath),
          trashPath: entry.trashPath,
          trashDisplayPath: this.display(entry.trashPath),
          removedAt: entry.removedAt,
          ...(entry.extraCopies && entry.extraCopies.length > 0
            ? {
                extraCopies: entry.extraCopies.map((copy) => ({
                  originalHomePath: copy.originalHomePath,
                  originalHomeDisplayPath: this.display(copy.originalHomePath),
                  trashPath: copy.trashPath,
                  trashDisplayPath: this.display(copy.trashPath),
                })),
              }
            : {}),
        };
      })
      .sort((a, b) => dateSortDesc(a.removedAt, b.removedAt) || a.name.localeCompare(b.name));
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
      trash,
      issues: sortedIssues,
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

  private skillHomePaths(skill: SkillView): string[] {
    return skill.copies.length > 0 ? skill.copies.map((copy) => copy.path) : [skill.homePath];
  }

  /**
   * Copy a new projection should link to: the copy that came from (or still
   * lives in) one of this Agent's roots for the scope, else the primary copy.
   */
  private targetCopyForEnable(skill: SkillView, agent: AgentRuntime, scopeKey: string): SkillCopyView {
    const copies: SkillCopyView[] =
      skill.copies.length > 0
        ? skill.copies
        : [{ path: skill.homePath, displayPath: skill.homeDisplayPath, managed: skill.placement === 'managed' }];
    for (const root of getRootsForContext(agent, scopeKey, this.state.workspaces)) {
      const target = path.join(root.rootPath, skill.name);
      const match = copies.find(
        (copy) => samePath(copy.path, target) || (copy.originPath ? samePath(copy.originPath, target) : false),
      );
      if (match) return match;
    }
    return copies[0]!;
  }

  private async enableRelation(
    skill: SkillView,
    agent: AgentRuntime,
    scopeKey: string,
  ): Promise<{ changed: boolean; blockedMessage?: string }> {
    const nowIso = isoNow(this.now);
    const home = this.targetCopyForEnable(skill, agent, scopeKey).path;
    const homes = this.skillHomePaths(skill);
    const homeStat = await fs.stat(home).catch(() => null);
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
        await createDirectoryLink(home, targetPath, this.platform);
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
        const state = await classifyLinkTarget(target.path, homes);
        if (state.status === 'active') continue;
        if (state.status === 'blocked') {
          blockedMessages.push(`${this.display(target.path)}：${state.message}`);
          continue;
        }
        try {
          await createDirectoryLink(home, target.path, this.platform);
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
        const linkState = await classifyLinkTarget(targetPath, homes);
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
        const targetLabel = this.display(targetPath);
        const skillLabel = `${skill.name}（${this.display(home)}）`;
        if (skill.ownerScope !== SCOPE_GLOBAL) {
          const copy = await this.inspectLinkedDirectory(targetPath);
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
        this.markActivationBlocked({ skill, agent, scopeKey, detail, nowIso, acknowledge: true });
        return { changed: false, blockedMessage: detail };
      }
      if (existingEntry.isDirectory() && homes.some((item) => samePath(targetPath, item))) {
        throw new AppError('VALIDATION', '技能本体直接位于该 Agent 根目录中，无需也无法再创建投影。');
      }
      if (existingEntry.isDirectory() && skill.ownerScope !== SCOPE_GLOBAL) {
        const copy = await this.inspectPlainDirectory(targetPath);
        if (copy.kind === 'skill' && copy.definition?.name === skill.name) {
          return {
            changed: false,
            blockedMessage: `${this.display(targetPath)} 里已有一份同名的 ${skill.name} 文件夹，${agent.name} 会直接读取它，无需启用。若要改读 SkillShelf 里的 ${skill.name}（${this.display(home)}），请先把 ${this.display(targetPath)} 改名或移走。`,
          };
        }
      }
      const detail = existingEntry.isDirectory()
        ? `${this.display(targetPath)} 里已有一份同名的 ${skill.name} 文件夹，SkillShelf 没有覆盖它。要让 SkillShelf 里的 ${skill.name}（${this.display(home)}）在 ${agent.name} 生效，请先把 ${this.display(targetPath)} 这个文件夹改名或移走。`
        : `${this.display(targetPath)} 被另一个文件占用，SkillShelf 没有覆盖它。要让 SkillShelf 里的 ${skill.name}（${this.display(home)}）在 ${agent.name} 生效，请先移走 ${this.display(targetPath)} 这个文件。`;
      this.markActivationBlocked({ skill, agent, scopeKey, detail, nowIso, acknowledge: true });
      return { changed: false, blockedMessage: detail };
    }

    const root = this.rootRuntimeFor(agent, scopeKey, primary.rootPath);
    if (!root) throw new AppError('VALIDATION', '找不到物化根目录的适配器声明。');
    try {
      await ensureDir(primary.rootPath);
      await createDirectoryLink(home, targetPath, this.platform);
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
    const roots = getRootsForContext(agent, scopeKey, this.state.workspaces).filter((root) =>
      scopeKey === SCOPE_GLOBAL
        ? root.rootScope === 'global'
        : root.rootScope === 'workspace' && root.workspaceId === scopeKey,
    );
    const existing = this.state.activations.find(
      (item) => item.skillId === skill.id && item.agentId === agent.id && item.scopeKey === scopeKey,
    );
    const homes = this.skillHomePaths(skill);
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
        leftover.push(this.display(candidate));
        continue;
      }
      let resolved: string | null = null;
      try {
        resolved = await fs.realpath(candidate);
      } catch {
        resolved = null;
      }
      if (resolved && !isAnyHomePath(resolved)) {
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

  async setActivation(input: ActivationRequest): Promise<ActivationResult> {
    this.assertInitialized();
    return this.setActivationInternal(input, { recordUndo: true });
  }

  /** Relations of the same (skill × Agent) that would conflict with enabling in `scopeKey`. */
  private conflictRecordsFor(skillId: string, agentId: string, scopeKey: string): ActivationRecord[] {
    return this.state.activations.filter(
      (record) =>
        record.skillId === skillId &&
        record.agentId === agentId &&
        (scopeKey === SCOPE_GLOBAL ? record.scopeKey !== SCOPE_GLOBAL : record.scopeKey === SCOPE_GLOBAL),
    );
  }

  private async restoreRelationsDetailed(
    skill: SkillView,
    agent: AgentRuntime,
    scopeKeys: string[],
  ): Promise<Map<string, string>> {
    const failures = new Map<string, string>();
    for (const oldScope of scopeKeys) {
      try {
        const result = await this.enableRelation(skill, agent, oldScope);
        if (result.blockedMessage) failures.set(oldScope, result.blockedMessage);
      } catch (error) {
        failures.set(oldScope, errorMessage(error));
      }
    }
    return failures;
  }

  private isRelationActive(snapshot: Snapshot, skillId: string, agentId: string, scopeKey: string): boolean {
    return snapshot.activations.some(
      (item) =>
        item.skillId === skillId &&
        item.agentId === agentId &&
        item.scopeKey === scopeKey &&
        item.status === 'active',
    );
  }

  private isScopeActuallyActive(snapshot: Snapshot, skillId: string, agentId: string, scopeKey: string): boolean {
    const cell = snapshot.effective[skillId]?.[agentId]?.[scopeKey];
    return Boolean(cell?.visible && cell.status === 'available');
  }

  private buildRecoveryView(params: {
    snapshot: Snapshot;
    skill: SkillView;
    agent: AgentRuntime;
    targetScopeKey: string;
    oldScopeKeys: string[];
    restoreErrors: Map<string, string>;
    retryToken?: string;
  }): ActivationRecoveryView {
    const { snapshot, skill, agent, targetScopeKey, oldScopeKeys, restoreErrors } = params;
    const oldScopes = oldScopeKeys.map((scopeKey) => {
      const restored =
        this.isRelationActive(snapshot, skill.id, agent.id, scopeKey) &&
        this.isScopeActuallyActive(snapshot, skill.id, agent.id, scopeKey);
      const failure = restoreErrors.get(scopeKey);
      return {
        scopeKey,
        scopeLabel: this.scopeLabel(scopeKey),
        restored,
        ...(failure && !restored ? { message: failure } : {}),
      };
    });
    const stateKeys = [...new Set([targetScopeKey, ...oldScopeKeys])];
    const states: ActivationScopeStateView[] = stateKeys.map((scopeKey) => ({
      scopeKey,
      scopeLabel: this.scopeLabel(scopeKey),
      active: this.isScopeActuallyActive(snapshot, skill.id, agent.id, scopeKey),
    }));
    return {
      skillId: skill.id,
      skillName: skill.name,
      agentId: agent.id,
      agentName: agent.name,
      targetScopeKey,
      targetScopeLabel: this.scopeLabel(targetScopeKey),
      oldScopes,
      allRestored: oldScopes.every((item) => item.restored),
      states,
      ...(params.retryToken ? { retryToken: params.retryToken } : {}),
    };
  }

  /** Retry restoring the old scopes after a failed cross-scope move. */
  async retryActivationRecovery(input: { retryToken: string }): Promise<ActivationResult> {
    this.assertInitialized();
    if (!input || typeof input.retryToken !== 'string') {
      throw new AppError('VALIDATION', '恢复重试参数不合法。');
    }
    return this.enqueue(async () => {
      const entry = this.recoveryEntries.get(input.retryToken);
      if (!entry) {
        throw new AppError('UNDO_EXPIRED', '这次恢复重试已过期，请重新检查当前状态。');
      }
      const snapshotBefore = this.snapshot;
      if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
      const skill = snapshotBefore.skills.find((item) => item.id === entry.skillId);
      if (!skill) throw new AppError('NOT_FOUND', '技能已不在库存中，请重新检查当前状态。');
      const agent = findAdapter(this.adapters, entry.agentId);
      if (!agent) throw new AppError('NOT_FOUND', '找不到目标 Agent，请重新检查当前状态。');
      const restoreErrors = await this.restoreRelationsDetailed(skill, agent, entry.oldScopeKeys);
      let snapshot = await this.reconcileInternal();
      const recovery = this.buildRecoveryView({
        snapshot,
        skill,
        agent,
        targetScopeKey: entry.targetScopeKey,
        oldScopeKeys: entry.oldScopeKeys,
        restoreErrors,
      });
      if (recovery.allRestored) {
        this.recoveryEntries.delete(input.retryToken);
        const nowIso = isoNow(this.now);
        for (const scope of [entry.targetScopeKey, ...entry.oldScopeKeys]) {
          this.resolveIssueByKey(activationIssueKey(skill.id, agent.id, scope), nowIso);
        }
        snapshot = await this.reconcileInternal();
        const oldLabels = entry.oldScopeKeys.map((scope) => `「${this.scopeLabel(scope)}」`).join('、');
        return {
          verified: true,
          outcome: 'active',
          message: `已恢复原范围：${agent.name} 的「${skill.name}」重新在${oldLabels}生效。`,
          snapshot,
        };
      }
      // Keep the token so the user can retry again; record the refreshed failure details.
      const retryToken = randomId('recover', 8);
      this.recoveryEntries.delete(input.retryToken);
      this.recoveryEntries.set(retryToken, { ...entry });
      while (this.recoveryEntries.size > MAX_UNDO_ENTRIES) {
        const oldestKey = this.recoveryEntries.keys().next().value as string | undefined;
        if (!oldestKey) break;
        this.recoveryEntries.delete(oldestKey);
      }
      recovery.retryToken = retryToken;
      const unrestored = recovery.oldScopes
        .filter((item) => !item.restored)
        .map((item) => `「${item.scopeLabel}」`)
        .join('、');
      const stateText = recovery.states
        .map((state) => `${state.scopeLabel}：${state.active ? '已生效' : '未生效'}`)
        .join('；');
      return {
        verified: false,
        outcome: 'broken',
        message: `原范围仍未恢复：${unrestored}。当前状态：${stateText}。`,
        snapshot,
        recovery,
      };
    });
  }

  private async setActivationInternal(
    input: ActivationRequest,
    options: { recordUndo: boolean },
  ): Promise<ActivationResult> {
    return this.enqueue(async () => {
      const snapshotBefore = this.snapshot;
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
      const existingRelation = snapshotBefore.activations.find(
        (item) => item.skillId === skill.id && item.agentId === agent.id && item.scopeKey === scopeKey,
      );
      if (input.enabled && !existingRelation) {
        const eff = snapshotBefore.effective[skill.id]?.[agent.id]?.[scopeKey];
        if (eff?.visible && eff.status === 'available' && eff.via === 'native') {
          return {
            verified: true,
            outcome: 'active',
            message: `「${skill.name}」已经在 ${agent.name} · ${this.scopeLabel(scopeKey)} 原位可见，无需再启用。`,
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
          ? this.conflictRecordsFor(skill.id, agent.id, scopeKey)
          : [];
      if (conflicts.length > 0 && !input.replaceConflicts) {
        const oldLabels = conflicts.map((record) => this.scopeLabel(record.scopeKey)).join('、');
        const targetLabel = this.scopeLabel(scopeKey);
        throw new AppError(
          'CONFLICT',
          `「${skill.name}」已在${oldLabels}为 ${agent.name} 启用；同一个 Agent 不能同时在全局和工作区使用。请先停用${oldLabels}的 ${agent.name}，或确认后一步停用并在${targetLabel}启用。`,
          {
            conflicts: conflicts.map((record) => ({
              scopeKey: record.scopeKey,
              scopeLabel: this.scopeLabel(record.scopeKey),
            })),
          },
        );
      }
      let changed = false;
      let blockedMessage: string | undefined;
      let disableNote: string | undefined;
      const movedFromScopes: string[] = [];
      let recoveryContext:
        | { oldScopeKeys: string[]; restoreErrors: Map<string, string>; targetFailure: string }
        | undefined;
      if (input.enabled) {
        const conflictScopes = conflicts.map((record) => record.scopeKey);
        let moveError: unknown;
        let targetBlocked: string | undefined;
        try {
          for (const record of conflicts) {
            await this.disableRelation(skill, agent, record.scopeKey);
            movedFromScopes.push(record.scopeKey);
          }
          const result = await this.enableRelation(skill, agent, scopeKey);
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
          const toRestore = [...movedFromScopes];
          movedFromScopes.length = 0;
          changed = false;
          if (conflictScopes.length === 0) {
            if (targetBlocked) blockedMessage = targetBlocked;
            else throw moveError;
          } else {
            blockedMessage = targetBlocked ?? errorMessage(moveError);
            const restoreErrors = await this.restoreRelationsDetailed(skill, agent, toRestore);
            recoveryContext = {
              oldScopeKeys: conflictScopes,
              restoreErrors,
              targetFailure: blockedMessage ?? '新范围启用失败',
            };
          }
        }
      } else {
        const result = await this.disableRelation(skill, agent, scopeKey);
        changed = result.changed;
        disableNote = result.note;
      }
      const snapshot = await this.reconcileInternal();
      if (recoveryContext) {
        const recovery = this.buildRecoveryView({
          snapshot,
          skill,
          agent,
          targetScopeKey: scopeKey,
          oldScopeKeys: recoveryContext.oldScopeKeys,
          restoreErrors: recoveryContext.restoreErrors,
        });
        if (!recovery.allRestored) {
          const retryToken = randomId('recover', 8);
          this.recoveryEntries.set(retryToken, {
            skillId: skill.id,
            agentId: agent.id,
            oldScopeKeys: recoveryContext.oldScopeKeys,
            targetScopeKey: scopeKey,
          });
          while (this.recoveryEntries.size > MAX_UNDO_ENTRIES) {
            const oldestKey = this.recoveryEntries.keys().next().value as string | undefined;
            if (!oldestKey) break;
            this.recoveryEntries.delete(oldestKey);
          }
          recovery.retryToken = retryToken;
        }
        const oldLabels = recovery.oldScopes.map((item) => `「${item.scopeLabel}」`).join('、');
        const stateText = recovery.states
          .map((state) => `${state.scopeLabel}：${state.active ? '已生效' : '未生效'}`)
          .join('；');
        if (recovery.allRestored) {
          for (const scope of [scopeKey, ...recoveryContext.oldScopeKeys]) {
            this.resolveIssueByKey(activationIssueKey(skill.id, agent.id, scope), nowIso);
          }
          const finalSnapshot = await this.reconcileInternal();
          return {
            verified: false,
            outcome: 'blocked',
            message: `未能启用「${skill.name}」：${recoveryContext.targetFailure}。没有迁移：${oldLabels}仍然可用（已重新核对）。`,
            snapshot: finalSnapshot,
            recovery,
          };
        }
        const unrestored = recovery.oldScopes
          .filter((item) => !item.restored)
          .map((item) => `「${item.scopeLabel}」`)
          .join('、');
        return {
          verified: false,
          outcome: 'broken',
          message: `未能启用「${skill.name}」：${recoveryContext.targetFailure}；恢复原范围也失败：${unrestored}仍未恢复。当前状态：${stateText}。`,
          snapshot,
          recovery,
        };
      }
      const relation = snapshot.activations.find(
        (item) => item.skillId === skill.id && item.agentId === agent.id && item.scopeKey === scopeKey,
      );
      const scope = this.scopeLabel(scopeKey);
      const movedFromLabels = movedFromScopes.map((item) => `「${this.scopeLabel(item)}」`).join('、');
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
        this.undoEntries.set(undoToken, {
          skillId: skill.id,
          agentId: agent.id,
          scopeKey,
          previousEnabled: !input.enabled,
          ...(movedFromScopes.length > 0 ? { movedFromScopeKeys: [...movedFromScopes] } : {}),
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

  private async undoMovedActivation(entry: UndoEntry): Promise<ActivationResult> {
    return this.enqueue(async () => {
      const snapshotBefore = this.snapshot;
      if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
      const skill = snapshotBefore.skills.find((item) => item.id === entry.skillId);
      if (!skill) throw new AppError('NOT_FOUND', '技能已不在库存中，无法撤销。');
      const agent = findAdapter(this.adapters, entry.agentId);
      if (!agent) throw new AppError('NOT_FOUND', '找不到目标 Agent，无法撤销。');
      const oldScopes = entry.movedFromScopeKeys ?? [];
      await this.disableRelation(skill, agent, entry.scopeKey);
      const restored: string[] = [];
      let blockedMessage: string | undefined;
      for (const oldScope of oldScopes) {
        const result = await this.enableRelation(skill, agent, oldScope).catch((error) => ({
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
          await this.disableRelation(skill, agent, scope).catch(() => undefined);
        }
        await this.enableRelation(skill, agent, entry.scopeKey).catch(() => undefined);
        const snapshot = await this.reconcileInternal();
        return {
          verified: false,
          outcome: 'blocked',
          message: `无法撤销：${blockedMessage}`,
          snapshot,
        };
      }
      const snapshot = await this.reconcileInternal();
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
              .map((scope) => `「${this.scopeLabel(scope)}」`)
              .join('、')}。`
          : '撤销后状态异常，请打开详情查看。',
        snapshot,
      };
    });
  }

  async undo(input: { undoToken: string }): Promise<ActivationResult> {
    this.assertInitialized();
    if (!input || typeof input.undoToken !== 'string') {
      throw new AppError('UNDO_EXPIRED', '撤销信息无效。');
    }
    const nativeEntry = this.nativeUndoEntries.get(input.undoToken);
    if (nativeEntry) {
      this.nativeUndoEntries.delete(input.undoToken);
      return this.enqueue(() => this.undoNativeConversion(nativeEntry));
    }
    const entry = this.undoEntries.get(input.undoToken);
    if (!entry) throw new AppError('UNDO_EXPIRED', '撤销已过期或已使用。');
    this.undoEntries.delete(input.undoToken);
    if (entry.movedFromScopeKeys?.length) {
      return this.undoMovedActivation(entry);
    }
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

  /** Symlinks in Agent roots that currently resolve to the given Home copy. */
  private async projectionLinksForHome(
    skillId: string,
    homeReal: string,
  ): Promise<Array<{ path: string; agentId: string; agentName: string; scopeKey: string }>> {
    const links: Array<{ path: string; agentId: string; agentName: string; scopeKey: string }> = [];
    const seen = new Set<string>();
    for (const record of this.state.activations) {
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
          agentName: this.agentName(record.agentId),
          scopeKey: record.scopeKey,
        });
      }
    }
    return links;
  }

  /**
   * Stop native visibility for one Agent by moving the workspace skill's Home
   * into the managed library and repointing existing projections. The skill
   * keeps its id, workspace ownership and activation records.
   */
  async convertNativeSkill(input: ConvertNativeSkillRequest): Promise<ConvertNativeSkillResult> {
    this.assertInitialized();
    if (
      !input ||
      typeof input.skillId !== 'string' ||
      typeof input.agentId !== 'string' ||
      typeof input.scopeKey !== 'string'
    ) {
      throw new AppError('VALIDATION', '原生技能托管请求参数不合法。');
    }
    return this.enqueue(async () => {
      const snapshotBefore = this.snapshot;
      if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
      const skill = snapshotBefore.skills.find((item) => item.id === input.skillId);
      if (!skill) throw new AppError('NOT_FOUND', '技能已不在库存中，请刷新后重试。');
      if (skill.ownerScope === SCOPE_GLOBAL) {
        throw new AppError('VALIDATION', '全局书库技能不支持原生托管，仅支持工作区技能。');
      }
      if (input.scopeKey !== skill.ownerScope) {
        throw new AppError('VALIDATION', '原生托管只能在技能所属工作区内进行。');
      }
      const workspace = this.state.workspaces.find((item) => item.id === skill.ownerScope);
      if (!workspace) throw new AppError('NOT_FOUND', '所选工作区不存在，可能已被移除。');
      const agent = findAdapter(this.adapters, input.agentId);
      if (!agent) throw new AppError('NOT_FOUND', '找不到目标 Agent。');
      if (!isAgentTargetable(agent)) {
        throw new AppError('VALIDATION', `尚未探测到 ${agent.name} 的根目录，无法作为目标使用。`);
      }
      const cell = snapshotBefore.effective[skill.id]?.[agent.id]?.[workspace.id];
      if (
        !cell ||
        !cell.visible ||
        cell.status !== 'available' ||
        cell.via !== 'native' ||
        !cell.winner?.matchesHome ||
        (cell.winner.matchedCopyPath && !samePath(cell.winner.matchedCopyPath, skill.homePath))
      ) {
        throw new AppError('CONFLICT', '该技能现在不是原生可见，可能已被改动；请重新检查后再试。');
      }
      const homeReal = await fs.realpath(skill.homePath).catch(() => null);
      if (!homeReal) throw new AppError('NOT_FOUND', '技能本体目录不存在，请重新检查后再试。');
      const homeStat = await fs.lstat(homeReal).catch(() => null);
      if (!homeStat || !homeStat.isDirectory() || homeStat.isSymbolicLink()) {
        throw new AppError('CONFLICT', '技能本体已不是实体目录，无法托管；请重新检查后再试。');
      }
      const roots = getRootsForContext(agent, workspace.id, this.state.workspaces).filter(
        (root) => root.rootScope === 'workspace' && root.workspaceId === workspace.id,
      );
      if (!roots.some((root) => samePath(path.join(root.rootPath, skill.name), homeReal))) {
        throw new AppError('CONFLICT', '技能本体已不在该 Agent 的项目扫描目录中，请重新检查后再试。');
      }
      const managedRoot = path.join(this.libraryDir, 'workspaces');
      const targetHome = this.managedWorkspaceHomePath(workspace.id, skill.name);
      if (!isSameOrInside(managedRoot, targetHome)) {
        throw new AppError('VALIDATION', '受管位置不合法。');
      }
      if (await pathExists(targetHome)) {
        throw new AppError(
          'CONFLICT',
          `受管位置 ${this.display(targetHome)} 已存在同名目录，无法迁移；请先移走该目录后重新检查。`,
        );
      }
      const projectionLinks = await this.projectionLinksForHome(skill.id, homeReal);
      await relocateSkillHome({ sourceDir: homeReal, targetDir: targetHome });
      const touchedLinks: string[] = [];
      try {
        for (const link of projectionLinks) {
          await removeDirectoryLink(link.path);
          touchedLinks.push(link.path);
          await createDirectoryLink(targetHome, link.path, this.platform);
        }
      } catch (error) {
        const rollbackFailures: string[] = [];
        for (const linkPath of touchedLinks) {
          try {
            const stat = await fs.lstat(linkPath).catch(() => null);
            if (stat?.isSymbolicLink()) await removeDirectoryLink(linkPath);
          } catch (rollbackError) {
            rollbackFailures.push(`${this.display(linkPath)}（${errorMessage(rollbackError)}）`);
          }
        }
        let homeLocation = homeReal;
        try {
          await relocateSkillHome({ sourceDir: targetHome, targetDir: homeReal });
        } catch (rollbackError) {
          homeLocation = targetHome;
          rollbackFailures.push(`${this.display(homeReal)}（${errorMessage(rollbackError)}）`);
        }
        const linksToRebuild =
          homeLocation === homeReal ? touchedLinks : projectionLinks.map((link) => link.path);
        for (const linkPath of linksToRebuild) {
          try {
            const stat = await fs.lstat(linkPath).catch(() => null);
            if (stat?.isSymbolicLink()) await removeDirectoryLink(linkPath);
            await createDirectoryLink(homeLocation, linkPath, this.platform);
          } catch (rollbackError) {
            rollbackFailures.push(`${this.display(linkPath)}（${errorMessage(rollbackError)}）`);
          }
        }
        if (rollbackFailures.length > 0) {
          throw new AppError(
            'FS_ERROR',
            `迁移未完成且恢复原状失败：${errorMessage(error)}；${rollbackFailures.join('；')}。请到「全部」视图确认该技能的目录位置与链接。`,
          );
        }
        throw new AppError('FS_ERROR', `迁移未完成，已恢复原目录与链接：${errorMessage(error)}`);
      }
      const nowIso = isoNow(this.now);
      const managedReal = await fs.realpath(targetHome).catch(() => targetHome);
      const record: ManagedWorkspaceSkillRecord = {
        id: skill.id,
        ownerScope: workspace.id,
        name: skill.name,
        description: skill.description,
        homePath: managedReal,
        invocation: {
          modelInvocable: skill.invocation.modelInvocable,
          userInvocable: skill.invocation.userInvocable,
          note: skill.invocation.note,
        },
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.state.managedWorkspaceSkills.push(record);
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      const afterSkill = snapshot.skills.find((item) => item.id === skill.id);
      const afterCell = snapshot.effective[skill.id]?.[agent.id]?.[workspace.id];
      const stillVisible = Boolean(afterCell?.visible);
      const verified = Boolean(afterSkill?.managedHome && !stillVisible);
      const scope = this.scopeLabel(workspace.id);
      const movedProjections: ConvertedProjectionView[] = projectionLinks.map((link) => ({
        agentId: link.agentId,
        agentName: link.agentName,
        path: link.path,
        displayPath: this.display(link.path),
      }));
      const message = verified
        ? `已停用 ${agent.name} 在${scope}对「${skill.name}」的原生读取，本体已迁入 SkillShelf 受管库。`
        : stillVisible
          ? `「${skill.name}」的本体已迁入受管库，但 ${agent.name} 仍能读到同名技能，请打开检查器查看。`
          : `「${skill.name}」的本体迁移后未能确认状态，请重新检查。`;
      let undoToken: string | undefined;
      if (verified) {
        undoToken = randomId('undo', 8);
        this.nativeUndoEntries.set(undoToken, {
          skillId: skill.id,
          stoppedAgentIds: [agent.id],
          originalHomePath: homeReal,
          managedHomePath: managedReal,
          copies: [
            { originalHomePath: homeReal, managedHomePath: managedReal, recordId: skill.id, recordKind: 'workspace' },
          ],
          createdAt: nowIso,
        });
        while (this.nativeUndoEntries.size > MAX_UNDO_ENTRIES) {
          const oldestKey = this.nativeUndoEntries.keys().next().value as string | undefined;
          if (!oldestKey) break;
          this.nativeUndoEntries.delete(oldestKey);
        }
      }
      return {
        verified,
        outcome: verified ? 'inactive' : stillVisible ? 'partial' : 'broken',
        message,
        snapshot,
        ...(undoToken ? { undoToken } : {}),
        originPath: homeReal,
        originDisplayPath: this.display(homeReal),
        managedHomePath: managedReal,
        managedHomeDisplayPath: this.display(managedReal),
        adoptedCopies: [
          {
            originPath: homeReal,
            originDisplayPath: this.display(homeReal),
            managedHomePath: managedReal,
            managedHomeDisplayPath: this.display(managedReal),
          },
        ],
        movedProjections,
        stoppedAgents: [{ agentId: agent.id, agentName: agent.name }],
      };
    });
  }

  /**
   * Take an in-place copy under management. Moving the directory the clicked
   * Agent reads into the managed library makes its visibility link-based; any
   * other Agent that reads the same directory loses native visibility too.
   */
  async adoptSkill(input: AdoptSkillRequest): Promise<AdoptSkillResult> {
    this.assertInitialized();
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
        typeof enable.scopeKey !== 'string' ||
        (enable.replaceConflicts !== undefined && typeof enable.replaceConflicts !== 'boolean') ||
        (enable.keepOtherReaders !== undefined && typeof enable.keepOtherReaders !== 'boolean')
      ) {
        throw new AppError('VALIDATION', '纳入管理并启用参数不合法。');
      }
      return this.enqueue(() => this.adoptAndEnableCore(input.skillId, enable));
    }
    return this.enqueue(() => this.adoptSkillCore(input.skillId, input.agentId));
  }

  /**
   * Agents that would lose their native visibility in the owner scope when
   * this copy moves, excluding the target Agent and any Agent kept visible by
   * another copy or an existing projection link.
   */
  private affectedOtherReadersForAdopt(
    snapshot: Snapshot,
    skill: SkillView,
    movedCopy: SkillCopyView,
    excludeAgentId: string,
  ): string[] {
    const result: string[] = [];
    for (const agent of this.adapters) {
      if (agent.id === excludeAgentId) continue;
      const cell = snapshot.effective[skill.id]?.[agent.id]?.[skill.ownerScope];
      if (!cell?.visible || cell.via !== 'native') continue;
      const nativePaths = new Set<string>();
      for (const presence of cell.presences) {
        if (presence.kind === 'native' && presence.matchesHome && presence.matchedCopyPath) {
          nativePaths.add(presence.matchedCopyPath);
        }
      }
      if (cell.winner?.kind === 'native' && cell.winner.matchedCopyPath) {
        nativePaths.add(cell.winner.matchedCopyPath);
      }
      if (nativePaths.size === 0) continue;
      if (
        ![...nativePaths].every(
          (item) =>
            samePath(item, movedCopy.path) ||
            Boolean(movedCopy.originPath && samePath(item, movedCopy.originPath)),
        )
      ) {
        continue;
      }
      const hasExistingLink = snapshot.activations.some(
        (relation) =>
          relation.skillId === skill.id &&
          relation.agentId === agent.id &&
          (relation.status === 'active' || relation.status === 'partial'),
      );
      if (hasExistingLink) continue;
      result.push(agent.id);
    }
    return result;
  }

  private async adoptAndEnableCore(skillId: string, enable: AdoptEnableOptions): Promise<AdoptSkillResult> {
    const snapshotBefore = this.snapshot;
    if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
    const skill = snapshotBefore.skills.find((item) => item.id === skillId);
    if (!skill) throw new AppError('NOT_FOUND', '技能已不在库存中，请刷新后重试。');
    const ownerScope = skill.ownerScope;
    if (ownerScope !== SCOPE_GLOBAL && !this.state.workspaces.some((workspace) => workspace.id === ownerScope)) {
      throw new AppError('NOT_FOUND', '技能所属工作区不存在，无法纳入管理。');
    }
    const targetScope = enable.scopeKey;
    if (targetScope !== SCOPE_GLOBAL && !this.state.workspaces.some((workspace) => workspace.id === targetScope)) {
      throw new AppError('NOT_FOUND', '所选工作区不存在，可能已被移除。');
    }
    if (targetScope === ownerScope) {
      throw new AppError('VALIDATION', '技能已在其归属范围内原位可见，无需纳入管理后启用。');
    }
    const targetAgent = findAdapter(this.adapters, enable.agentId);
    if (!targetAgent) throw new AppError('NOT_FOUND', '找不到目标 Agent。');
    if (!isAgentTargetable(targetAgent)) {
      throw new AppError('VALIDATION', `尚未探测到 ${targetAgent.name} 的根目录，无法作为目标使用。`);
    }
    const primaryCopy: SkillCopyView =
      skill.copies[0] ?? {
        path: skill.homePath,
        displayPath: skill.homeDisplayPath,
        managed: skill.placement === 'managed',
      };
    if (primaryCopy.managed) {
      throw new AppError('CONFLICT', '技能已经在管理中，请刷新后直接启用。');
    }
    const conflicts = this.conflictRecordsFor(skill.id, targetAgent.id, targetScope);
    if (conflicts.length > 0 && !enable.replaceConflicts) {
      const oldLabels = conflicts.map((record) => this.scopeLabel(record.scopeKey)).join('、');
      const targetLabel = this.scopeLabel(targetScope);
      throw new AppError(
        'CONFLICT',
        `「${skill.name}」已在${oldLabels}为 ${targetAgent.name} 启用；同一个 Agent 不能同时在全局和工作区使用。请先停用${oldLabels}的 ${targetAgent.name}，或确认后一步停用并在${targetLabel}启用。`,
        {
          conflicts: conflicts.map((record) => ({
            scopeKey: record.scopeKey,
            scopeLabel: this.scopeLabel(record.scopeKey),
          })),
        },
      );
    }
    const affectedOtherIds = this.affectedOtherReadersForAdopt(
      snapshotBefore,
      skill,
      primaryCopy,
      targetAgent.id,
    );
    const keepOtherReaders = enable.keepOtherReaders !== false;
    const retainedReaderIds = keepOtherReaders ? [...affectedOtherIds] : [];
    const lostReaderIds = keepOtherReaders ? [] : [...affectedOtherIds];

    const adopted = await this.adoptSkillCore(skillId);
    if (!adopted.verified || !adopted.undoToken) {
      throw new AppError('CONFLICT', '技能状态已经变化，请刷新后重试。');
    }
    const adoptionToken = adopted.undoToken;
    const managedSkill = adopted.snapshot.skills.find((item) => item.id === skill.id);
    if (!managedSkill) {
      this.nativeUndoEntries.delete(adoptionToken);
      throw new AppError('CONFLICT', '纳入管理后没有找到该技能，请刷新后重试。');
    }

    const touched: Array<{ agentId: string; scopeKey: string }> = [];
    const disabledConflictScopes: string[] = [];
    let failureMessage = '';
    let failedBlocked = false;
    let finalSnapshot: Snapshot | undefined;
    try {
      for (const record of conflicts) {
        await this.disableRelation(managedSkill, targetAgent, record.scopeKey);
        disabledConflictScopes.push(record.scopeKey);
      }
      const targetResult = await this.enableRelation(managedSkill, targetAgent, targetScope);
      touched.push({ agentId: targetAgent.id, scopeKey: targetScope });
      if (targetResult.blockedMessage) {
        failedBlocked = true;
        throw new AppError('CONFLICT', targetResult.blockedMessage);
      }
      for (const readerId of retainedReaderIds) {
        const reader = findAdapter(this.adapters, readerId);
        if (!reader) throw new AppError('NOT_FOUND', `找不到 Agent ${readerId}。`);
        const result = await this.enableRelation(managedSkill, reader, ownerScope);
        touched.push({ agentId: reader.id, scopeKey: ownerScope });
        if (result.blockedMessage) {
          failedBlocked = true;
          throw new AppError('CONFLICT', `${reader.name}：${result.blockedMessage}`);
        }
      }
      const snapshot = await this.reconcileInternal();
      const targetOk =
        this.isRelationActive(snapshot, skill.id, targetAgent.id, targetScope) &&
        this.isScopeActuallyActive(snapshot, skill.id, targetAgent.id, targetScope);
      if (!targetOk) {
        throw new AppError('FS_ERROR', `${targetAgent.name} 在「${this.scopeLabel(targetScope)}」没有验证生效。`);
      }
      for (const readerId of retainedReaderIds) {
        const readerOk =
          this.isRelationActive(snapshot, skill.id, readerId, ownerScope) &&
          this.isScopeActuallyActive(snapshot, skill.id, readerId, ownerScope);
        if (!readerOk) {
          throw new AppError(
            'FS_ERROR',
            `${this.agentName(readerId)} 在「${this.scopeLabel(ownerScope)}」没有保留可见。`,
          );
        }
      }
      finalSnapshot = snapshot;
    } catch (error) {
      if (!failureMessage) failureMessage = errorMessage(error);
      const rollbackIssues: string[] = [];
      for (const item of [...touched].reverse()) {
        const touchedAgent = findAdapter(this.adapters, item.agentId);
        try {
          if (touchedAgent) await this.disableRelation(managedSkill, touchedAgent, item.scopeKey);
        } catch (rollbackError) {
          rollbackIssues.push(
            `${this.agentName(item.agentId)} · ${this.scopeLabel(item.scopeKey)}：${errorMessage(rollbackError)}`,
          );
        }
        this.resolveIssueByKey(activationIssueKey(skill.id, item.agentId, item.scopeKey), isoNow(this.now));
      }
      const entry = this.nativeUndoEntries.get(adoptionToken);
      this.nativeUndoEntries.delete(adoptionToken);
      if (entry) {
        try {
          const undone = await this.undoNativeConversion(entry);
          if (!undone.verified) rollbackIssues.push(undone.message);
        } catch (rollbackError) {
          rollbackIssues.push(errorMessage(rollbackError));
        }
      } else {
        rollbackIssues.push('找不到本次纳入管理的撤销记录');
      }
      let snapshot = await this.reconcileInternal();
      const restoredSkill = snapshot.skills.find((item) => item.id === skill.id);
      for (const oldScope of disabledConflictScopes) {
        try {
          if (!restoredSkill) throw new Error('技能状态未恢复');
          const result = await this.enableRelation(restoredSkill, targetAgent, oldScope);
          if (result.blockedMessage) {
            rollbackIssues.push(
              `${targetAgent.name} · ${this.scopeLabel(oldScope)}：${result.blockedMessage}`,
            );
          }
        } catch (rollbackError) {
          rollbackIssues.push(
            `${targetAgent.name} · ${this.scopeLabel(oldScope)}：${errorMessage(rollbackError)}`,
          );
        }
      }
      snapshot = await this.reconcileInternal();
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
          scopeLabel: this.scopeLabel(targetScope),
          movedFromScopes: [],
          retainedAgents: [],
          lostAgents: [],
        },
      };
    }

    const entry = this.nativeUndoEntries.get(adoptionToken);
    if (entry) {
      entry.enable = {
        agentId: targetAgent.id,
        scopeKey: targetScope,
        oldScopeKeys: conflicts.map((record) => record.scopeKey),
        retainedAgentIds: [...retainedReaderIds],
        affectedReaderIds: [...affectedOtherIds],
      };
    }
    const targetScopeLabel = this.scopeLabel(targetScope);
    const ownerLabel = this.scopeLabel(ownerScope);
    const movedFromScopes = conflicts.map((record) => ({
      scopeKey: record.scopeKey,
      scopeLabel: this.scopeLabel(record.scopeKey),
    }));
    const ref = (agentId: string, scopeKey: string): AgentScopeReferenceView => ({
      agentId,
      agentName: this.agentName(agentId),
      scopeKey,
      scopeLabel: this.scopeLabel(scopeKey),
    });
    const retainedAgents = retainedReaderIds.map((id) => ref(id, ownerScope));
    const lostAgents = lostReaderIds.map((id) => ref(id, ownerScope));
    const oldLabels = movedFromScopes.map((item) => `「${item.scopeLabel}」`).join('、');
    const targetText =
      movedFromScopes.length > 0
        ? `${targetAgent.name} 已从${oldLabels}改到「${targetScopeLabel}」启用`
        : `${targetAgent.name} 已在「${targetScopeLabel}」启用`;
    let readerText = '';
    if (affectedOtherIds.length > 0) {
      const names = affectedOtherIds.map((id) => this.agentName(id)).join('、');
      readerText = keepOtherReaders
        ? ` ${names} 仍可在「${ownerLabel}」使用：已为它们在各自根目录建立指向受管本体的链接。`
        : ` ${names} 不再在「${ownerLabel}」可见：未保留它们对原目录的访问。`;
    }
    const message = `已将「${skill.name}」纳入管理；${targetText}。${readerText}`.trim();
    const enableView: AdoptEnableResultView = {
      agentId: targetAgent.id,
      agentName: targetAgent.name,
      scopeKey: targetScope,
      scopeLabel: targetScopeLabel,
      movedFromScopes,
      retainedAgents,
      lostAgents,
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
      stoppedAgents: lostAgents.map((item) => ({ agentId: item.agentId, agentName: item.agentName })),
      enable: enableView,
    };
  }

  private async adoptSkillCore(skillId: string, disableAgentId?: string): Promise<AdoptSkillResult> {
    const snapshotBefore = this.snapshot;
    if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
    const skill = snapshotBefore.skills.find((item) => item.id === skillId);
    if (!skill) throw new AppError('NOT_FOUND', '技能已不在库存中，请刷新后重试。');
    const ownerScope = skill.ownerScope;
    if (ownerScope !== SCOPE_GLOBAL && !this.state.workspaces.some((workspace) => workspace.id === ownerScope)) {
      throw new AppError('NOT_FOUND', '技能所属工作区不存在，无法纳入管理。');
    }
    const copyViews: SkillCopyView[] =
      skill.copies.length > 0
        ? skill.copies
        : [{ path: skill.homePath, displayPath: skill.homeDisplayPath, managed: skill.placement === 'managed' }];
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
      const agent = findAdapter(this.adapters, disableAgentId);
      if (!agent) throw new AppError('NOT_FOUND', '找不到目标 Agent。');
      if (!isAgentTargetable(agent)) {
        throw new AppError('VALIDATION', `尚未探测到 ${agent.name} 的根目录，无法作为目标使用。`);
      }
      const cell = snapshotBefore.effective[skill.id]?.[agent.id]?.[ownerScope];
      if (!cell || !cell.visible || cell.status !== 'available' || cell.via !== 'native') {
        throw new AppError('CONFLICT', '该技能现在不是原位可见，可能已被改动；请重新检查后再试。');
      }
      const nativePaths = new Set<string>();
      for (const presence of cell.presences) {
        if (presence.kind === 'native' && presence.matchesHome && presence.matchedCopyPath) {
          nativePaths.add(presence.matchedCopyPath);
        }
      }
      if (cell.winner?.matchedCopyPath) nativePaths.add(cell.winner.matchedCopyPath);
      chosenCopies = inPlaceViews.filter((copy) => [...nativePaths].some((item) => samePath(item, copy.path)));
      if (chosenCopies.length === 0) {
        throw new AppError('CONFLICT', '该 Agent 现在不是原位可见，可能已被改动；请重新检查后再试。');
      }

      // Agents that lose native visibility: the clicked one, plus any other
      // Agent whose only direct access is one of the directories being moved
      // and that has no active projection keeping it enabled.
      stoppedAgentIds.push(agent.id);
      const adoptedPaths = chosenCopies.map((copy) => copy.path);
      for (const other of this.adapters) {
        if (other.id === agent.id) continue;
        const otherCell = snapshotBefore.effective[skill.id]?.[other.id]?.[ownerScope];
        if (!otherCell?.visible || otherCell.via !== 'native') continue;
        const otherNative = new Set<string>();
        for (const presence of otherCell.presences) {
          if (presence.kind === 'native' && presence.matchesHome && presence.matchedCopyPath) {
            otherNative.add(presence.matchedCopyPath);
          }
        }
        if (otherCell.winner?.matchedCopyPath) otherNative.add(otherCell.winner.matchedCopyPath);
        if (otherNative.size === 0) continue;
        if (![...otherNative].every((item) => adoptedPaths.some((adopted) => samePath(adopted, item)))) continue;
        const relation = snapshotBefore.activations.find(
          (item) => item.skillId === skill.id && item.agentId === other.id && item.scopeKey === ownerScope,
        );
        if (relation && (relation.status === 'active' || relation.status === 'partial')) continue;
        stoppedAgentIds.push(other.id);
      }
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
      const inspection = await this.inspectPlainDirectory(sourceReal);
      if (inspection.kind !== 'skill' || !inspection.definition || inspection.definition.name !== skill.name) {
        throw new AppError('CONFLICT', '技能本体已不是合法技能，无法纳入管理；请重新检查后再试。');
      }
      const isPrimary = samePath(copy.path, copyViews[0]!.path);
      const targetHome = isPrimary
        ? this.primaryManagedPath(ownerScope, skill.name)
        : await this.pickManagedCopyPath(ownerScope, skill.name, copy.originPath ?? sourceReal, taken);
      taken.push(targetHome);
      if (!isSameOrInside(this.libraryDir, targetHome)) {
        throw new AppError('VALIDATION', '受管位置不合法。');
      }
      if (await pathExists(targetHome)) {
        throw new AppError(
          'CONFLICT',
          `受管库里已有同名目录 ${this.display(targetHome)}，无法纳入；请先移走它后重新检查。`,
        );
      }
      const links = await this.projectionLinksForHome(skill.id, sourceReal);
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

    const movedPlans: AdoptPlan[] = [];
    try {
      for (const plan of plans) {
        await relocateSkillHome({ sourceDir: plan.sourceReal, targetDir: plan.targetHome });
        movedPlans.push(plan);
      }
    } catch (error) {
      const rollbackFailures = await this.rollbackRelocations(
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
          await createDirectoryLink(plan.targetReal!, link.path, this.platform);
        }
      }
    } catch (error) {
      const restoreFailures: string[] = [];
      for (const item of touchedLinks) {
        try {
          const stat = await fs.lstat(item.path).catch(() => null);
          if (stat?.isSymbolicLink()) await removeDirectoryLink(item.path);
        } catch (rollbackError) {
          restoreFailures.push(`${this.display(item.path)}（${errorMessage(rollbackError)}）`);
        }
      }
      restoreFailures.push(
        ...(await this.rollbackRelocations(
          plans.map((plan) => ({ sourceDir: plan.targetHome, targetDir: plan.sourceReal })),
        )),
      );
      for (const item of touchedLinks) {
        try {
          await createDirectoryLink(item.sourceReal, item.path, this.platform);
        } catch (rollbackError) {
          restoreFailures.push(`${this.display(item.path)}（${errorMessage(rollbackError)}）`);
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

    const nowIso = isoNow(this.now);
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
        const existingRecord = this.state.managedWorkspaceSkills.find((item) => item.id === recordId);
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
          this.state.managedWorkspaceSkills.push(record);
        }
        undoRecords.push({
          originalHomePath: plan.sourceReal,
          managedHomePath: managedReal,
          recordId,
          recordKind: 'workspace',
        });
      } else {
        const recordId = plan.isPrimary ? skill.id : randomId('lcopy', 8);
        const existingRecord = this.state.localSkills.find((item) => item.id === recordId);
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
            adoptedOrigin: 'global',
            originPath: plan.sourceReal,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          this.state.localSkills.push(record);
        }
        undoRecords.push({
          originalHomePath: plan.sourceReal,
          managedHomePath: managedReal,
          recordId,
          recordKind: 'local',
        });
      }
    }
    this.pendingStateDirty = true;
    const snapshot = await this.reconcileInternal();
    const stoppedAgents: StoppedAgentView[] = stoppedAgentIds.map((id) => ({
      agentId: id,
      agentName: this.agentName(id),
    }));
    const stillVisibleIds = disableAgentId
      ? stoppedAgentIds.filter((id) => Boolean(snapshot.effective[skill.id]?.[id]?.[ownerScope]?.visible))
      : [];
    const verified = disableAgentId
      ? stillVisibleIds.length === 0
      : Boolean(snapshot.skills.some((item) => item.id === skill.id));
    const adoptedCopies: AdoptedCopyInfo[] = plans.map((plan) => ({
      originPath: plan.sourceReal,
      originDisplayPath: this.display(plan.sourceReal),
      managedHomePath: plan.targetReal!,
      managedHomeDisplayPath: this.display(plan.targetReal!),
    }));
    const movedProjections: ConvertedProjectionView[] = plans.flatMap((plan) =>
      plan.linksToMove.map((link) => ({
        agentId: link.agentId,
        agentName: link.agentName,
        path: link.path,
        displayPath: this.display(link.path),
      })),
    );
    let message: string;
    if (disableAgentId) {
      const stoppedNames = stoppedAgents.map((item) => item.agentName).join('、');
      const clickedName = this.agentName(disableAgentId);
      if (verified) {
        if (plans.length > 1) {
          message = `已纳入管理并停用 ${stoppedNames} 对「${skill.name}」的原位可见（共迁入 ${plans.length} 个目录）；目录已迁入受管库。`;
        } else if (stoppedAgents.length > 1) {
          message = `已纳入管理并停用 ${stoppedNames} 对「${skill.name}」的原位可见（它们共用同一个目录）；本体已迁入受管库。`;
        } else {
          message = `已纳入管理并停用 ${clickedName} 对「${skill.name}」的原位可见；本体已迁入受管库。`;
        }
      } else {
        const remainNames = stillVisibleIds.map((id) => this.agentName(id)).join('、');
        message = `「${skill.name}」的本体已迁入受管库，但 ${remainNames} 仍能读到同名技能，请查看检查器。`;
      }
    } else {
      message = `已将「${skill.name}」纳入管理，本体已迁入受管库；现在可以对任意范围启用。`;
    }
    let undoToken: string | undefined;
    if (verified) {
      undoToken = randomId('undo', 8);
      this.nativeUndoEntries.set(undoToken, {
        skillId: skill.id,
        stoppedAgentIds,
        originalHomePath: adoptedCopies[0]!.originPath,
        managedHomePath: adoptedCopies[0]!.managedHomePath,
        copies: undoRecords,
        createdAt: nowIso,
      });
      while (this.nativeUndoEntries.size > MAX_UNDO_ENTRIES) {
        const oldestKey = this.nativeUndoEntries.keys().next().value as string | undefined;
        if (!oldestKey) break;
        this.nativeUndoEntries.delete(oldestKey);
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

  private async undoNativeConversion(entry: NativeUndoEntry): Promise<ActivationResult> {
    const snapshotBefore = this.snapshot;
    if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
    const entries: NativeUndoEntry['copies'] =
      entry.copies && entry.copies.length > 0
        ? entry.copies
        : [
            {
              originalHomePath: entry.originalHomePath,
              managedHomePath: entry.managedHomePath,
              recordId: entry.skillId,
              recordKind: 'workspace',
            },
          ];
    const recordIds = new Set(entries.map((item) => item.recordId));
    const anyRecord =
      this.state.localSkills.find((item) => recordIds.has(item.id)) ??
      this.state.managedWorkspaceSkills.find((item) => recordIds.has(item.id));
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
      const agent = findAdapter(this.adapters, item.agentId);
      if (!currentSkill || !agent || !item.scopeKey) {
        cleanupIssues.push(
          `${this.agentName(item.agentId)} · ${item.scopeKey ? this.scopeLabel(item.scopeKey) : '原范围'}：找不到要撤回的启用`,
        );
        continue;
      }
      try {
        await this.disableRelation(currentSkill, agent, item.scopeKey);
        cleanupDone.push(item);
      } catch (error) {
        cleanupIssues.push(
          `${agent.name} · ${this.scopeLabel(item.scopeKey)}：${errorMessage(error)}`,
        );
      }
    }

    const restoreCleanupAfterFailure = async (): Promise<string[]> => {
      const issues: string[] = [];
      if (!entry.enable || !currentSkill) return issues;
      for (const item of cleanupDone) {
        const agent = findAdapter(this.adapters, item.agentId);
        if (!agent || !item.scopeKey) continue;
        try {
          const restored = await this.enableRelation(currentSkill, agent, item.scopeKey);
          if (restored.blockedMessage) {
            issues.push(`${agent.name} · ${this.scopeLabel(item.scopeKey)}：${restored.blockedMessage}`);
          }
        } catch (restoreError) {
          issues.push(`${agent.name} · ${this.scopeLabel(item.scopeKey)}：${errorMessage(restoreError)}`);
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
          snapshot = await this.reconcileInternal();
        } catch {
          snapshot = snapshotBefore;
        }
      }
      const enable = entry.enable!;
      let stateText = '请到「全部」视图确认当前目录与链接';
      if (reconcile) {
        const parts = [
          `「${this.scopeLabel(enable.scopeKey)}」：${
            this.isScopeActuallyActive(snapshot, entry.skillId, enable.agentId, enable.scopeKey)
              ? '已生效'
              : '未生效'
          }`,
          ...enable.oldScopeKeys.map(
            (scope) =>
              `「${this.scopeLabel(scope)}」：${
                this.isScopeActuallyActive(snapshot, entry.skillId, enable.agentId, scope)
                  ? '已生效'
                  : '未生效'
              }`,
          ),
          ...enable.affectedReaderIds.map(
            (agentId) =>
              `${this.agentName(agentId)}：${
                this.isScopeActuallyActive(snapshot, entry.skillId, agentId, currentSkill?.ownerScope ?? '')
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
            `原位置 ${this.display(item.originalHomePath)} 已被占用，无法撤销；请先移走该位置的内容。`,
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
      plan.projections = await this.projectionLinksForHome(entry.skillId, plan.managedReal);
    }

    const moved: UndoPlan[] = [];
    try {
      for (const plan of plans) {
        await relocateSkillHome({ sourceDir: plan.managedReal, targetDir: plan.original });
        moved.push(plan);
      }
    } catch (error) {
      const rollbackFailures = await this.rollbackRelocations(
        moved.map((plan) => ({ sourceDir: plan.original, targetDir: plan.managedReal })),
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
          await createDirectoryLink(plan.restoredReal!, link.path, this.platform);
        }
      }
    } catch (error) {
      const restoreFailures: string[] = [];
      for (const item of touched) {
        try {
          const stat = await fs.lstat(item.path).catch(() => null);
          if (stat?.isSymbolicLink()) await removeDirectoryLink(item.path);
        } catch (rollbackError) {
          restoreFailures.push(`${this.display(item.path)}（${errorMessage(rollbackError)}）`);
        }
      }
      restoreFailures.push(
        ...(await this.rollbackRelocations(
          plans.map((plan) => ({ sourceDir: plan.original, targetDir: plan.managedReal })),
        )),
      );
      for (const item of touched) {
        try {
          await createDirectoryLink(item.managedReal, item.path, this.platform);
        } catch (rollbackError) {
          restoreFailures.push(`${this.display(item.path)}（${errorMessage(rollbackError)}）`);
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
    this.state.managedWorkspaceSkills = this.state.managedWorkspaceSkills.filter(
      (item) => !recordIds.has(item.id),
    );
    this.state.localSkills = this.state.localSkills.filter((item) => !recordIds.has(item.id));
    this.pendingStateDirty = true;
    let snapshot = await this.reconcileInternal();
    let restoredSkill = snapshot.skills.find((item) => item.id === entry.skillId);
    const oldScopeIssues: string[] = [];
    if (entry.enable && entry.enable.oldScopeKeys.length > 0) {
      const targetAgent = findAdapter(this.adapters, entry.enable.agentId);
      if (!restoredSkill) {
        oldScopeIssues.push('本体恢复后没有重新出现在技能库中');
      } else if (!targetAgent) {
        oldScopeIssues.push('找不到目标 Agent，无法恢复旧范围');
      } else {
        for (const oldScope of entry.enable.oldScopeKeys) {
          try {
            const result = await this.enableRelation(restoredSkill, targetAgent, oldScope);
            if (result.blockedMessage) {
              oldScopeIssues.push(`${this.scopeLabel(oldScope)}：${result.blockedMessage}`);
            }
          } catch (error) {
            oldScopeIssues.push(`${this.scopeLabel(oldScope)}：${errorMessage(error)}`);
          }
        }
        snapshot = await this.reconcileInternal();
        restoredSkill = snapshot.skills.find((item) => item.id === entry.skillId);
      }
    }
    const restoredAll = plans.every((plan) =>
      Boolean(
        restoredSkill?.copies.some((copy) => !copy.managed && samePath(copy.path, plan.restoredReal!)),
      ),
    );
    const restoredShown = plans.map((plan) => this.display(plan.restoredReal!));
    const shownText =
      restoredShown.length > 2
        ? `${restoredShown.slice(0, 2).join('、')} 等 ${restoredShown.length} 个目录`
        : restoredShown.join('、');

    if (!entry.enable) {
      const stoppedNames = entry.stoppedAgentIds.map((id) => this.agentName(id)).join('、');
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
    const targetAgentName = this.agentName(enable.agentId);
    const targetScopeLabel = this.scopeLabel(enable.scopeKey);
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
        this.isScopeActuallyActive(snapshot, entry.skillId, agentId, ownerScope),
      );
    const oldScopesRestored = enable.oldScopeKeys.every(
      (scopeKey) =>
        this.isRelationActive(snapshot, entry.skillId, enable.agentId, scopeKey) &&
        this.isScopeActuallyActive(snapshot, entry.skillId, enable.agentId, scopeKey),
    );
    const problems = [...cleanupIssues, ...oldScopeIssues];
    if (!restoredAll) problems.push('本体没有完全迁回原位置');
    if (!newTargetGone) problems.push(`${targetAgentName} 在「${targetScopeLabel}」的新链接未移除`);
    if (!retainedGone) problems.push('保留链接未全部移除');
    if (!readersRestored) problems.push('受影响的 Agent 没有全部恢复原位可见');
    if (!oldScopesRestored) problems.push(`${targetAgentName} 的旧范围启用未完全恢复`);
    const verified = problems.length === 0;
    if (verified) {
      const affectedNames = enable.affectedReaderIds.map((id) => this.agentName(id)).join('、');
      const oldLabels = enable.oldScopeKeys.map((scope) => `「${this.scopeLabel(scope)}」`).join('、');
      const parts = [
        `已撤销：已撤回 ${targetAgentName} 在「${targetScopeLabel}」的启用，本体已迁回原位置`,
        ...(affectedNames ? [`${affectedNames} 恢复原位可见`] : []),
      ];
      const message = `${parts.join('；')}。${
        enable.oldScopeKeys.length > 0 ? ` ${targetAgentName} 在${oldLabels}的启用已恢复。` : ''
      }`;
      return { verified: true, outcome: 'active', message, snapshot };
    }
    const actual: string[] = [
      `${targetScopeLabel}：${this.isScopeActuallyActive(snapshot, entry.skillId, enable.agentId, enable.scopeKey) ? '仍生效' : '未生效'}`,
      ...enable.oldScopeKeys.map(
        (scope) =>
          `${this.scopeLabel(scope)}：${
            this.isScopeActuallyActive(snapshot, entry.skillId, enable.agentId, scope) ? '已生效' : '未生效'
          }`,
      ),
      ...(ownerScope
        ? enable.affectedReaderIds.map(
            (agentId) =>
              `${this.agentName(agentId)}：${
                this.isScopeActuallyActive(snapshot, entry.skillId, agentId, ownerScope) ? '可见' : '不可见'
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
        if (skill && resolved) {
          const copyPaths = await Promise.all(
            skill.copies.map(async (copy) => fs.realpath(copy.path).catch(() => copy.path)),
          );
          const matchesCopy = copyPaths.some((copyPath) => samePath(resolved, copyPath));
          if (!matchesCopy) {
            leftExistingLinks.push(this.display(target.path));
            continue;
          }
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
      // Managed workspace Homes stay on disk untouched; only their records go away.
      this.state.managedWorkspaceSkills = this.state.managedWorkspaceSkills.filter(
        (item) => item.ownerScope !== workspace.id,
      );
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
          '本地发现目录不能位于 Agent 根目录内（否则技能会绕过激活直接可见）。请选择独立的技能目录，例如 ~/my-skills。',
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
          throw new AppError('VALIDATION', `默认的 ${this.display(this.defaultLocalDir)} 目录不能被移除。`);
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
          '自定义 Agent 的全局目录不能是用户主目录或包含本地发现目录。请使用独立的目录，例如 ~/.myagent/skills。',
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
          (minutes !== 0 && (minutes < MIN_REFRESH_INTERVAL_MINUTES || minutes > MAX_REFRESH_INTERVAL_MINUTES))
        ) {
          throw new AppError(
            'VALIDATION',
            `自动刷新间隔必须为 0（关闭）或 ${MIN_REFRESH_INTERVAL_MINUTES}–${MAX_REFRESH_INTERVAL_MINUTES} 分钟之间的整数。`,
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
    return path.join(this.gitCacheDir, repoSlug(parsed.owner, parsed.repo));
  }

  /** Pick a readable, collision-free Home path: library/<owner>--<repo>/<skill>. */
  private async chooseRemoteHomePath(
    source: Pick<RemoteSourceRecord, 'owner' | 'repo'>,
    name: string,
    pathInSource: string,
  ): Promise<string> {
    const sourceRoot = path.join(this.libraryDir, repoSlug(source.owner, source.repo));
    await ensureDir(sourceRoot);
    const taken = async (candidate: string): Promise<boolean> => {
      if (await pathExists(candidate)) return true;
      return this.state.remoteSkills.some((record) => samePath(record.homePath, candidate));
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

  private catalogFromSkills(skills: UpstreamSkill[]): SourceCatalogRecord[] {
    return skills.map((skill) => ({
      name: skill.definition.name,
      pathInSource: skill.pathInSource || '.',
      description: skill.definition.description,
      skillFile: skill.skillFile,
    }));
  }

  private syncSourceInventory(source: RemoteSourceRecord): void {
    const remoteNames = new Set(this.state.remoteSkills.map((record) => record.name));
    const localNames = new Set(
      (this.snapshot?.skills ?? []).filter((skill) => skill.ownerScope === SCOPE_GLOBAL && skill.origin === 'local').map((skill) => skill.name),
    );
    source.uninstalledUpstream = source.catalog
      .filter((item) => !remoteNames.has(item.name) && !localNames.has(item.name))
      .map((item) => ({ name: item.name, pathInSource: item.pathInSource }));
  }

  private sourceCatalogView(source: RemoteSourceRecord): SourceCatalogSkill[] {
    const owned = new Map(
      this.state.remoteSkills.filter((record) => record.sourceId === source.id).map((record) => [record.name, record]),
    );
    const shelfSkills = this.snapshot?.skills ?? [];
    return source.catalog.map((item) => {
      if (owned.has(item.name)) {
        return {
          name: item.name,
          description: item.description,
          pathInSource: item.pathInSource,
          skillFile: item.skillFile,
          state: 'installed' as const,
        };
      }
      const existingRemote = this.state.remoteSkills.find((record) => record.name === item.name);
      const local = shelfSkills.find((skill) => skill.ownerScope === SCOPE_GLOBAL && skill.origin === 'local' && skill.name === item.name);
      if (existingRemote || local) {
        return {
          name: item.name,
          description: item.description,
          pathInSource: item.pathInSource,
          skillFile: item.skillFile,
          state: 'blocked' as const,
          reason: local ? '与本地技能同名，不能覆盖' : '技能库中已存在同名技能',
        };
      }
      return {
        name: item.name,
        description: item.description,
        pathInSource: item.pathInSource,
        skillFile: item.skillFile,
        state: 'available' as const,
      };
    });
  }

  private isIgnoredLocalPath(input: string): boolean {
    const key = pathKey(input);
    return this.state.ignoredLocalSkills.some((item) => pathKey(item) === key);
  }

  private summarizeBatch(results: Array<{ outcome: 'ok' | 'skipped' | 'failed' }>): BatchSummary {
    return {
      ok: results.filter((item) => item.outcome === 'ok').length,
      skipped: results.filter((item) => item.outcome === 'skipped').length,
      failed: results.filter((item) => item.outcome === 'failed').length,
    };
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

  /** One canonical repository maps to one source, regardless of ref/subdirectory hints used when adding it. */
  private findExistingSource(parsed: ParsedGithubReference): RemoteSourceRecord | undefined {
    const owner = parsed.owner.toLowerCase();
    const repo = parsed.repo.toLowerCase();
    return this.state.sources.find(
      (source) => source.owner.toLowerCase() === owner && source.repo.toLowerCase() === repo,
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
    // The source always covers the complete repository; a subdirectory only narrows the initial selection in the UI.
    const scan = await scanUpstreamSkills(this.git, mirrorDir, tree, null);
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
    const existingSource = this.findExistingSource(parsed);
    const snapshot = this.snapshot;
    const installedNames = new Set<string>();
    for (const record of this.state.remoteSkills) installedNames.add(record.name);
    const localNames = new Set(
      (snapshot?.skills ?? []).filter((skill) => skill.ownerScope === SCOPE_GLOBAL && skill.origin === 'local').map((skill) => skill.name),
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

  private async applyInstall(params: {
    parsed: ParsedGithubReference;
    commit: string;
    resolvedRef: string;
    allSkills: UpstreamSkill[];
    selectedSkills: UpstreamSkill[];
    prepared: Map<string, { skill: UpstreamSkill; files: UpstreamWriteFile[]; manifest: Manifest }>;
  }): Promise<InstallSourceResult> {
    const { parsed, commit, resolvedRef, allSkills, selectedSkills, prepared } = params;
    return this.enqueue(async () => {
      await this.reconcileInternal();
      const nowIso = isoNow(this.now);
      const existingSource = this.findExistingSource(parsed);
      const freshSnapshot = this.snapshot as Snapshot;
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
          subPath: null,
          lastCommit: commit,
          lastCheckedAt: nowIso,
          lastRefreshedAt: nowIso,
          lastStatus: 'ok',
          uninstalledUpstream: [],
          catalog: this.catalogFromSkills(allSkills),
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
          const homePath = await this.chooseRemoteHomePath(source, item.name, item.skill.pathInSource || '.');
          await publishNewSkillHome(this.libraryDir, homePath, data.files, data.manifest);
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
          await removeManagedHome(this.libraryDir, home).catch(() => undefined);
        }
        throw error;
      }

      if (createdSource) this.state.sources.push(source);
      this.state.remoteSkills.push(...newRecords);
      source.subPath = null;
      source.catalog = this.catalogFromSkills(allSkills);
      source.resolvedRef = resolvedRef;
      source.lastCommit = commit;
      source.lastCheckedAt = nowIso;
      source.lastRefreshedAt = nowIso;
      source.lastStatus = 'ok';
      source.lastError = undefined;
      this.syncSourceInventory(source);
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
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

  async installSource(input: InstallSourceRequest): Promise<InstallSourceResult> {
    this.assertInitialized();
    this.validatePreviewInput(input);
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
    const inspected = await this.inspectRemote(parsed, { ref: input.ref });
    let commit = inspected.commit;
    if (input.commit) {
      const pinned = await this.git.resolveCommit(inspected.mirrorDir, input.commit);
      const pinnedTree = await this.git.listTree(inspected.mirrorDir, pinned);
      const pinnedScan = await scanUpstreamSkills(this.git, inspected.mirrorDir, pinnedTree, null);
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
      const contents = await loadUpstreamSkillContents(this.git, inspected.mirrorDir, skill);
      prepared.set(skill.definition.name, { skill, files: contents.files, manifest: contents.manifest });
    }
    return this.applyInstall({
      parsed,
      commit,
      resolvedRef: inspected.resolvedRef,
      allSkills: inspected.skills,
      selectedSkills,
      prepared,
    });
  }

  /** Add more skills from a source that is already in the shelf, using its cached repository snapshot. */
  async installSourceSkills(input: InstallSourceSkillsRequest): Promise<InstallSourceResult> {
    this.assertInitialized();
    if (!input || typeof input.sourceId !== 'string') throw new AppError('VALIDATION', '来源参数不合法。');
    if (!Array.isArray(input.selectedNames) || input.selectedNames.some((name) => typeof name !== 'string')) {
      throw new AppError('VALIDATION', '请选择要收录的技能。');
    }
    const selectedNames = [...new Set(input.selectedNames.map((name) => name.trim()).filter(Boolean))];
    if (selectedNames.length === 0) throw new AppError('VALIDATION', '请至少选择一个要收录的技能。');
    for (const name of selectedNames) {
      if (!isSkillName(name)) throw new AppError('VALIDATION', `技能名“${name}”不合法。`);
    }
    const source0 = this.state.sources.find((source) => source.id === input.sourceId);
    if (!source0) throw new AppError('NOT_FOUND', '来源不存在，可能已被移除。');
    const parsed = this.parsedForSource(source0);
    const mirrorDir = this.mirrorDirFor(parsed);
    if (!(await pathExists(path.join(mirrorDir, 'HEAD')))) {
      await this.ensureMirror(parsed);
    }
    const commit = source0.lastCommit ?? (await this.git.resolveCommit(mirrorDir, source0.ref));
    const tree = await this.git.listTree(mirrorDir, commit);
    const scan = await scanUpstreamSkills(this.git, mirrorDir, tree, null);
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
      const contents = await loadUpstreamSkillContents(this.git, mirrorDir, skill);
      prepared.set(skill.definition.name, { skill, files: contents.files, manifest: contents.manifest });
    }
    return this.applyInstall({
      parsed,
      commit,
      resolvedRef: source0.resolvedRef,
      allSkills: scan.skills,
      selectedSkills,
      prepared,
    });
  }

  private async refreshOneSource(
    sourceId: string,
    _trigger: RefreshTrigger,
  ): Promise<{ report: RefreshReport; snapshot: Snapshot } | null> {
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
      const scan = await scanUpstreamSkills(this.git, mirrorDir, tree, null);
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
        const report: RefreshReport = {
          sourceId: source.id,
          sourceLabel: source.label,
          outcome: 'failed',
          title: '无法检查来源',
          summary: `${source.label} · ${message}`,
          changes: [{ kind: 'failed', detail: message }],
        };
        this.state.lastRefreshAt = nowIso;
        this.pendingStateDirty = true;
        const snapshot = await this.reconcileInternal();
        return { report, snapshot };
      });
    }

    return this.enqueue(async () => {
      const source = this.state.sources.find((item) => item.id === sourceId);
      if (!source) return null;
      const nowIso = isoNow(this.now);
      const changes: RefreshReport['changes'] = [];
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
        (this.snapshot?.skills ?? []).filter((skill) => skill.ownerScope === SCOPE_GLOBAL && skill.origin === 'local').map((skill) => skill.name),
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
      source.subPath = null;
      source.catalog = this.catalogFromSkills(fresh.skills);
      source.uninstalledUpstream = currentUninstalled.map((skill) => ({
        name: skill.definition.name,
        pathInSource: skill.pathInSource,
      }));
      this.resolveIssueByKey(sourceIssueKey(source.id), nowIso);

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
      const report: RefreshReport = {
        sourceId: source.id,
        sourceLabel: source.label,
        outcome,
        title,
        summary: `${source.label} · ${summaryParts.join(' · ')}`,
        changes,
      };
      this.state.lastRefreshAt = nowIso;
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return { report, snapshot };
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
        return { snapshot, reports: [] };
      }
      const reports: RefreshReport[] = [];
      for (const sourceId of sourceIds) {
        const result = await this.refreshOneSource(sourceId, trigger);
        if (result) reports.push(result.report);
      }
      const snapshot = await this.getSnapshot();
      return { snapshot, reports };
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
      return { snapshot: result.snapshot, reports: [result.report] };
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
  /* Batch activation and removal                                             */
  /* ---------------------------------------------------------------------- */

  async setBatchActivation(input: BatchActivationRequest): Promise<BatchActivationResult> {
    this.assertInitialized();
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
    return this.enqueue(async () => {
      const snapshotBefore = this.snapshot;
      if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
      const scopeKey = input.scopeKey;
      if (scopeKey !== SCOPE_GLOBAL && !this.state.workspaces.some((workspace) => workspace.id === scopeKey)) {
        throw new AppError('NOT_FOUND', '所选工作区不存在，可能已被移除。');
      }
      const agents: AgentRuntime[] = [];
      for (const agentId of agentIds) {
        const agent = findAdapter(this.adapters, agentId);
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
              const conflicts = this.conflictRecordsFor(skill.id, agent.id, scopeKey);
              if (conflicts.length > 0) {
                const oldLabels = conflicts.map((record) => this.scopeLabel(record.scopeKey)).join('、');
                pending.push({
                  ...base,
                  skipMessage: `已在${oldLabels}启用 ${agent.name}；同一 Agent 不能同时在全局和工作区启用，请到详情里改为在「${this.scopeLabel(scopeKey)}」启用。`,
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
              ? await this.enableRelation(skill, agent, scopeKey)
              : await this.disableRelation(skill, agent, scopeKey);
            pending.push({ ...base, result });
          } catch (error) {
            pending.push({ ...base, failMessage: errorMessage(error) });
          }
        }
      }
      const snapshot = await this.reconcileInternal();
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
        const scope = this.scopeLabel(scopeKey);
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
      const summary = this.summarizeBatch(results);
      const action = input.enabled ? '启用' : '停用';
      return {
        snapshot,
        results,
        summary,
        message: `批量${action}完成：成功 ${summary.ok} 项，跳过 ${summary.skipped} 项，失败 ${summary.failed} 项。`,
      };
    });
  }

  async removeSkills(input: BatchRemoveSkillsRequest): Promise<BatchRemoveSkillsResult> {
    this.assertInitialized();
    if (!input || !Array.isArray(input.skillIds) || input.skillIds.some((id) => typeof id !== 'string')) {
      throw new AppError('VALIDATION', '移除技能参数不合法。');
    }
    const skillIds = [...new Set(input.skillIds)];
    if (skillIds.length === 0) throw new AppError('VALIDATION', '请至少选择一个技能。');
    return this.enqueue(async () => {
      const snapshotBefore = this.snapshot;
      if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
      const nowIso = isoNow(this.now);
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
          const record = this.state.remoteSkills.find((item) => item.id === skill.id);
          if (!record) {
            push({ outcome: 'skipped', message: '找不到对应的远端技能记录。' });
            continue;
          }
          const hasLocalChanges =
            record.localOverride || record.status === 'drifted' || record.status === 'conflict' || record.status === 'local-retained';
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
            const cleaned = await this.removeActivationRecords((recordItem) => recordItem.skillId === skill.id, {
              removeExistingLinks: false,
            });
            await removeManagedHome(this.libraryDir, record.homePath);
            this.state.remoteSkills = this.state.remoteSkills.filter((item) => item.id !== record.id);
            this.resolveSkillIssues(skill.id, nowIso);
            this.pendingStateDirty = true;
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
          description: string;
          invocation: TrashEntryRecord['invocation'];
          managedKind?: 'local' | 'workspace';
          recordId?: string;
          originPath?: string;
          adoptedOrigin?: 'global';
          keptInGlobal?: boolean;
        }
        const copyViews: SkillCopyView[] =
          skill.copies.length > 0
            ? skill.copies
            : [{ path: skill.homePath, displayPath: skill.homeDisplayPath, managed: skill.placement === 'managed' }];
        const entryId = randomId('trash', 8);
        const plans: RemoveCopyPlan[] = [];
        let prepareError = '';
        for (const [index, copy] of copyViews.entries()) {
          const sourceReal = await fs.realpath(copy.path).catch(() => null);
          if (!sourceReal) {
            prepareError = '技能本体目录不存在，无法移入回收站。';
            break;
          }
          const inspection = await this.inspectPlainDirectory(sourceReal);
          if (inspection.kind !== 'skill' || !inspection.definition) {
            prepareError = '技能目录已不是合法技能，无法移入回收站。';
            break;
          }
          const localRecord = this.state.localSkills.find((item) => samePath(item.homePath, copy.path));
          const workspaceRecord = this.state.managedWorkspaceSkills.find((item) => samePath(item.homePath, copy.path));
          const baseName = `${entryId}--${readableSegment(skill.name, 'skill')}`;
          let trashPath = path.join(this.trashDir, index === 0 ? baseName : `${baseName}--${index + 1}`);
          let bump = index + 1;
          while (await pathExists(trashPath)) {
            bump += 1;
            trashPath = path.join(this.trashDir, `${baseName}--${bump}`);
          }
          const definition = inspection.definition;
          plans.push({
            sourceReal,
            trashPath,
            description: definition.description,
            invocation: {
              modelInvocable: definition.invocation.modelInvocable,
              userInvocable: definition.invocation.userInvocable,
              note: definition.invocation.note,
            },
            ...(localRecord
              ? {
                  managedKind: 'local' as const,
                  recordId: localRecord.id,
                  ...(localRecord.originPath ? { originPath: localRecord.originPath } : {}),
                  ...(localRecord.adoptedOrigin ? { adoptedOrigin: localRecord.adoptedOrigin } : {}),
                  ...(localRecord.keptInGlobal ? { keptInGlobal: true } : {}),
                }
              : workspaceRecord
                ? {
                    managedKind: 'workspace' as const,
                    recordId: workspaceRecord.id,
                    ...(workspaceRecord.originPath ? { originPath: workspaceRecord.originPath } : {}),
                  }
                : {}),
          });
        }
        if (prepareError) {
          push({ outcome: 'failed', message: prepareError });
          continue;
        }
        const movedPlans: RemoveCopyPlan[] = [];
        try {
          await ensureDir(this.trashDir);
          for (const plan of plans) {
            await relocateSkillHome({ sourceDir: plan.sourceReal, targetDir: plan.trashPath });
            movedPlans.push(plan);
          }
        } catch (error) {
          const rollbackFailures = await this.rollbackRelocations(
            movedPlans.map((plan) => ({ sourceDir: plan.trashPath, targetDir: plan.sourceReal })),
          );
          const rollbackNote =
            rollbackFailures.length > 0
              ? `；原目录未能放回（${rollbackFailures.join('；')}），请在技能库确认目录位置后再试`
              : '';
          push({ outcome: 'failed', message: `移除失败：${errorMessage(error)}${rollbackNote}` });
          continue;
        }
        const rollbackMoves = (): Promise<string[]> =>
          this.rollbackRelocations(
            plans.map((plan) => ({ sourceDir: plan.trashPath, targetDir: plan.sourceReal })),
          );
        try {
          await this.removeActivationRecords((recordItem) => recordItem.skillId === skill.id, {
            removeExistingLinks: false,
          });
          const primary = plans[0]!;
          const extraCopies: TrashExtraCopyRecord[] = plans.slice(1).map((plan) => ({
            trashPath: plan.trashPath,
            originalHomePath: plan.sourceReal,
            description: plan.description,
            invocation: plan.invocation,
            ...(plan.managedKind ? { managedKind: plan.managedKind } : {}),
            ...(plan.recordId ? { recordId: plan.recordId } : {}),
            ...(plan.originPath ? { originPath: plan.originPath } : {}),
            ...(plan.adoptedOrigin ? { adoptedOrigin: plan.adoptedOrigin } : {}),
            ...(plan.keptInGlobal ? { keptInGlobal: true } : {}),
          }));
          const entry: TrashEntryRecord = {
            id: entryId,
            skillId: skill.id,
            name: skill.name,
            description: primary.description,
            ownerScope: skill.ownerScope,
            invocation: primary.invocation,
            originalHomePath: primary.sourceReal,
            trashPath: primary.trashPath,
            removedAt: nowIso,
            ...(primary.managedKind ? { managedKind: primary.managedKind } : {}),
            ...(primary.recordId ? { recordId: primary.recordId } : {}),
            ...(primary.originPath ? { originPath: primary.originPath } : {}),
            ...(primary.adoptedOrigin ? { adoptedOrigin: primary.adoptedOrigin } : {}),
            ...(primary.keptInGlobal ? { keptInGlobal: true } : {}),
            ...(extraCopies.length > 0 ? { extraCopies } : {}),
          };
          this.state.trash.push(entry);
          this.state.localSkills = this.state.localSkills.filter(
            (item) => item.id !== skill.id && item.skillId !== skill.id,
          );
          this.state.managedWorkspaceSkills = this.state.managedWorkspaceSkills.filter(
            (item) => item.id !== skill.id && item.skillId !== skill.id,
          );
          this.resolveSkillIssues(skill.id, nowIso);
          this.pendingStateDirty = true;
          const shownTrash = this.display(primary.trashPath);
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
      const snapshot = await this.reconcileInternal();
      const summary = this.summarizeBatch(results);
      return {
        snapshot,
        results,
        summary,
        message: `批量移除完成：成功 ${summary.ok} 项，跳过 ${summary.skipped} 项，失败 ${summary.failed} 项。`,
      };
    });
  }

  async restoreTrashEntry(input: RestoreTrashEntryRequest): Promise<MutationResult> {
    this.assertInitialized();
    if (!input || typeof input.entryId !== 'string' || input.entryId.trim().length === 0) {
      throw new AppError('VALIDATION', '恢复回收站项目参数不合法。');
    }
    return this.enqueue(async () => {
      const snapshotBefore = this.snapshot;
      if (!snapshotBefore) throw new AppError('INTERNAL', '技能服务尚未就绪。');
      const entry = this.state.trash.find((item) => item.id === input.entryId);
      if (!entry) throw new AppError('NOT_FOUND', '回收站里找不到这一项，可能已被恢复或彻底删除。');
      interface RestoreTarget {
        originalHomePath: string;
        trashPath: string;
        description: string;
        invocation: TrashEntryRecord['invocation'];
        managedKind?: 'local' | 'workspace';
        recordId?: string;
        originPath?: string;
        adoptedOrigin?: 'global';
        keptInGlobal?: boolean;
        sourceReal?: string;
      }
      const targets: RestoreTarget[] = [
        {
          originalHomePath: entry.originalHomePath,
          trashPath: entry.trashPath,
          description: entry.description,
          invocation: entry.invocation,
          ...(entry.managedKind ? { managedKind: entry.managedKind } : {}),
          ...(entry.recordId ? { recordId: entry.recordId } : {}),
          ...(entry.originPath ? { originPath: entry.originPath } : {}),
          ...(entry.adoptedOrigin ? { adoptedOrigin: entry.adoptedOrigin } : {}),
          ...(entry.keptInGlobal ? { keptInGlobal: true } : {}),
        },
        ...(entry.extraCopies ?? []).map((copy) => ({
          originalHomePath: copy.originalHomePath,
          trashPath: copy.trashPath,
          description: copy.description,
          invocation: copy.invocation,
          ...(copy.managedKind ? { managedKind: copy.managedKind } : {}),
          ...(copy.recordId ? { recordId: copy.recordId } : {}),
          ...(copy.originPath ? { originPath: copy.originPath } : {}),
          ...(copy.adoptedOrigin ? { adoptedOrigin: copy.adoptedOrigin } : {}),
          ...(copy.keptInGlobal ? { keptInGlobal: true } : {}),
        })),
      ];
      const trashRootReal = await fs.realpath(this.trashDir).catch(() => path.resolve(this.trashDir));
      for (const target of targets) {
        if (!isStrictlyInside(this.trashDir, target.trashPath)) {
          throw new AppError('FS_ERROR', '回收站项目路径不合法，无法恢复。');
        }
        const entryStat = await fs.lstat(target.trashPath).catch(() => null);
        if (!entryStat || !entryStat.isDirectory()) {
          throw new AppError('NOT_FOUND', '回收站里的技能目录已不存在，只能彻底删除这项记录。');
        }
        const sourceReal = await fs.realpath(target.trashPath).catch(() => null);
        if (!sourceReal || !isStrictlyInside(trashRootReal, sourceReal)) {
          throw new AppError('FS_ERROR', '回收站项目目录不在回收站范围内，拒绝恢复。');
        }
        target.sourceReal = sourceReal;
      }
      if (entry.ownerScope !== SCOPE_GLOBAL && !this.state.workspaces.some((item) => item.id === entry.ownerScope)) {
        throw new AppError('CONFLICT', '这项技能所属的工作区已移除，无法恢复到技能库；可以彻底删除。');
      }
      for (const target of targets) {
        const existingTarget = await fs.lstat(target.originalHomePath).catch(() => null);
        if (existingTarget) {
          throw new AppError(
            'CONFLICT',
            `原位置 ${this.display(target.originalHomePath)} 已被占用，请先移走其中的内容后再恢复。`,
          );
        }
      }
      const conflict = snapshotBefore.skills.find(
        (item) => item.name === entry.name && item.ownerScope === entry.ownerScope,
      );
      if (conflict) {
        throw new AppError('CONFLICT', `技能库中已有同名技能「${entry.name}」，请先重命名或移除它后再恢复。`);
      }
      for (const target of targets) {
        const parent = path.dirname(target.originalHomePath);
        const parentStat = await fs.stat(parent).catch(() => null);
        if (!parentStat || !parentStat.isDirectory()) {
          if (isSameOrInside(this.dataDir, target.originalHomePath)) await ensureDir(parent);
          else throw new AppError('CONFLICT', `原目录 ${this.display(parent)} 已不存在，无法恢复；可以彻底删除。`);
        }
      }
      const moved: RestoreTarget[] = [];
      try {
        for (const target of targets) {
          await relocateSkillHome({
            sourceDir: target.sourceReal!,
            targetDir: target.originalHomePath,
          });
          moved.push(target);
        }
      } catch (error) {
        const rollbackFailures = await this.rollbackRelocations(
          moved.map((target) => ({ sourceDir: target.originalHomePath, targetDir: target.sourceReal! })),
        );
        if (rollbackFailures.length > 0) {
          throw new AppError(
            'FS_ERROR',
            `恢复未完成：${errorMessage(error)}；部分目录未能放回回收站（${rollbackFailures.join('；')}），请刷新回收站确认后再试。`,
          );
        }
        throw new AppError('FS_ERROR', `恢复未完成：${errorMessage(error)}`);
      }
      const nowIso = isoNow(this.now);
      for (const target of targets) {
        const restoredReal = await fs.realpath(target.originalHomePath).catch(() => target.originalHomePath);
        const recordId = target.recordId ?? entry.skillId;
        const extra = recordId !== entry.skillId;
        if (target.managedKind === 'local') {
          this.state.localSkills = this.state.localSkills.filter((item) => item.id !== recordId);
          this.state.localSkills.push({
            id: recordId,
            ...(extra ? { skillId: entry.skillId } : {}),
            name: entry.name,
            description: target.description,
            homePath: restoredReal,
            invocation: target.invocation,
            ...(target.adoptedOrigin ? { adoptedOrigin: target.adoptedOrigin } : {}),
            ...(target.originPath ? { originPath: target.originPath } : {}),
            ...(target.keptInGlobal ? { keptInGlobal: true } : {}),
            createdAt: entry.removedAt,
            updatedAt: nowIso,
          });
        } else if (target.managedKind === 'workspace') {
          this.state.managedWorkspaceSkills = this.state.managedWorkspaceSkills.filter((item) => item.id !== recordId);
          this.state.managedWorkspaceSkills.push({
            id: recordId,
            ...(extra ? { skillId: entry.skillId } : {}),
            ownerScope: entry.ownerScope,
            name: entry.name,
            description: target.description,
            homePath: restoredReal,
            ...(target.originPath ? { originPath: target.originPath } : {}),
            invocation: target.invocation,
            createdAt: entry.removedAt,
            updatedAt: nowIso,
          });
        }
        this.state.ignoredLocalSkills = this.state.ignoredLocalSkills.filter(
          (item) => !samePath(item, target.originalHomePath),
        );
      }
      this.state.trash = this.state.trash.filter((item) => item.id !== entry.id);
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      const restoredPaths = targets.map((target) => target.originalHomePath);
      const found = snapshot.skills.find(
        (item) =>
          item.id === entry.skillId ||
          (item.name === entry.name && item.copies.some((copy) => restoredPaths.some((p) => samePath(copy.path, p)))),
      );
      const shown = this.display(restoredPaths[0]!);
      const countNote = targets.length > 1 ? `（共 ${targets.length} 个目录）` : '';
      const message = found
        ? `已把「${entry.name}」恢复到 ${shown}${countNote}，重新纳入技能库；之前的启用关系不会自动恢复。`
        : `已把「${entry.name}」的目录恢复到 ${shown}${countNote}，但当前扫描没有在技能库中发现它；请检查后再重新扫描。`;
      return { snapshot, message };
    });
  }

  async deleteTrashEntry(input: DeleteTrashEntryRequest): Promise<MutationResult> {
    this.assertInitialized();
    if (!input || typeof input.entryId !== 'string' || input.entryId.trim().length === 0) {
      throw new AppError('VALIDATION', '删除回收站项目参数不合法。');
    }
    return this.enqueue(async () => {
      const entry = this.state.trash.find((item) => item.id === input.entryId);
      if (!entry) throw new AppError('NOT_FOUND', '回收站里找不到这一项，可能已被恢复或彻底删除。');
      const trashPaths = [
        entry.trashPath,
        ...(entry.extraCopies?.map((copy) => copy.trashPath) ?? []),
      ];
      const trashRootReal = await fs.realpath(this.trashDir).catch(() => path.resolve(this.trashDir));
      for (const trashPath of trashPaths) {
        if (!isStrictlyInside(this.trashDir, trashPath)) {
          throw new AppError('FS_ERROR', '回收站项目路径不合法，拒绝删除。');
        }
        const stat = await fs.lstat(trashPath).catch(() => null);
        if (stat && !stat.isDirectory()) {
          throw new AppError('FS_ERROR', '回收站项目路径不合法，拒绝删除。');
        }
        if (stat) {
          const entryReal = await fs.realpath(trashPath).catch(() => null);
          if (!entryReal || !isStrictlyInside(trashRootReal, entryReal)) {
            throw new AppError('FS_ERROR', '回收站项目路径不合法，拒绝删除。');
          }
        }
      }
      for (const trashPath of trashPaths) {
        const stat = await fs.lstat(trashPath).catch(() => null);
        if (stat) await removeManagedHome(this.trashDir, trashPath);
      }
      this.state.trash = this.state.trash.filter((item) => item.id !== entry.id);
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return { snapshot, message: `已彻底删除「${entry.name}」的回收站目录，无法恢复。` };
    });
  }

  async emptyTrash(): Promise<MutationResult> {
    this.assertInitialized();
    return this.enqueue(async () => {
      const entries = [...this.state.trash];
      if (entries.length === 0) {
        const snapshot = this.snapshot ?? (await this.reconcileInternal());
        return { snapshot, message: '回收站已经是空的。' };
      }
      const removedIds = new Set<string>();
      const failedIds = new Set<string>();
      const failures: string[] = [];
      for (const entry of entries) {
        const trashPaths = [
          entry.trashPath,
          ...(entry.extraCopies?.map((copy) => copy.trashPath) ?? []),
        ];
        if (trashPaths.some((trashPath) => !isStrictlyInside(this.trashDir, trashPath))) {
          failedIds.add(entry.id);
          failures.push(`${entry.name}：路径不合法`);
          continue;
        }
        try {
          const trashRootReal = await fs.realpath(this.trashDir).catch(() => path.resolve(this.trashDir));
          for (const trashPath of trashPaths) {
            const stat = await fs.lstat(trashPath).catch(() => null);
            if (stat && !stat.isDirectory()) {
              throw new AppError('FS_ERROR', '路径不合法');
            }
            if (stat) {
              const entryReal = await fs.realpath(trashPath).catch(() => null);
              if (!entryReal || !isStrictlyInside(trashRootReal, entryReal)) {
                throw new AppError('FS_ERROR', '路径不合法');
              }
            }
          }
          for (const trashPath of trashPaths) {
            const stat = await fs.lstat(trashPath).catch(() => null);
            if (stat) await removeManagedHome(this.trashDir, trashPath);
          }
          removedIds.add(entry.id);
        } catch (error) {
          failedIds.add(entry.id);
          failures.push(`${entry.name}：${errorMessage(error)}`);
        }
      }
      this.state.trash = this.state.trash.filter((item) => !removedIds.has(item.id));
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return {
        snapshot,
        message:
          failedIds.size === 0
            ? `已清空回收站，彻底删除 ${removedIds.size} 项。`
            : `已彻底删除 ${removedIds.size} 项；${failedIds.size} 项未能删除：${failures.join('；')}`,
      };
    });
  }

  private resolveSkillIssues(skillId: string, nowIso: string): void {
    for (const issue of this.state.issues) {
      if (issue.status !== 'open') continue;
      if (issue.skillId === skillId) {
        issue.status = 'resolved';
        issue.resolvedAt = nowIso;
        issue.updatedAt = nowIso;
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Issue actions                                                            */
  /* ---------------------------------------------------------------------- */

  private async keepLocalForIssue(issue: Issue): Promise<MutationResult> {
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

  private async adoptUpstreamForIssue(issue: Issue): Promise<MutationResult> {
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

  private async retryRefreshForIssue(issue: Issue): Promise<MutationResult> {
    let result: RefreshResult;
    if (issue.sourceId && this.state.sources.some((source) => source.id === issue.sourceId)) {
      result = await this.refreshSource(issue.sourceId, 'manual');
    } else {
      result = await this.refreshAll('manual');
    }
    const failed = result.reports.find(
      (report) => report.outcome === 'failed' || report.changes.some((change) => change.kind === 'failed'),
    );
    if (failed) {
      const detail =
        failed.changes.find((change) => change.kind === 'failed')?.detail ?? failed.summary;
      throw new AppError('GIT_FAILED', `刷新未成功：${detail}`);
    }
    const message =
      result.reports.length === 0
        ? '当前没有远端来源可刷新。'
        : result.reports.length === 1
          ? result.reports[0]!.title
          : `已刷新 ${result.reports.length} 个来源。`;
    return { snapshot: result.snapshot, message };
  }

  private async retryActivationForIssue(issue: Issue): Promise<MutationResult> {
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

  private async forgetActivationForIssue(issue: Issue): Promise<MutationResult> {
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

  private async restoreWorkspaceAdoptionForIssue(issue: Issue): Promise<MutationResult> {
    return this.enqueue(async () => {
      const nowIso = isoNow(this.now);
      const record = issue.skillId
        ? this.state.localSkills.find((item) => item.id === issue.skillId)
        : undefined;
      if (!record) throw new AppError('NOT_FOUND', '找不到这条提示对应的本地技能记录。');
      const candidate = this.findWorkspaceRestoreTarget(record);
      if (!candidate) {
        throw new AppError('CONFLICT', '原位置或激活关系已经变化，无法自动还回；可以先处理相关激活后再试。');
      }
      const real = await fs.realpath(record.homePath).catch(() => null);
      if (!real) throw new AppError('NOT_FOUND', '受管书库里的副本已不存在。');
      const linkStat = await fs.lstat(candidate.target.path).catch(() => null);
      const linkReal = await fs.realpath(candidate.target.path).catch(() => null);
      if (!linkStat?.isSymbolicLink() || !linkReal || !samePath(linkReal, real)) {
        throw new AppError('CONFLICT', '原位置已不是指向该副本的链接，无法自动还回。');
      }
      await restoreAdoptedDirectory({
        libraryDir: this.libraryDir,
        homePath: real,
        originalPath: candidate.target.path,
        platform: this.platform,
      });
      for (const relation of this.state.activations.filter((item) => item.skillId === record.id)) {
        this.resolveIssueByKey(activationIssueKey(record.id, relation.agentId, relation.scopeKey), nowIso);
      }
      this.state.activations = this.state.activations.filter((item) => item.skillId !== record.id);
      this.state.localSkills = this.state.localSkills.filter((item) => item.id !== record.id);
      this.resolveIssueByKey(`workspace-adoption:${record.id}`, nowIso);
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return {
        snapshot,
        message: `已将「${record.name}」还回工作区「${candidate.workspace.name}」；原项目目录恢复为技能本体，全局书库不再包含它。`,
      };
    });
  }

  private async keepWorkspaceAdoptionInGlobal(issue: Issue): Promise<MutationResult> {
    return this.enqueue(async () => {
      const record = issue.skillId
        ? this.state.localSkills.find((item) => item.id === issue.skillId)
        : undefined;
      if (!record) throw new AppError('NOT_FOUND', '找不到这条提示对应的本地技能记录。');
      record.keptInGlobal = true;
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      return {
        snapshot,
        message: `已将「${record.name}」保留在全局书库，不再提示迁移。`,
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
      case 'restore-to-workspace':
        return this.restoreWorkspaceAdoptionForIssue(issue);
      case 'keep-in-global':
        return this.keepWorkspaceAdoptionInGlobal(issue);
      default:
        throw new AppError('VALIDATION', '未知的待处理项操作。');
    }
  }
}
