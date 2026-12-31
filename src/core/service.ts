import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ActivationRequest,
  ActivationResult,
  AddCustomAgentRequest,
  AddCustomAgentResult,
  AddLocalDirRequest,
  AddWorkspaceRequest,
  AddWorkspaceResult,
  AppInfo,
  BatchActivationRequest,
  BatchActivationResult,
  BatchRemoveSkillsRequest,
  BatchRemoveSkillsResult,
  Bootstrap,
  AdoptSkillRequest,
  AdoptSkillResult,
  InstallSourceRequest,
  InstallSourceResult,
  InstallSourceSkillsRequest,
  Issue,
  MutationResult,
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
  Snapshot,
  SourcePreview,
  SourcePreviewRequest,
  UpdateSettingsRequest,
} from '@shared/contracts';
import {
  buildAdapters,
  toAgentView,
  type AgentRuntime,
} from './adapters';
import {
  runRemoveSkills,
  runSetBatchActivation,
  validateBatchActivationInput,
  validateRemoveSkillsInput,
  type BatchDeps,
} from './batch/operations';
import {
  runAdoptSkill,
  runUndoNativeConversion,
  validateAdoptInput,
  type AdoptionDeps,
  type NativeUndoEntry,
} from './adoption/operations';
import {
  runSetActivation,
  runUndoMovedActivation,
  type ActivationOperationsDeps,
  type UndoEntry,
} from './activation/operations';
import {
  ensureMirror,
  installSource as installSourceWithDeps,
  installSourceSkills as installSourceSkillsWithDeps,
  mirrorDirFor,
  parsedForSource,
  previewSource as previewSourceWithDeps,
  refreshAll as refreshAllWithDeps,
  refreshSource as refreshSourceWithDeps,
  removeSource as removeSourceWithDeps,
  type SourceDeps,
} from './sources/operations';
import {
  runAddCustomAgent,
  runAddLocalDir,
  runAddWorkspace,
  runRemoveCustomAgent,
  runRemoveLocalDir,
  runRemoveWorkspace,
  runUpdateSettings,
  type WorkspaceDeps,
} from './workspace/operations';
import { AppError, errorMessage } from './errors';
import {
  ensureDir,
  pathExists,
  publishSkillHome,
  removeDirectoryLink,
  removeManagedHome,
} from './fs-ops';
import { applyRelocationPlan, rollbackRelocationPlan, type RelocationStep } from './relocation-sequence';
import {
  activationIssueKey,
  resolveIssueByKey as resolveIssueByKeyInState,
  skillIssueKey,
  sourceIssueKey,
  upsertIssue as upsertIssueInState,
  type IssueInput,
} from './issues';
import { SCOPE_GLOBAL } from './scan/claims';
import { addActivationTarget as addActivationTargetToState, type ActivationTargetParams } from './scan/activation-targets';
import { localDirViews } from './scan/discovery';
import { inspectPlainDirectory } from './scan/inspection';
import { reconcileInventory } from './scan/reconcile';
import { buildSnapshotView } from './snapshot-view';
import { GitClient } from './git';
import type { ParsedGithubReference } from './github';
import {
  defaultLocalDiscoveryDir,
  displayPath,
  isSameOrInside,
  isStrictlyInside,
  localSkillId,
  samePath,
  workspaceSkillId,
} from './paths';
import {
  buildManifestFromDirectory,
  type Manifest,
  type SkillDefinition,
} from './skills';
import {
  defaultState,
  loadConfig,
  saveConfig,
  type ActivationRecord,
  type ConfigState,
} from './store';
import {
  inspectUpstreamSkill,
  loadUpstreamSkillContents,
  UpstreamSkillError,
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

function isoNow(now: () => Date): string {
  return now().toISOString();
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
  private pendingStateDirty = false;
  private readonly listeners = new Set<(snapshot: Snapshot) => void>();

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
    moves: RelocationStep[],
  ): Promise<string[]> {
    const forward = moves.map((move) => ({ sourceDir: move.targetDir, targetDir: move.sourceDir }));
    return rollbackRelocationPlan(forward, (step) => `${this.display(step.targetDir)} 无法移到 ${this.display(step.sourceDir)}`);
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

  private addActivationTarget(params: ActivationTargetParams): boolean {
    return addActivationTargetToState(this.state, params);
  }

  private upsertIssue(input: IssueInput, nowIso: string): boolean {
    const changed = upsertIssueInState(this.state, input, nowIso);
    if (changed) this.pendingStateDirty = true;
    return changed;
  }

  private resolveIssueByKey(key: string, nowIso: string): boolean {
    const changed = resolveIssueByKeyInState(this.state, key, nowIso);
    if (changed) this.pendingStateDirty = true;
    return changed;
  }

  private async reconcileInternal(): Promise<Snapshot> {
    const nowIso = isoNow(this.now);
    const pendingDirty = this.pendingStateDirty;
    this.pendingStateDirty = false;

    const adapters = await buildAdapters(this.state, this.homeDir);
    this.adapters = adapters;
    const workspaces = this.state.workspaces;
    const outcome = await reconcileInventory({
      state: this.state,
      adapters,
      workspaces,
      dataDir: this.dataDir,
      defaultLocalDir: this.defaultLocalDir,
      nowIso,
      pendingDirty,
      display: (input) => this.display(input),
      scopeLabel: (scopeKey) => this.scopeLabel(scopeKey),
      agentName: (agentId) => this.agentName(agentId),
    });

    if (outcome.dirty) {
      await saveConfig(this.dataDir, this.state);
    }
    this.pendingStateDirty = false;

    const localDirs = await localDirViews(this.state, this.defaultLocalDir, (input) => this.display(input));
    const snapshot = buildSnapshotView({
      revision: this.revision,
      scannedAt: nowIso,
      claims: outcome.claims,
      state: this.state,
      workspaces,
      agents: adapters.map(toAgentView),
      activations: outcome.activations,
      effective: outcome.effective,
      localDirs,
      existingSkills: this.snapshot?.skills ?? [],
      display: (input) => this.display(input),
      managedWorkspaceHomePath: (workspaceId, name) => this.managedWorkspaceHomePath(workspaceId, name),
    });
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

  private activationDeps(): ActivationOperationsDeps {
    return {
      state: this.state,
      adapters: this.adapters,
      platform: this.platform,
      now: this.now,
      snapshot: this.snapshot,
      undoEntries: this.undoEntries,
      display: (input) => this.display(input),
      scopeLabel: (scopeKey) => this.scopeLabel(scopeKey),
      markPendingDirty: () => {
        this.pendingStateDirty = true;
      },
      upsertIssue: (input, nowIso) => this.upsertIssue(input, nowIso),
      resolveIssueByKey: (key, nowIso) => this.resolveIssueByKey(key, nowIso),
      addActivationTarget: (params) => this.addActivationTarget(params),
      reconcile: () => this.reconcileInternal(),
    };
  }

  private adoptionDeps(): AdoptionDeps {
    return {
      state: this.state,
      adapters: this.adapters,
      platform: this.platform,
      now: this.now,
      snapshot: this.snapshot,
      nativeUndoEntries: this.nativeUndoEntries,
      libraryDir: this.libraryDir,
      display: (input) => this.display(input),
      scopeLabel: (scopeKey) => this.scopeLabel(scopeKey),
      agentName: (agentId) => this.agentName(agentId),
      markPendingDirty: () => {
        this.pendingStateDirty = true;
      },
      upsertIssue: (input, nowIso) => this.upsertIssue(input, nowIso),
      resolveIssueByKey: (key, nowIso) => this.resolveIssueByKey(key, nowIso),
      addActivationTarget: (params) => this.addActivationTarget(params),
      primaryManagedPath: (ownerScope, name) => this.primaryManagedPath(ownerScope, name),
      reconcile: () => this.reconcileInternal(),
      rollbackRelocations: (moves) => this.rollbackRelocations(moves),
    };
  }

  async setActivation(input: ActivationRequest): Promise<ActivationResult> {
    this.assertInitialized();
    return this.setActivationInternal(input, { recordUndo: true });
  }

  private async setActivationInternal(
    input: ActivationRequest,
    options: { recordUndo: boolean },
  ): Promise<ActivationResult> {
    return this.enqueue(() => runSetActivation(this.activationDeps(), input, options));
  }

  private async undoMovedActivation(entry: UndoEntry): Promise<ActivationResult> {
    return this.enqueue(() => runUndoMovedActivation(this.activationDeps(), entry));
  }

  async undo(input: { undoToken: string }): Promise<ActivationResult> {
    this.assertInitialized();
    if (!input || typeof input.undoToken !== 'string') {
      throw new AppError('UNDO_EXPIRED', '撤销信息无效。');
    }
    const nativeEntry = this.nativeUndoEntries.get(input.undoToken);
    if (nativeEntry) {
      this.nativeUndoEntries.delete(input.undoToken);
      return this.enqueue(() => runUndoNativeConversion(this.adoptionDeps(), nativeEntry));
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

  /**
   * Take an in-place copy under management. Moving the directory the clicked
   * Agent reads into the managed library makes its visibility link-based; any
   * other Agent that reads the same directory loses native visibility too.
   */
  async adoptSkill(input: AdoptSkillRequest): Promise<AdoptSkillResult> {
    this.assertInitialized();
    validateAdoptInput(input);
    return this.enqueue(() => runAdoptSkill(this.adoptionDeps(), input));
  }

  /* ---------------------------------------------------------------------- */
  /* Workspaces, local discovery, custom Agents and settings                 */
  /* ---------------------------------------------------------------------- */

  private workspaceDeps(): WorkspaceDeps {
    return {
      state: this.state,
      homeDir: this.homeDir,
      dataDir: this.dataDir,
      defaultLocalDir: this.defaultLocalDir,
      now: this.now,
      enqueue: (operation) => this.enqueue(operation),
      reconcile: () => this.reconcileInternal(),
      markPendingDirty: () => {
        this.pendingStateDirty = true;
      },
      display: (input) => this.display(input),
      removeActivationRecords: (predicate, options) => this.removeActivationRecords(predicate, options),
    };
  }

  async addWorkspace(input: AddWorkspaceRequest): Promise<AddWorkspaceResult> {
    this.assertInitialized();
    return runAddWorkspace(this.workspaceDeps(), input);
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
    return runRemoveWorkspace(this.workspaceDeps(), input);
  }

  async addLocalDir(input: AddLocalDirRequest): Promise<MutationResult> {
    this.assertInitialized();
    return runAddLocalDir(this.workspaceDeps(), input);
  }

  async removeLocalDir(input: RemoveLocalDirRequest): Promise<MutationResult> {
    this.assertInitialized();
    return runRemoveLocalDir(this.workspaceDeps(), input);
  }

  async addCustomAgent(input: AddCustomAgentRequest): Promise<AddCustomAgentResult> {
    this.assertInitialized();
    return runAddCustomAgent(this.workspaceDeps(), input);
  }

  async removeCustomAgent(input: RemoveCustomAgentRequest): Promise<RemoveCustomAgentResult> {
    this.assertInitialized();
    return runRemoveCustomAgent(this.workspaceDeps(), input);
  }

  async updateSettings(input: UpdateSettingsRequest): Promise<MutationResult> {
    this.assertInitialized();
    return runUpdateSettings(this.workspaceDeps(), input);
  }

  /* ---------------------------------------------------------------------- */
  /* Remote sources: preview, install, refresh, remove                       */
  /* ---------------------------------------------------------------------- */

  private async runRefreshJob<T>(job: () => Promise<T>): Promise<T> {
    const run = this.refreshChain.then(job, job);
    this.refreshChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private refreshChain: Promise<unknown> = Promise.resolve();

  private sourceDeps(): SourceDeps {
    return {
      state: this.state,
      git: this.git,
      resolveRemoteUrl: this.resolveRemoteUrl,
      mirrorLocks: this.mirrorLocks,
      libraryDir: this.libraryDir,
      gitCacheDir: this.gitCacheDir,
      now: this.now,
      enqueue: (operation) => this.enqueue(operation),
      reconcile: () => this.reconcileInternal(),
      currentSnapshot: () => this.snapshot,
      getSnapshot: () => this.getSnapshot(),
      scan: () => this.scan(),
      runRefreshJob: (job) => this.runRefreshJob(job),
      markPendingDirty: () => {
        this.pendingStateDirty = true;
      },
      upsertIssue: (input, nowIso) => this.upsertIssue(input, nowIso),
      resolveIssueByKey: (key, nowIso) => this.resolveIssueByKey(key, nowIso),
      removeActivationRecords: (predicate, options) => this.removeActivationRecords(predicate, options),
    };
  }

  async previewSource(input: SourcePreviewRequest): Promise<SourcePreview> {
    this.assertInitialized();
    return previewSourceWithDeps(this.sourceDeps(), input);
  }

  async installSource(input: InstallSourceRequest): Promise<InstallSourceResult> {
    this.assertInitialized();
    return installSourceWithDeps(this.sourceDeps(), input);
  }

  async installSourceSkills(input: InstallSourceSkillsRequest): Promise<InstallSourceResult> {
    this.assertInitialized();
    return installSourceSkillsWithDeps(this.sourceDeps(), input);
  }

  async refreshAll(trigger: RefreshTrigger = 'manual'): Promise<RefreshResult> {
    this.assertInitialized();
    return refreshAllWithDeps(this.sourceDeps(), trigger);
  }

  async refreshSource(sourceId: string, trigger: RefreshTrigger = 'manual'): Promise<RefreshResult> {
    this.assertInitialized();
    return refreshSourceWithDeps(this.sourceDeps(), sourceId, trigger);
  }

  async removeSource(input: RemoveSourceRequest): Promise<MutationResult> {
    this.assertInitialized();
    return removeSourceWithDeps(this.sourceDeps(), input);
  }

  /* ---------------------------------------------------------------------- */
  /* Batch activation and removal                                             */
  /* ---------------------------------------------------------------------- */

  private batchDeps(): BatchDeps {
    return {
      state: this.state,
      adapters: this.adapters,
      platform: this.platform,
      now: this.now,
      snapshot: this.snapshot,
      trashDir: this.trashDir,
      libraryDir: this.libraryDir,
      display: (input) => this.display(input),
      scopeLabel: (scopeKey) => this.scopeLabel(scopeKey),
      markPendingDirty: () => {
        this.pendingStateDirty = true;
      },
      upsertIssue: (input, nowIso) => this.upsertIssue(input, nowIso),
      resolveIssueByKey: (key, nowIso) => this.resolveIssueByKey(key, nowIso),
      addActivationTarget: (params) => this.addActivationTarget(params),
      reconcile: () => this.reconcileInternal(),
      rollbackRelocations: (moves) => this.rollbackRelocations(moves),
      removeActivationRecords: (predicate, options) => this.removeActivationRecords(predicate, options),
    };
  }

  async setBatchActivation(input: BatchActivationRequest): Promise<BatchActivationResult> {
    this.assertInitialized();
    validateBatchActivationInput(input);
    return this.enqueue(() => runSetBatchActivation(this.batchDeps(), input));
  }

  async removeSkills(input: BatchRemoveSkillsRequest): Promise<BatchRemoveSkillsResult> {
    this.assertInitialized();
    validateRemoveSkillsInput(input);
    return this.enqueue(() => runRemoveSkills(this.batchDeps(), input));
  }

  private restoredManagedLocation(
    real: string,
  ): { kind: 'local'; ownerScope: string } | { kind: 'workspace'; ownerScope: string } | null {
    if (isStrictlyInside(path.join(this.libraryDir, 'local'), real)) {
      return { kind: 'local', ownerScope: SCOPE_GLOBAL };
    }
    const workspaceRoot = path.join(this.libraryDir, 'workspaces');
    if (isStrictlyInside(workspaceRoot, real)) {
      const rel = path.relative(workspaceRoot, real).split(path.sep);
      if (rel.length >= 2 && rel[0]) return { kind: 'workspace', ownerScope: rel[0] };
    }
    return null;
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
        sourceReal?: string;
      }
      const targets: RestoreTarget[] = [
        { originalHomePath: entry.originalHomePath, trashPath: entry.trashPath },
        ...(entry.extraCopies ?? []).map((copy) => ({
          originalHomePath: copy.originalHomePath,
          trashPath: copy.trashPath,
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
      const relocation = await applyRelocationPlan(
        targets.map((target) => ({ sourceDir: target.sourceReal!, targetDir: target.originalHomePath })),
      );
      const moved: RestoreTarget[] = targets.slice(0, relocation.completed.length);
      if (relocation.failure) {
        const error = relocation.failure.error;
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
      for (const [index, target] of targets.entries()) {
        const restoredReal = await fs.realpath(target.originalHomePath).catch(() => target.originalHomePath);
        const managed = this.restoredManagedLocation(restoredReal);
        if (!managed) continue;
        const inspection = await inspectPlainDirectory(restoredReal);
        if (inspection.kind !== 'skill' || !inspection.definition) continue;
        const definition = inspection.definition;
        const invocation = {
          modelInvocable: definition.invocation.modelInvocable,
          userInvocable: definition.invocation.userInvocable,
          note: definition.invocation.note,
        };
        const primary = index === 0 && managed.ownerScope === entry.ownerScope;
        if (managed.kind === 'local') {
          const naturalId = localSkillId(restoredReal);
          const recordId = primary ? entry.skillId : naturalId;
          this.state.localSkills = this.state.localSkills.filter(
            (item) => item.id !== recordId && !samePath(item.homePath, restoredReal),
          );
          this.state.localSkills.push({
            id: recordId,
            ...(primary ? {} : { skillId: entry.skillId }),
            name: definition.name,
            description: definition.description,
            homePath: restoredReal,
            invocation,
            createdAt: entry.removedAt,
            updatedAt: nowIso,
          });
        } else {
          const naturalId = workspaceSkillId(managed.ownerScope, restoredReal);
          const recordId = primary ? entry.skillId : naturalId;
          this.state.managedWorkspaceSkills = this.state.managedWorkspaceSkills.filter(
            (item) => item.id !== recordId && !samePath(item.homePath, restoredReal),
          );
          this.state.managedWorkspaceSkills.push({
            id: recordId,
            ...(primary ? {} : { skillId: entry.skillId }),
            ownerScope: managed.ownerScope,
            name: definition.name,
            description: definition.description,
            homePath: restoredReal,
            invocation,
            createdAt: entry.removedAt,
            updatedAt: nowIso,
          });
        }
      }
      this.state.trash = this.state.trash.filter((item) => item.id !== entry.id);
      this.pendingStateDirty = true;
      const snapshot = await this.reconcileInternal();
      const restoredPaths = targets.map((target) => target.originalHomePath);
      const found = snapshot.skills.find(
        (item) =>
          item.name === entry.name &&
          item.copies.some((copy) => restoredPaths.some((p) => samePath(copy.path, p))),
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
    const deps = this.sourceDeps();
    const parsed = parsedForSource(source0);
    const mirrorDir = mirrorDirFor(deps, parsed);
    let fetchError: unknown = null;
    try {
      await ensureMirror(deps, parsed);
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
      case 'keep-local':
        return this.keepLocalForIssue(issue);
      case 'adopt-upstream':
        return this.runRefreshJob(() => this.adoptUpstreamForIssue(issue));
      default:
        throw new AppError('VALIDATION', '未知的待处理项操作。');
    }
  }
}
