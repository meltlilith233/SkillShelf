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
  installSource as installSourceWithDeps,
  installSourceSkills as installSourceSkillsWithDeps,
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
import { AppError } from './errors';
import {
  ensureDir,
  removeDirectoryLink,
} from './fs-ops';
import {
  runResolveIssue,
  type IssueActionDeps,
} from './issue-actions/operations';
import { rollbackRelocationPlan, type RelocationStep } from './relocation-sequence';
import {
  activationIssueKey,
  resolveIssueByKey as resolveIssueByKeyInState,
  upsertIssue as upsertIssueInState,
  type IssueInput,
} from './issues';
import { SCOPE_GLOBAL } from './scan/claims';
import { addActivationTarget as addActivationTargetToState, type ActivationTargetParams } from './scan/activation-targets';
import { localDirViews } from './scan/discovery';
import { reconcileInventory } from './scan/reconcile';
import { buildSnapshotView } from './snapshot-view';
import { GitClient } from './git';
import type { ParsedGithubReference } from './github';
import {
  defaultLocalDiscoveryDir,
  displayPath,
  samePath,
} from './paths';
import {
  defaultState,
  loadConfig,
  saveConfig,
  type ActivationRecord,
  type ConfigState,
} from './store';
import {
  runDeleteTrashEntry,
  runEmptyTrash,
  runRestoreTrashEntry,
  type TrashDeps,
} from './trash/operations';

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

  /* ---------------------------------------------------------------------- */
  /* Trash                                                                    */
  /* ---------------------------------------------------------------------- */

  private trashDeps(): TrashDeps {
    return {
      state: this.state,
      trashDir: this.trashDir,
      dataDir: this.dataDir,
      libraryDir: this.libraryDir,
      now: this.now,
      display: (input) => this.display(input),
      enqueue: (operation) => this.enqueue(operation),
      reconcile: () => this.reconcileInternal(),
      currentSnapshot: () => this.snapshot,
      markPendingDirty: () => {
        this.pendingStateDirty = true;
      },
      rollbackRelocations: (moves) => this.rollbackRelocations(moves),
    };
  }

  async restoreTrashEntry(input: RestoreTrashEntryRequest): Promise<MutationResult> {
    this.assertInitialized();
    return runRestoreTrashEntry(this.trashDeps(), input);
  }

  async deleteTrashEntry(input: DeleteTrashEntryRequest): Promise<MutationResult> {
    this.assertInitialized();
    return runDeleteTrashEntry(this.trashDeps(), input);
  }

  async emptyTrash(): Promise<MutationResult> {
    this.assertInitialized();
    return runEmptyTrash(this.trashDeps());
  }

  /* ---------------------------------------------------------------------- */
  /* Issue actions                                                            */
  /* ---------------------------------------------------------------------- */

  private issueActionDeps(): IssueActionDeps {
    return {
      state: this.state,
      libraryDir: this.libraryDir,
      now: this.now,
      enqueue: (operation) => this.enqueue(operation),
      reconcile: () => this.reconcileInternal(),
      runRefreshJob: (job) => this.runRefreshJob(job),
      sourceDeps: () => this.sourceDeps(),
      markPendingDirty: () => {
        this.pendingStateDirty = true;
      },
      resolveIssueByKey: (key, nowIso) => this.resolveIssueByKey(key, nowIso),
    };
  }

  async resolveIssue(input: ResolveIssueRequest): Promise<MutationResult> {
    this.assertInitialized();
    return runResolveIssue(this.issueActionDeps(), input);
  }
}
