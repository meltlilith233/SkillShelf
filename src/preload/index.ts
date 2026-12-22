import { contextBridge, ipcRenderer } from 'electron';
import {
  IPC_CHANNELS,
  type AdoptSkillRequest,
  type AdoptSkillResult,
  type ActivationRequest,
  type ActivationResult,
  type ConvertNativeSkillRequest,
  type ConvertNativeSkillResult,
  type AddCustomAgentRequest,
  type AddCustomAgentResult,
  type AddLocalDirRequest,
  type AddWorkspaceRequest,
  type AddWorkspaceResult,
  type BatchActivationRequest,
  type BatchActivationResult,
  type BatchRemoveSkillsRequest,
  type BatchRemoveSkillsResult,
  type Bootstrap,
  type IpcResult,
  type InstallSourceRequest,
  type InstallSourceResult,
  type InstallSourceSkillsRequest,
  type MutationResult,
  type OpenPathRequest,
  type PickDirectoryRequest,
  type RefreshResult,
  type DeleteTrashEntryRequest,
  type RemoveCustomAgentRequest,
  type RemoveCustomAgentResult,
  type RemoveLocalDirRequest,
  type RemoveSourceRequest,
  type RemoveWorkspaceRequest,
  type RemoveWorkspaceResult,
  type RetryActivationRecoveryRequest,
  type RestoreTrashEntryRequest,
  type ResolveIssueRequest,
  type SkillshelfApi,
  type Snapshot,
  type SourcePreview,
  type SourcePreviewRequest,
  type UndoRequest,
  type UpdateSettingsRequest,
} from '@shared/contracts';

function invoke<T>(channel: string, payload?: unknown): Promise<IpcResult<T>> {
  return ipcRenderer.invoke(channel, payload) as Promise<IpcResult<T>>;
}

const api: SkillshelfApi = {
  getBootstrap: () => invoke<Bootstrap>(IPC_CHANNELS.getBootstrap),
  getSnapshot: () => invoke<Snapshot>(IPC_CHANNELS.getSnapshot),
  scan: () => invoke<Snapshot>(IPC_CHANNELS.scan),
  refreshAll: () => invoke<RefreshResult>(IPC_CHANNELS.refreshAll),
  refreshSource: (sourceId: string) => invoke<RefreshResult>(IPC_CHANNELS.refreshSource, { sourceId }),
  previewSource: (input: SourcePreviewRequest) => invoke<SourcePreview>(IPC_CHANNELS.previewSource, input),
  installSource: (input: InstallSourceRequest) => invoke<InstallSourceResult>(IPC_CHANNELS.installSource, input),
  removeSource: (input: RemoveSourceRequest) => invoke<MutationResult>(IPC_CHANNELS.removeSource, input),
  installSourceSkills: (input: InstallSourceSkillsRequest) =>
    invoke<InstallSourceResult>(IPC_CHANNELS.installSourceSkills, input),
  setActivation: (input: ActivationRequest) => invoke<ActivationResult>(IPC_CHANNELS.setActivation, input),
  convertNativeSkill: (input: ConvertNativeSkillRequest) =>
    invoke<ConvertNativeSkillResult>(IPC_CHANNELS.convertNativeSkill, input),
  adoptSkill: (input: AdoptSkillRequest) => invoke<AdoptSkillResult>(IPC_CHANNELS.adoptSkill, input),
  batchSetActivation: (input: BatchActivationRequest) =>
    invoke<BatchActivationResult>(IPC_CHANNELS.batchSetActivation, input),
  batchRemoveSkills: (input: BatchRemoveSkillsRequest) =>
    invoke<BatchRemoveSkillsResult>(IPC_CHANNELS.batchRemoveSkills, input),
  restoreTrashEntry: (input: RestoreTrashEntryRequest) =>
    invoke<MutationResult>(IPC_CHANNELS.restoreTrashEntry, input),
  deleteTrashEntry: (input: DeleteTrashEntryRequest) =>
    invoke<MutationResult>(IPC_CHANNELS.deleteTrashEntry, input),
  emptyTrash: () => invoke<MutationResult>(IPC_CHANNELS.emptyTrash),
  undo: (input: UndoRequest) => invoke<ActivationResult>(IPC_CHANNELS.undo, input),
  retryActivationRecovery: (input: RetryActivationRecoveryRequest) =>
    invoke<ActivationResult>(IPC_CHANNELS.retryActivationRecovery, input),
  resolveIssue: (input: ResolveIssueRequest) => invoke<MutationResult>(IPC_CHANNELS.resolveIssue, input),
  addWorkspace: (input: AddWorkspaceRequest) => invoke<AddWorkspaceResult>(IPC_CHANNELS.addWorkspace, input),
  removeWorkspace: (input: RemoveWorkspaceRequest) => invoke<RemoveWorkspaceResult>(IPC_CHANNELS.removeWorkspace, input),
  addLocalDir: (input: AddLocalDirRequest) => invoke<MutationResult>(IPC_CHANNELS.addLocalDir, input),
  removeLocalDir: (input: RemoveLocalDirRequest) => invoke<MutationResult>(IPC_CHANNELS.removeLocalDir, input),
  addCustomAgent: (input: AddCustomAgentRequest) =>
    invoke<AddCustomAgentResult>(IPC_CHANNELS.addCustomAgent, input),
  removeCustomAgent: (input: RemoveCustomAgentRequest) =>
    invoke<RemoveCustomAgentResult>(IPC_CHANNELS.removeCustomAgent, input),
  updateSettings: (input: UpdateSettingsRequest) => invoke<MutationResult>(IPC_CHANNELS.updateSettings, input),
  pickDirectory: (input: PickDirectoryRequest) => invoke<string | null>(IPC_CHANNELS.pickDirectory, input),
  openPath: (input: OpenPathRequest) => invoke<void>(IPC_CHANNELS.openPath, input),
  minimizeWindow: () => invoke<void>(IPC_CHANNELS.minimizeWindow),
  toggleMaximizeWindow: () => invoke<boolean>(IPC_CHANNELS.toggleMaximizeWindow),
  closeWindow: () => invoke<void>(IPC_CHANNELS.closeWindow),
  onSnapshot: (callback: (snapshot: Snapshot) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: Snapshot): void => {
      callback(snapshot);
    };
    ipcRenderer.on(IPC_CHANNELS.stateChanged, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.stateChanged, listener);
  },
};

contextBridge.exposeInMainWorld('skillshelf', api);
