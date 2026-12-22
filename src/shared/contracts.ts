/**
 * Shared contract between the Electron main process, preload bridge and renderer.
 *
 * This module must stay free of Node.js and Electron imports so that it can be
 * consumed by both sides of the context bridge.
 */

export type Platform = 'win32' | 'darwin' | 'linux';
export type ThemeSetting = 'system' | 'light' | 'dark';
export type Origin = 'remote' | 'local';
export type VerificationLevel = 'verified' | 'convention' | 'unverified';

export type ErrorCode =
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'UNDO_EXPIRED'
  | 'LOCAL_CHANGES_PRESENT'
  | 'GIT_NOT_FOUND'
  | 'GIT_AUTH'
  | 'GIT_NETWORK'
  | 'GIT_INVALID_REF'
  | 'GIT_FAILED'
  | 'FS_ERROR'
  | 'INTERNAL';

export interface IpcError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type IpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: IpcError };

/* -------------------------------------------------------------------------- */
/* Workspaces, agents and settings                                            */
/* -------------------------------------------------------------------------- */

export interface Workspace {
  id: string;
  name: string;
  path: string;
  displayPath: string;
  createdAt: string;
}

export interface RootInfo {
  /** Short human label, e.g. "用户级主根目录". */
  label: string;
  /** Portable display form, e.g. "~/.claude/skills" or "<workspace>/.claude/skills". */
  template: string;
  /** Lower rank wins when an Agent reads several roots. */
  rank: number;
  /** Whether SkillShelf materializes activations into this root. */
  materialize: boolean;
}

export interface AgentView {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  /** Built-in agents are targetable only when detected; custom agents are always targetable. */
  detected: boolean;
  verification: VerificationLevel;
  effectiveWhen: string;
  materialization: 'junction' | 'symlink';
  globalRoots: RootInfo[];
  projectRoots: RootInfo[];
  custom?: {
    globalDir: string;
    projectSubdir: string;
  };
}

export interface SettingsView {
  refreshIntervalMinutes: number;
  closeToTray: boolean;
  theme: ThemeSetting;
}

export interface LocalDirView {
  path: string;
  displayPath: string;
  isDefault: boolean;
  exists: boolean;
}

/* -------------------------------------------------------------------------- */
/* Skills                                                                      */
/* -------------------------------------------------------------------------- */

export type SkillStatus =
  | 'ready'
  | 'drifted'
  | 'conflict'
  | 'update-failed'
  | 'upstream-removed'
  | 'local-retained';

export interface InvocationPolicyView {
  /** Invocation policy is metadata only; it is never changed by SkillShelf. */
  readOnly: true;
  modelInvocable: boolean | null;
  userInvocable: boolean | null;
  note: string;
}

export interface RemoteInfo {
  sourceId: string;
  label: string;
  refLabel: string;
  subPath: string | null;
  /** Repository-relative path of this skill, e.g. `skills/engineering/implement`. */
  pathInSource: string;
  commit: string;
  commitShort: string;
}

export interface DuplicatePath {
  path: string;
  displayPath: string;
}

export type SkillPlacement = 'in-place' | 'managed';

/**
 * One physical skill directory belonging to a skill row. A workspace skill can
 * have several same-name directories in different Agent roots; every directory
 * is a real body read by the Agents that scan it.
 */
export interface SkillCopyView {
  path: string;
  displayPath: string;
  /** True when this directory lives in SkillShelf's managed library. */
  managed: boolean;
  /** Original directory a managed copy was moved out of. */
  originPath?: string;
  originDisplayPath?: string;
}

export interface SkillView {
  id: string;
  name: string;
  description: string;
  origin: Origin;
  /**
   * Owner scope of the skill (`global` or the workspace that owns its files).
   * Activation scopes are independent of ownership and are derived from
   * `Snapshot.activations`.
   */
  ownerScope: ScopeKey;
  /** `in-place`: discovered where it sits, nothing was moved or linked. `managed`: stored in SkillShelf's library. */
  placement: SkillPlacement;
  homePath: string;
  homeDisplayPath: string;
  /**
   * Legacy workspace-home marker kept for compatibility with older managed
   * workspace records.
   */
  managedHome?: boolean;
  /**
   * Workspace skills only: where the managed Home lives (or would live after
   * native adoption), under the app data library namespace for the workspace.
   */
  managedHomePath?: string;
  managedHomeDisplayPath?: string;
  remote?: RemoteInfo;
  status: SkillStatus;
  statusLabel: string;
  statusDetail?: string;
  updatedAt: string;
  invocation: InvocationPolicyView;
  /** Every physical directory of this skill, primary copy first. */
  copies: SkillCopyView[];
  /** Non-skill entries with the same name (e.g. links pointing elsewhere). */
  duplicates: DuplicatePath[];
}

/* -------------------------------------------------------------------------- */
/* Activation and effective state                                              */
/* -------------------------------------------------------------------------- */

/** `'global'` or a workspace id. */
export type ScopeKey = string;

export type ActivationHealth = 'active' | 'partial' | 'broken' | 'blocked';
export type ActivationTargetStatus = 'active' | 'missing' | 'blocked';

export interface ActivationTargetView {
  path: string;
  displayPath: string;
  rootPath: string;
  rootLabel: string;
  rootScope: 'global' | 'workspace';
  workspaceId: string | null;
  createdBy: 'app' | 'existing';
  status: ActivationTargetStatus;
  message?: string;
}

/**
 * One verified activation relation: (skill × agent × scope). Multiple physical
 * targets are possible when pre-existing links were discovered in multi-root
 * Agents such as DSH.
 */
export interface ActivationView {
  id: string;
  skillId: string;
  agentId: string;
  scopeKey: ScopeKey;
  status: ActivationHealth;
  message: string;
  targets: ActivationTargetView[];
  createdAt: string;
}

export type PresenceKind =
  | 'projection'
  | 'native'
  | 'unmanaged-skill'
  | 'blocker'
  | 'broken-link';

export interface EffectivePresence {
  kind: PresenceKind;
  path: string;
  displayPath: string;
  rootPath: string;
  rootTemplate: string;
  rootLabel: string;
  rootScope: 'global' | 'workspace';
  workspaceId: string | null;
  rank: number;
  matchesHome: boolean;
  /** Path of the skill copy this presence resolves to (set when matchesHome). */
  matchedCopyPath?: string;
  occupantName?: string;
  detail?: string;
}

export type EffectiveStatus =
  | 'available'
  | 'shadowed'
  | 'blocked'
  | 'inconsistent'
  | 'not-visible';

export type EffectiveVia = 'global' | 'workspace' | 'native' | 'other' | 'none';

/**
 * Evaluated for a context: `scopeKey === 'global'` reads only user-level roots;
 * a workspace context reads that workspace's project roots followed by global
 * roots, in each Agent's declared rank order.
 */
export interface EffectiveCell {
  visible: boolean;
  status: EffectiveStatus;
  via: EffectiveVia;
  winner?: EffectivePresence;
  shadowedBy?: EffectivePresence;
  presences: EffectivePresence[];
  note: string;
}

export type EffectiveIndex = Record<
  string,
  Record<string, Record<string, EffectiveCell>>
>;

export type ActivationOutcome =
  | 'active'
  | 'inactive'
  | 'partial'
  | 'broken'
  | 'blocked';

export interface ActivationRequest {
  skillId: string;
  agentId: string;
  scopeKey: ScopeKey;
  enabled: boolean;
  /**
   * When enabling would put the same (skill × Agent) in both global and a
   * workspace, confirm the one-step move: disable the conflicting scope(s)
   * and enable this one. Without it the backend rejects with `CONFLICT`.
   */
  replaceConflicts?: boolean;
}

export interface ActivationScopeStateView {
  scopeKey: ScopeKey;
  scopeLabel: string;
  /** True when the returned snapshot confirms the Agent can actually use the skill here. */
  active: boolean;
}

export interface ActivationRestoreScopeView {
  scopeKey: ScopeKey;
  scopeLabel: string;
  /** True only after a fresh reconciliation confirms the old scope is active again. */
  restored: boolean;
  message?: string;
}

export interface ActivationRecoveryView {
  skillId: string;
  skillName: string;
  agentId: string;
  agentName: string;
  targetScopeKey: ScopeKey;
  targetScopeLabel: string;
  oldScopes: ActivationRestoreScopeView[];
  allRestored: boolean;
  /** Reconciled state of the target scope and every old scope. */
  states: ActivationScopeStateView[];
  /** Set while retrying the restore can still help. */
  retryToken?: string;
}

export interface RetryActivationRecoveryRequest {
  retryToken: string;
}

export interface ActivationResult {
  verified: boolean;
  outcome: ActivationOutcome;
  message: string;
  snapshot: Snapshot;
  undoToken?: string;
  /** Present when a cross-scope move had to restore the scopes it moved away from. */
  recovery?: ActivationRecoveryView;
}

export interface UndoRequest {
  undoToken: string;
}

/**
 * Stop native visibility of a workspace skill for one Agent by moving its Home
 * into SkillShelf's managed library, then repointing existing projections.
 */
export interface ConvertNativeSkillRequest {
  skillId: string;
  agentId: string;
  scopeKey: ScopeKey;
}

export interface ConvertedProjectionView {
  agentId: string;
  agentName: string;
  path: string;
  displayPath: string;
}

export interface ConvertNativeSkillResult extends ActivationResult {
  originPath: string;
  originDisplayPath: string;
  managedHomePath: string;
  managedHomeDisplayPath: string;
  movedProjections: ConvertedProjectionView[];
}

export type BatchItemOutcome = 'ok' | 'skipped' | 'failed';

export interface AdoptEnableOptions {
  agentId: string;
  scopeKey: ScopeKey;
  replaceConflicts?: boolean;
  /** Keep other Agents that directly read the moved directory visible in the skill's owner scope. Default true. */
  keepOtherReaders?: boolean;
}

export interface AgentScopeReferenceView {
  agentId: string;
  agentName: string;
  scopeKey: ScopeKey;
  scopeLabel: string;
}

export interface AdoptEnableResultView {
  agentId: string;
  agentName: string;
  scopeKey: ScopeKey;
  scopeLabel: string;
  movedFromScopes: Array<{ scopeKey: ScopeKey; scopeLabel: string }>;
  retainedAgents: AgentScopeReferenceView[];
  lostAgents: AgentScopeReferenceView[];
}

/**
 * Take an in-place skill under management: move its Home into SkillShelf's
 * library so its visibility becomes link-controlled and it can be enabled in
 * any scope. With `agentId`, also turn that Agent off after adoption (the
 * "停用" action on a native Agent). With `enable`, adopt and enable for one
 * Agent and scope as one atomic operation, retaining other readers by default.
 */
export interface AdoptSkillRequest {
  skillId: string;
  agentId?: string;
  enable?: AdoptEnableOptions;
}

export interface StoppedAgentView {
  agentId: string;
  agentName: string;
}

export interface AdoptSkillResult extends ActivationResult {
  originPath: string;
  originDisplayPath: string;
  managedHomePath: string;
  managedHomeDisplayPath: string;
  /** Directories of this skill that were taken under management by this call. */
  adoptedCopies: Array<{
    originPath: string;
    originDisplayPath: string;
    managedHomePath: string;
    managedHomeDisplayPath: string;
  }>;
  movedProjections: ConvertedProjectionView[];
  /** Agents that lost native visibility because the directory they read was moved. */
  stoppedAgents: StoppedAgentView[];
  /** Set for the combined adopt-and-enable operation. */
  enable?: AdoptEnableResultView;
}

export interface BatchSummary {
  ok: number;
  skipped: number;
  failed: number;
}

export interface BatchActivationRequest {
  skillIds: string[];
  agentIds: string[];
  scopeKey: ScopeKey;
  enabled: boolean;
}

export interface BatchActivationItem {
  skillId: string;
  skillName: string;
  agentId: string;
  agentName: string;
  outcome: BatchItemOutcome;
  verified: boolean;
  message: string;
}

export interface BatchActivationResult {
  snapshot: Snapshot;
  results: BatchActivationItem[];
  summary: BatchSummary;
  message: string;
}

export interface BatchRemoveSkillsRequest {
  skillIds: string[];
  /** Required to remove remote skills that contain local changes. */
  includeLocalChanges?: boolean;
}

export interface BatchRemoveItem {
  skillId: string;
  skillName: string;
  outcome: BatchItemOutcome;
  /** Set for local skills whose directory was moved into the recycle bin. */
  trashId?: string;
  trashPath?: string;
  trashDisplayPath?: string;
  message: string;
}

/** One local skill directory waiting in the recycle bin. */
export interface TrashExtraCopyView {
  originalHomePath: string;
  originalHomeDisplayPath: string;
  trashPath: string;
  trashDisplayPath: string;
}

export interface TrashEntryView {
  id: string;
  skillId: string;
  name: string;
  description: string;
  ownerScope: ScopeKey;
  ownerScopeLabel: string;
  /** Original location the directory is restored to. */
  originalHomePath: string;
  originalHomeDisplayPath: string;
  /** Current location inside the application data trash folder. */
  trashPath: string;
  trashDisplayPath: string;
  removedAt: string;
  /** Further directories of the same skill when it had more than one copy. */
  extraCopies?: TrashExtraCopyView[];
}

export interface RestoreTrashEntryRequest {
  entryId: string;
}

export interface DeleteTrashEntryRequest {
  entryId: string;
}

export interface BatchRemoveSkillsResult {
  snapshot: Snapshot;
  results: BatchRemoveItem[];
  summary: BatchSummary;
  message: string;
}

/* -------------------------------------------------------------------------- */
/* Remote sources                                                              */
/* -------------------------------------------------------------------------- */

export interface SourcePreviewRequest {
  /** GitHub URL, owner/repo, or a /tree/<ref>/<subpath> URL. */
  reference: string;
  /** Optional explicit ref; overrides the ref inferred from a tree URL. */
  ref?: string;
  /** Optional explicit subdirectory; overrides the subpath inferred from a tree URL. */
  subPath?: string;
}

export interface SourceCandidate {
  name: string;
  description: string;
  pathInSource: string;
  skillFile: string;
  alreadyInstalled: boolean;
  installable: boolean;
  reason?: string;
}

/** One row of a source repository's complete skill catalog, as shown in the source catalog browser. */
export interface SourceCatalogSkill {
  name: string;
  description: string;
  pathInSource: string;
  skillFile: string;
  /** installed: in the shelf; available: can be added; blocked: name conflicts with an unrelated shelf skill. */
  state: 'installed' | 'available' | 'blocked';
  reason?: string;
}

export interface SourcePreview {
  reference: string;
  repositoryLabel: string;
  repoUrl: string;
  resolvedRef: string;
  refLabel: string;
  subPath: string | null;
  commit: string;
  commitShort: string;
  candidates: SourceCandidate[];
  warnings: string[];
  existingSourceId?: string;
}

export interface InstallSourceRequest extends SourcePreviewRequest {
  selectedNames: string[];
  /** Optional commit pinned from a preview. */
  commit?: string;
}

export interface InstallSourceResult {
  snapshot: Snapshot;
  sourceId: string;
  installedNames: string[];
  message: string;
}

export interface InstallSourceSkillsRequest {
  sourceId: string;
  selectedNames: string[];
}

export interface RemoveSourceRequest {
  sourceId: string;
  /** Required when any installed skill contains local changes. */
  force?: boolean;
}

export type SourceLastStatus = 'ok' | 'attention' | 'failed' | 'never';

export interface SourceView {
  id: string;
  label: string;
  repoUrl: string;
  refLabel: string;
  subPath: string | null;
  resolvedRef: string;
  lastCommit?: string;
  lastCommitShort?: string;
  installedSkillNames: string[];
  /** Complete repository catalog with each skill's shelf state. */
  skills: SourceCatalogSkill[];
  lastCheckedAt?: string;
  lastRefreshedAt?: string;
  lastStatus: SourceLastStatus;
  lastError?: string;
  uninstalledUpstreamCount: number;
}

/* -------------------------------------------------------------------------- */
/* Refresh reports and issues                                                  */
/* -------------------------------------------------------------------------- */

export type RefreshTrigger = 'startup' | 'schedule' | 'manual';
export type RefreshOutcome = 'updated' | 'up-to-date' | 'attention' | 'failed';

export type RefreshChangeKind =
  | 'updated'
  | 'removed'
  | 'kept'
  | 'failed'
  | 'skipped'
  | 'new-upstream'
  | 'no-change';

export interface RefreshChange {
  kind: RefreshChangeKind;
  skillName?: string;
  detail: string;
}

/** One-off summary of a single source refresh; never persisted. */
export interface RefreshReport {
  sourceId: string;
  sourceLabel: string;
  outcome: RefreshOutcome;
  title: string;
  summary: string;
  changes: RefreshChange[];
}

export interface RefreshResult {
  snapshot: Snapshot;
  reports: RefreshReport[];
}

export type IssueKind =
  | 'drift'
  | 'conflict'
  | 'update-failed'
  | 'source-failed'
  | 'upstream-removed'
  | 'activation-broken'
  | 'activation-blocked'
  | 'workspace-adoption';

export type IssueSeverity = 'warning' | 'error' | 'info';

export type IssueActionId =
  | 'keep-local'
  | 'adopt-upstream'
  | 'retry-refresh'
  | 'acknowledge'
  | 'retry-activation'
  | 'forget-activation'
  | 'restore-to-workspace'
  | 'keep-in-global';

export interface IssueAction {
  id: IssueActionId;
  label: string;
  tone: 'primary' | 'danger' | 'quiet';
}

export interface Issue {
  id: string;
  key: string;
  kind: IssueKind;
  severity: IssueSeverity;
  status: 'open' | 'resolved';
  title: string;
  body: string;
  sourceId?: string;
  sourceLabel?: string;
  skillId?: string;
  skillName?: string;
  agentId?: string;
  scopeKey?: ScopeKey;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  actions: IssueAction[];
}

export interface ResolveIssueRequest {
  issueId: string;
  action: IssueActionId;
}

/* -------------------------------------------------------------------------- */
/* Scan diagnostics and snapshots                                              */
/* -------------------------------------------------------------------------- */

export type DiagnosticCode =
  | 'invalid-skill'
  | 'duplicate-local'
  | 'adoption-failed'
  | 'local-dir-overlap'
  | 'config-recovered';

export interface ScanDiagnostic {
  path: string;
  displayPath: string;
  code: DiagnosticCode;
  message: string;
}

export interface Snapshot {
  revision: number;
  scannedAt: string;
  skills: SkillView[];
  workspaces: Workspace[];
  agents: AgentView[];
  activations: ActivationView[];
  effective: EffectiveIndex;
  sources: SourceView[];
  settings: SettingsView;
  localDirs: LocalDirView[];
  trash: TrashEntryView[];
  issues: Issue[];
  diagnostics: ScanDiagnostic[];
  lastRefreshAt?: string;
}

export interface AppInfo {
  name: string;
  version: string;
  platform: Platform;
  dataDir: string;
  dataDirDisplay: string;
  homeDir: string;
  defaultLocalDir: string;
  defaultLocalDirDisplay: string;
  isPackaged: boolean;
}

export interface Bootstrap {
  snapshot: Snapshot;
  app: AppInfo;
}

/* -------------------------------------------------------------------------- */
/* Mutations                                                                   */
/* -------------------------------------------------------------------------- */

export interface MutationResult {
  snapshot: Snapshot;
  message: string;
}

export interface AddWorkspaceRequest {
  path: string;
  name?: string;
}

export interface AddWorkspaceResult extends MutationResult {
  workspaceId: string;
}

export interface RemoveWorkspaceRequest {
  workspaceId: string;
}

export interface RemoveWorkspaceResult extends MutationResult {
  removedLinks: string[];
  leftExistingLinks: string[];
}

export interface AddLocalDirRequest {
  path: string;
}

export interface RemoveLocalDirRequest {
  path: string;
}

export interface AddCustomAgentRequest {
  name: string;
  globalDir: string;
  /** Path segment(s) relative to each workspace root, e.g. ".myagent/skills". */
  projectSubdir: string;
  effectiveWhen?: string;
}

export interface AddCustomAgentResult extends MutationResult {
  agentId: string;
}

export interface RemoveCustomAgentRequest {
  agentId: string;
}

export interface RemoveCustomAgentResult extends MutationResult {
  removedLinks: string[];
  leftExistingLinks: string[];
}

export interface UpdateSettingsRequest {
  refreshIntervalMinutes?: number;
  closeToTray?: boolean;
  theme?: ThemeSetting;
}

export type OpenPathRequest =
  | { kind: 'data' }
  | { kind: 'default-local' }
  | { kind: 'local-dir'; path: string }
  | { kind: 'skill'; skillId: string }
  | { kind: 'workspace'; workspaceId: string }
  /** Reveal a known skill conflict path (occupying copy, duplicate, or blocked target). */
  | { kind: 'conflict'; skillId: string; path: string };

export interface PickDirectoryRequest {
  title?: string;
  defaultPath?: string;
}

/* -------------------------------------------------------------------------- */
/* IPC bridge                                                                  */
/* -------------------------------------------------------------------------- */

export const IPC_CHANNELS = {
  getBootstrap: 'skillshelf:get-bootstrap',
  getSnapshot: 'skillshelf:get-snapshot',
  scan: 'skillshelf:scan',
  refreshAll: 'skillshelf:refresh-all',
  refreshSource: 'skillshelf:refresh-source',
  previewSource: 'skillshelf:preview-source',
  installSource: 'skillshelf:install-source',
  removeSource: 'skillshelf:remove-source',
  installSourceSkills: 'skillshelf:install-source-skills',
  batchSetActivation: 'skillshelf:batch-set-activation',
  batchRemoveSkills: 'skillshelf:batch-remove-skills',
  restoreTrashEntry: 'skillshelf:restore-trash-entry',
  deleteTrashEntry: 'skillshelf:delete-trash-entry',
  emptyTrash: 'skillshelf:empty-trash',
  setActivation: 'skillshelf:set-activation',
  convertNativeSkill: 'skillshelf:convert-native-skill',
  adoptSkill: 'skillshelf:adopt-skill',
  undo: 'skillshelf:undo',
  retryActivationRecovery: 'skillshelf:retry-activation-recovery',
  resolveIssue: 'skillshelf:resolve-issue',
  addWorkspace: 'skillshelf:add-workspace',
  removeWorkspace: 'skillshelf:remove-workspace',
  addLocalDir: 'skillshelf:add-local-dir',
  removeLocalDir: 'skillshelf:remove-local-dir',
  addCustomAgent: 'skillshelf:add-custom-agent',
  removeCustomAgent: 'skillshelf:remove-custom-agent',
  updateSettings: 'skillshelf:update-settings',
  pickDirectory: 'skillshelf:pick-directory',
  openPath: 'skillshelf:open-path',
  minimizeWindow: 'skillshelf:window-minimize',
  toggleMaximizeWindow: 'skillshelf:window-toggle-maximize',
  closeWindow: 'skillshelf:window-close',
  stateChanged: 'skillshelf:state-changed',
} as const;

export interface SkillshelfApi {
  getBootstrap(): Promise<IpcResult<Bootstrap>>;
  getSnapshot(): Promise<IpcResult<Snapshot>>;
  scan(): Promise<IpcResult<Snapshot>>;
  refreshAll(): Promise<IpcResult<RefreshResult>>;
  refreshSource(sourceId: string): Promise<IpcResult<RefreshResult>>;
  previewSource(input: SourcePreviewRequest): Promise<IpcResult<SourcePreview>>;
  installSource(input: InstallSourceRequest): Promise<IpcResult<InstallSourceResult>>;
  removeSource(input: RemoveSourceRequest): Promise<IpcResult<MutationResult>>;
  installSourceSkills(input: InstallSourceSkillsRequest): Promise<IpcResult<InstallSourceResult>>;
  setActivation(input: ActivationRequest): Promise<IpcResult<ActivationResult>>;
  convertNativeSkill(input: ConvertNativeSkillRequest): Promise<IpcResult<ConvertNativeSkillResult>>;
  adoptSkill(input: AdoptSkillRequest): Promise<IpcResult<AdoptSkillResult>>;
  batchSetActivation(input: BatchActivationRequest): Promise<IpcResult<BatchActivationResult>>;
  batchRemoveSkills(input: BatchRemoveSkillsRequest): Promise<IpcResult<BatchRemoveSkillsResult>>;
  restoreTrashEntry(input: RestoreTrashEntryRequest): Promise<IpcResult<MutationResult>>;
  deleteTrashEntry(input: DeleteTrashEntryRequest): Promise<IpcResult<MutationResult>>;
  emptyTrash(): Promise<IpcResult<MutationResult>>;
  undo(input: UndoRequest): Promise<IpcResult<ActivationResult>>;
  retryActivationRecovery(input: RetryActivationRecoveryRequest): Promise<IpcResult<ActivationResult>>;
  resolveIssue(input: ResolveIssueRequest): Promise<IpcResult<MutationResult>>;
  addWorkspace(input: AddWorkspaceRequest): Promise<IpcResult<AddWorkspaceResult>>;
  removeWorkspace(input: RemoveWorkspaceRequest): Promise<IpcResult<RemoveWorkspaceResult>>;
  addLocalDir(input: AddLocalDirRequest): Promise<IpcResult<MutationResult>>;
  removeLocalDir(input: RemoveLocalDirRequest): Promise<IpcResult<MutationResult>>;
  addCustomAgent(input: AddCustomAgentRequest): Promise<IpcResult<AddCustomAgentResult>>;
  removeCustomAgent(input: RemoveCustomAgentRequest): Promise<IpcResult<RemoveCustomAgentResult>>;
  updateSettings(input: UpdateSettingsRequest): Promise<IpcResult<MutationResult>>;
  pickDirectory(input: PickDirectoryRequest): Promise<IpcResult<string | null>>;
  openPath(input: OpenPathRequest): Promise<IpcResult<void>>;
  minimizeWindow(): Promise<IpcResult<void>>;
  toggleMaximizeWindow(): Promise<IpcResult<boolean>>;
  closeWindow(): Promise<IpcResult<void>>;
  /** Subscribe to snapshots pushed by background work and mutations. */
  onSnapshot(callback: (snapshot: Snapshot) => void): () => void;
}

/** 0 disables automatic remote refresh; manual refresh stays available. */
export const DEFAULT_REFRESH_INTERVAL_MINUTES = 0;
export const MIN_REFRESH_INTERVAL_MINUTES = 5;
export const MAX_REFRESH_INTERVAL_MINUTES = 1440;
export const APP_DISPLAY_NAME = 'SkillShelf';
