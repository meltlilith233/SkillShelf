import type {
  AdoptSkillRequest,
  AdoptSkillResult,
  ActivationRequest,
  ActivationResult,
  AddCustomAgentRequest,
  AddCustomAgentResult,
  AddLocalDirRequest,
  AddWorkspaceRequest,
  AddWorkspaceResult,
  BatchActivationRequest,
  BatchActivationResult,
  BatchRemoveSkillsRequest,
  BatchRemoveSkillsResult,
  Bootstrap,
  ConvertNativeSkillRequest,
  ConvertNativeSkillResult,
  DeleteTrashEntryRequest,
  ErrorCode,
  InstallSourceRequest,
  InstallSourceResult,
  InstallSourceSkillsRequest,
  IpcResult,
  MutationResult,
  OpenPathRequest,
  PickDirectoryRequest,
  RefreshResult,
  RemoveCustomAgentRequest,
  RemoveCustomAgentResult,
  RemoveLocalDirRequest,
  RemoveSourceRequest,
  RemoveWorkspaceRequest,
  RemoveWorkspaceResult,
  RetryActivationRecoveryRequest,
  ResolveIssueRequest,
  RestoreTrashEntryRequest,
  SkillshelfApi,
  Snapshot,
  SourcePreview,
  SourcePreviewRequest,
  UndoRequest,
  UpdateSettingsRequest,
} from '@shared/contracts';

export type BridgeUnavailableCode = 'BRIDGE_UNAVAILABLE';
export type ApiErrorCode = ErrorCode | BridgeUnavailableCode;

const CODE_MESSAGES: Partial<Record<ApiErrorCode, string>> = {
  BRIDGE_UNAVAILABLE: '没有连接到桌面桥接。请从 SkillShelf 桌面应用打开此界面。',
  VALIDATION: '填写的内容没有通过校验，请检查后再试。',
  NOT_FOUND: '要操作的对象已经不存在，请刷新后再试。',
  CONFLICT: '这一步与当前状态冲突，请刷新后再试。',
  UNDO_EXPIRED: '这次撤销已经过期，无法恢复到之前的状态。',
  LOCAL_CHANGES_PRESENT: '有技能包含本地改动，需要明确确认后才能继续。',
  GIT_NOT_FOUND: '没有找到本机 Git，请安装 Git 后重试。',
  GIT_AUTH: '无法访问该仓库。若为私有仓库，请确认本机 Git 凭据可用；SkillShelf 不保存凭据。',
  GIT_NETWORK: '连接 GitHub 失败，请检查网络后重试。',
  GIT_INVALID_REF: '找不到指定的分支、标签或 commit，请检查引用名称。',
  GIT_FAILED: 'Git 操作没有完成，请稍后重试。',
  FS_ERROR: '读写本机文件时遇到问题。',
  INTERNAL: '操作没有完成，请稍后重试。',
};

/** The single error shape the renderer deals with. */
export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ApiErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.details = details;
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export function getBridge(): SkillshelfApi | null {
  if (typeof window === 'undefined') return null;
  return window.skillshelf ?? null;
}

export function hasBridge(): boolean {
  return getBridge() !== null;
}

export function errorMessage(error: unknown, fallback = '操作没有完成，请稍后重试。'): string {
  if (error instanceof ApiError) return error.message || CODE_MESSAGES[error.code] || fallback;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

/**
 * Map Git / source failures to a next step a person can act on. Non-Git
 * errors keep the backend's own message, which is already written for people.
 */
export function describeSourceError(error: unknown): string {
  if (!(error instanceof ApiError)) return errorMessage(error, '扫描仓库时遇到问题，请稍后重试。');
  switch (error.code) {
    case 'GIT_NOT_FOUND':
      return CODE_MESSAGES.GIT_NOT_FOUND!;
    case 'GIT_AUTH':
      return CODE_MESSAGES.GIT_AUTH!;
    case 'GIT_NETWORK':
      return CODE_MESSAGES.GIT_NETWORK!;
    case 'GIT_INVALID_REF':
      return CODE_MESSAGES.GIT_INVALID_REF!;
    case 'VALIDATION':
      return error.message || CODE_MESSAGES.VALIDATION!;
    case 'BRIDGE_UNAVAILABLE':
      return CODE_MESSAGES.BRIDGE_UNAVAILABLE!;
    default:
      return error.message || CODE_MESSAGES[error.code] || '扫描仓库时遇到问题，请稍后重试。';
  }
}

async function call<T>(invoke: (bridge: SkillshelfApi) => Promise<IpcResult<T>>): Promise<T> {
  const bridge = getBridge();
  if (!bridge) {
    throw new ApiError(
      'BRIDGE_UNAVAILABLE',
      '没有连接到桌面桥接（window.skillshelf）。请从 SkillShelf 桌面应用打开此界面。',
    );
  }

  let result: IpcResult<T>;
  try {
    result = await invoke(bridge);
  } catch (error) {
    const detail = error instanceof Error && error.message ? `（${error.message}）` : '';
    throw new ApiError('INTERNAL', `与主进程的通信出现异常${detail}`);
  }

  if (!result || typeof result !== 'object' || !('ok' in result)) {
    throw new ApiError('INTERNAL', '主进程返回了无法识别的结果。');
  }
  if (!result.ok) {
    const message = result.error.message || CODE_MESSAGES[result.error.code] || '操作没有完成，请稍后重试。';
    throw new ApiError(result.error.code, message, result.error.details);
  }
  return result.data;
}

/**
 * Typed, unwrapping facade over the preload bridge. Every method resolves to
 * the data payload or rejects with an {@link ApiError}.
 */
export const api = {
  getBootstrap: (): Promise<Bootstrap> => call((b) => b.getBootstrap()),
  getSnapshot: (): Promise<Snapshot> => call((b) => b.getSnapshot()),
  scan: (): Promise<Snapshot> => call((b) => b.scan()),

  refreshAll: (): Promise<RefreshResult> => call((b) => b.refreshAll()),
  refreshSource: (sourceId: string): Promise<RefreshResult> => call((b) => b.refreshSource(sourceId)),
  previewSource: (input: SourcePreviewRequest): Promise<SourcePreview> => call((b) => b.previewSource(input)),
  installSource: (input: InstallSourceRequest): Promise<InstallSourceResult> => call((b) => b.installSource(input)),
  removeSource: (input: RemoveSourceRequest): Promise<MutationResult> => call((b) => b.removeSource(input)),
  installSourceSkills: (input: InstallSourceSkillsRequest): Promise<InstallSourceResult> =>
    call((b) => b.installSourceSkills(input)),

  setActivation: (input: ActivationRequest): Promise<ActivationResult> => call((b) => b.setActivation(input)),
  convertNativeSkill: (input: ConvertNativeSkillRequest): Promise<ConvertNativeSkillResult> =>
    call((b) => b.convertNativeSkill(input)),
  adoptSkill: (input: AdoptSkillRequest): Promise<AdoptSkillResult> => call((b) => b.adoptSkill(input)),
  batchSetActivation: (input: BatchActivationRequest): Promise<BatchActivationResult> =>
    call((b) => b.batchSetActivation(input)),
  batchRemoveSkills: (input: BatchRemoveSkillsRequest): Promise<BatchRemoveSkillsResult> =>
    call((b) => b.batchRemoveSkills(input)),
  restoreTrashEntry: (input: RestoreTrashEntryRequest): Promise<MutationResult> =>
    call((b) => b.restoreTrashEntry(input)),
  deleteTrashEntry: (input: DeleteTrashEntryRequest): Promise<MutationResult> =>
    call((b) => b.deleteTrashEntry(input)),
  emptyTrash: (): Promise<MutationResult> => call((b) => b.emptyTrash()),
  undo: (input: UndoRequest): Promise<ActivationResult> => call((b) => b.undo(input)),
  retryActivationRecovery: (input: RetryActivationRecoveryRequest): Promise<ActivationResult> =>
    call((b) => b.retryActivationRecovery(input)),
  resolveIssue: (input: ResolveIssueRequest): Promise<MutationResult> => call((b) => b.resolveIssue(input)),

  addWorkspace: (input: AddWorkspaceRequest): Promise<AddWorkspaceResult> => call((b) => b.addWorkspace(input)),
  removeWorkspace: (input: RemoveWorkspaceRequest): Promise<RemoveWorkspaceResult> =>
    call((b) => b.removeWorkspace(input)),
  addLocalDir: (input: AddLocalDirRequest): Promise<MutationResult> => call((b) => b.addLocalDir(input)),
  removeLocalDir: (input: RemoveLocalDirRequest): Promise<MutationResult> => call((b) => b.removeLocalDir(input)),
  addCustomAgent: (input: AddCustomAgentRequest): Promise<AddCustomAgentResult> =>
    call((b) => b.addCustomAgent(input)),
  removeCustomAgent: (input: RemoveCustomAgentRequest): Promise<RemoveCustomAgentResult> =>
    call((b) => b.removeCustomAgent(input)),

  updateSettings: (input: UpdateSettingsRequest): Promise<MutationResult> => call((b) => b.updateSettings(input)),
  pickDirectory: (input: PickDirectoryRequest): Promise<string | null> => call((b) => b.pickDirectory(input)),
  openPath: (input: OpenPathRequest): Promise<void> => call((b) => b.openPath(input)),

  minimizeWindow: (): Promise<void> => call((b) => b.minimizeWindow()),
  toggleMaximizeWindow: (): Promise<boolean> => call((b) => b.toggleMaximizeWindow()),
  closeWindow: (): Promise<void> => call((b) => b.closeWindow()),

  /** Subscribe to snapshots pushed by background work. Safe without a bridge. */
  onSnapshot(callback: (snapshot: Snapshot) => void): () => void {
    const bridge = getBridge();
    if (!bridge?.onSnapshot) return () => {};
    try {
      return bridge.onSnapshot(callback);
    } catch {
      return () => {};
    }
  },
};
