import { dialog, ipcMain, shell, type BrowserWindow, type OpenDialogOptions } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  IPC_CHANNELS,
  type ActivationResult,
  type AppInfo,
  type Bootstrap,
  type MutationResult,
  type RefreshResult,
  type Snapshot,
} from '@shared/contracts';
import { AppError, asIpcResult } from '../core/errors';
import { pathKey, resolveKnownSkillPath } from '../core/paths';
import type { SkillshelfService } from '../core/service';

export interface IpcContext {
  service: SkillshelfService;
  getWindow: () => BrowserWindow | null;
  appInfo: Omit<AppInfo, 'dataDir' | 'dataDirDisplay' | 'homeDir' | 'defaultLocalDir' | 'defaultLocalDirDisplay'>;
}

const previewSchema = z.object({
  reference: z.string(),
  ref: z.string().optional(),
  subPath: z.string().optional(),
});

const installSchema = previewSchema.extend({
  selectedNames: z.array(z.string()),
  commit: z.string().optional(),
});

const activationSchema = z.object({
  skillId: z.string(),
  agentId: z.string(),
  scopeKey: z.string(),
  enabled: z.boolean(),
  replaceConflicts: z.boolean().optional(),
});

const convertNativeSkillSchema = z.object({
  skillId: z.string(),
  agentId: z.string(),
  scopeKey: z.string(),
});

const adoptSkillSchema = z.object({
  skillId: z.string(),
  agentId: z.string().optional(),
  enable: z
    .object({
      agentId: z.string(),
      scopeKey: z.string(),
      replaceConflicts: z.boolean().optional(),
      keepOtherReaders: z.boolean().optional(),
    })
    .optional(),
});

const installSourceSkillsSchema = z.object({
  sourceId: z.string(),
  selectedNames: z.array(z.string()),
});

const batchActivationSchema = z.object({
  skillIds: z.array(z.string()),
  agentIds: z.array(z.string()),
  scopeKey: z.string(),
  enabled: z.boolean(),
});

const batchRemoveSkillsSchema = z.object({
  skillIds: z.array(z.string()),
  includeLocalChanges: z.boolean().optional(),
});

const trashEntrySchema = z.object({ entryId: z.string() });

const undoSchema = z.object({ undoToken: z.string() });
const retryRecoverySchema = z.object({ retryToken: z.string() });

const resolveIssueSchema = z.object({
  issueId: z.string(),
  action: z.enum([
    'keep-local',
    'adopt-upstream',
    'retry-refresh',
    'acknowledge',
    'retry-activation',
    'forget-activation',
  ]),
});

const addWorkspaceSchema = z.object({ path: z.string(), name: z.string().optional() });
const removeWorkspaceSchema = z.object({ workspaceId: z.string() });
const addLocalDirSchema = z.object({ path: z.string() });
const removeLocalDirSchema = z.object({ path: z.string() });
const addCustomAgentSchema = z.object({
  name: z.string(),
  globalDir: z.string(),
  projectSubdir: z.string(),
  effectiveWhen: z.string().optional(),
});
const removeCustomAgentSchema = z.object({ agentId: z.string() });
const updateSettingsSchema = z.object({
  refreshIntervalMinutes: z.number().int().min(0).optional(),
  closeToTray: z.boolean().optional(),
  theme: z.enum(['system', 'light', 'dark']).optional(),
});
const removeSourceSchema = z.object({ sourceId: z.string(), force: z.boolean().optional() });
const refreshSourceSchema = z.object({ sourceId: z.string() });
const pickDirectorySchema = z.object({ title: z.string().optional(), defaultPath: z.string().optional() }).optional();
const openPathSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('data') }),
  z.object({ kind: z.literal('default-local') }),
  z.object({ kind: z.literal('local-dir'), path: z.string() }),
  z.object({ kind: z.literal('skill'), skillId: z.string() }),
  z.object({ kind: z.literal('workspace'), workspaceId: z.string() }),
  z.object({ kind: z.literal('conflict'), skillId: z.string(), path: z.string() }),
]);

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new AppError('VALIDATION', '操作参数格式不合法，请重试。', {
      issues: result.error.issues.slice(0, 4).map((issue) => issue.message),
    });
  }
  return result.data;
}

export function registerIpc(context: IpcContext): void {
  const { service, getWindow, appInfo } = context;
  const handle = <T>(channel: string, handler: (payload: unknown) => Promise<T> | T): void => {
    ipcMain.handle(channel, (_event, payload: unknown) => asIpcResult(() => handler(payload)));
  };

  handle(IPC_CHANNELS.getBootstrap, (): Bootstrap => service.getBootstrap(appInfo));
  handle(IPC_CHANNELS.getSnapshot, (): Promise<Snapshot> => service.getSnapshot());
  handle(IPC_CHANNELS.scan, (): Promise<Snapshot> => service.scan());
  handle(IPC_CHANNELS.refreshAll, (): Promise<RefreshResult> => service.refreshAll('manual'));
  handle(IPC_CHANNELS.refreshSource, async (raw): Promise<RefreshResult> => {
    const input = parse(refreshSourceSchema, raw);
    return service.refreshSource(input.sourceId, 'manual');
  });
  handle(IPC_CHANNELS.previewSource, (raw) => service.previewSource(parse(previewSchema, raw)));
  handle(IPC_CHANNELS.installSource, (raw) => service.installSource(parse(installSchema, raw)));
  handle(IPC_CHANNELS.removeSource, (raw) => service.removeSource(parse(removeSourceSchema, raw)));
  handle(IPC_CHANNELS.installSourceSkills, (raw) =>
    service.installSourceSkills(parse(installSourceSkillsSchema, raw)),
  );
  handle(IPC_CHANNELS.setActivation, (raw): Promise<ActivationResult> =>
    service.setActivation(parse(activationSchema, raw)),
  );
  handle(IPC_CHANNELS.convertNativeSkill, (raw) =>
    service.convertNativeSkill(parse(convertNativeSkillSchema, raw)),
  );
  handle(IPC_CHANNELS.adoptSkill, (raw) =>
    service.adoptSkill(parse(adoptSkillSchema, raw)),
  );
  handle(IPC_CHANNELS.batchSetActivation, (raw) => service.setBatchActivation(parse(batchActivationSchema, raw)));
  handle(IPC_CHANNELS.batchRemoveSkills, (raw) => service.removeSkills(parse(batchRemoveSkillsSchema, raw)));
  handle(IPC_CHANNELS.restoreTrashEntry, (raw) => service.restoreTrashEntry(parse(trashEntrySchema, raw)));
  handle(IPC_CHANNELS.deleteTrashEntry, (raw) => service.deleteTrashEntry(parse(trashEntrySchema, raw)));
  handle(IPC_CHANNELS.emptyTrash, () => service.emptyTrash());
  handle(IPC_CHANNELS.undo, (raw): Promise<ActivationResult> => service.undo(parse(undoSchema, raw)));
  handle(IPC_CHANNELS.retryActivationRecovery, (raw): Promise<ActivationResult> =>
    service.retryActivationRecovery(parse(retryRecoverySchema, raw)),
  );
  handle(IPC_CHANNELS.resolveIssue, (raw): Promise<MutationResult> =>
    service.resolveIssue(parse(resolveIssueSchema, raw)),
  );
  handle(IPC_CHANNELS.addWorkspace, (raw) => service.addWorkspace(parse(addWorkspaceSchema, raw)));
  handle(IPC_CHANNELS.removeWorkspace, (raw) => service.removeWorkspace(parse(removeWorkspaceSchema, raw)));
  handle(IPC_CHANNELS.addLocalDir, (raw) => service.addLocalDir(parse(addLocalDirSchema, raw)));
  handle(IPC_CHANNELS.removeLocalDir, (raw) => service.removeLocalDir(parse(removeLocalDirSchema, raw)));
  handle(IPC_CHANNELS.addCustomAgent, (raw) => service.addCustomAgent(parse(addCustomAgentSchema, raw)));
  handle(IPC_CHANNELS.removeCustomAgent, (raw) => service.removeCustomAgent(parse(removeCustomAgentSchema, raw)));
  handle(IPC_CHANNELS.updateSettings, (raw) => service.updateSettings(parse(updateSettingsSchema, raw)));
  handle(IPC_CHANNELS.pickDirectory, async (raw): Promise<string | null> => {
    const input = parse(pickDirectorySchema, raw);
    const options: OpenDialogOptions = {
      title: input?.title ?? '选择目录',
      ...(input?.defaultPath ? { defaultPath: input.defaultPath } : {}),
      properties: ['openDirectory', 'createDirectory'],
    };
    const window = getWindow();
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  handle(IPC_CHANNELS.openPath, async (raw): Promise<void> => {
    const input = parse(openPathSchema, raw);
    const snapshot = await service.getSnapshot();
    let target: string | undefined;
    if (input.kind === 'data') target = service.dataDir;
    else if (input.kind === 'default-local') {
      target = service.defaultLocalDir;
      await fs.mkdir(target, { recursive: true });
    } else if (input.kind === 'local-dir') {
      target = snapshot.localDirs.find((dir) => pathKey(dir.path) === pathKey(input.path))?.path;
    } else if (input.kind === 'skill') {
      target = snapshot.skills.find((skill) => skill.id === input.skillId)?.homePath;
    } else if (input.kind === 'workspace') {
      target = snapshot.workspaces.find((workspace) => workspace.id === input.workspaceId)?.path;
    } else if (input.kind === 'conflict') {
      target = resolveKnownSkillPath(snapshot, input.skillId, input.path);
    }
    if (!target) throw new AppError('NOT_FOUND', '要打开的目录已不存在。');
    if (!path.isAbsolute(target)) throw new AppError('VALIDATION', '目录路径不合法。');
    if (input.kind === 'conflict') {
      try {
        await fs.lstat(target);
      } catch {
        throw new AppError('NOT_FOUND', '要处理的位置已经不存在，请重新检查。');
      }
      shell.showItemInFolder(target);
      return;
    }
    const error = await shell.openPath(target);
    if (error) throw new AppError('FS_ERROR', `无法打开文件夹：${error}`);
  });
  handle(IPC_CHANNELS.minimizeWindow, (): void => {
    getWindow()?.minimize();
  });
  handle(IPC_CHANNELS.toggleMaximizeWindow, (): boolean => {
    const window = getWindow();
    if (!window) return false;
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
    return window.isMaximized();
  });
  handle(IPC_CHANNELS.closeWindow, (): void => {
    getWindow()?.close();
  });
}

export function unregisterIpc(): void {
  for (const channel of Object.values(IPC_CHANNELS)) {
    if (channel === IPC_CHANNELS.stateChanged) continue;
    ipcMain.removeHandler(channel);
  }
}
