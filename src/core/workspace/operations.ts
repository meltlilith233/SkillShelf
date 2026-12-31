import fs from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_REFRESH_INTERVAL_MINUTES,
  MIN_REFRESH_INTERVAL_MINUTES,
  type AddCustomAgentRequest,
  type AddCustomAgentResult,
  type AddLocalDirRequest,
  type AddWorkspaceRequest,
  type AddWorkspaceResult,
  type MutationResult,
  type RemoveCustomAgentRequest,
  type RemoveCustomAgentResult,
  type RemoveLocalDirRequest,
  type RemoveWorkspaceRequest,
  type RemoveWorkspaceResult,
  type Snapshot,
  type UpdateSettingsRequest,
} from '@shared/contracts';
import { buildAdapters, getAllRootOccurrences } from '../adapters';
import { AppError, errorMessage } from '../errors';
import {
  expandHome,
  isFilesystemRoot,
  isSameOrInside,
  normalizeProjectSubdir,
  randomId,
  samePath,
} from '../paths';
import { getLocalDirSpecs } from '../scan/discovery';
import type { ActivationRecord, ConfigState, WorkspaceRecord } from '../store';

export interface WorkspaceDeps {
  state: ConfigState;
  homeDir: string;
  dataDir: string;
  defaultLocalDir: string;
  now: () => Date;
  enqueue<T>(operation: () => Promise<T>): Promise<T>;
  reconcile(): Promise<Snapshot>;
  markPendingDirty(): void;
  display(input: string): string;
  removeActivationRecords(
    predicate: (record: ActivationRecord) => boolean,
    options: { removeExistingLinks: boolean },
  ): Promise<{ removedLinks: string[]; leftExistingLinks: string[] }>;
}

function uniqueWorkspaceName(deps: WorkspaceDeps, base: string): string {
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 48) || '工作区';
  const used = new Set(deps.state.workspaces.map((workspace) => workspace.name.toLowerCase()));
  if (!used.has(clean.toLowerCase())) return clean;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${clean} ${index}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return `${clean} ${Date.now()}`;
}

async function agentRootPaths(deps: WorkspaceDeps): Promise<string[]> {
  const adapters = await buildAdapters(deps.state, deps.homeDir);
  return getAllRootOccurrences(adapters, deps.state.workspaces).map((occurrence) => occurrence.root.rootPath);
}

export async function runAddWorkspace(
  deps: WorkspaceDeps,
  input: AddWorkspaceRequest,
): Promise<AddWorkspaceResult> {
  return deps.enqueue(async () => {
    if (!input || typeof input.path !== 'string') {
      throw new AppError('VALIDATION', '请输入项目目录路径。');
    }
    const raw = expandHome(input.path, deps.homeDir);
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
    if (samePath(resolved, deps.homeDir)) throw new AppError('VALIDATION', '不能把用户主目录本身注册为工作区。');
    if (isSameOrInside(deps.dataDir, resolved)) {
      throw new AppError('VALIDATION', '不能把应用数据目录或其子目录注册为工作区。');
    }
    if (deps.state.workspaces.some((workspace) => samePath(workspace.path, resolved))) {
      throw new AppError('CONFLICT', '这个目录已经是一个已注册的工作区。');
    }
    if (
      deps.state.workspaces.some(
        (workspace) => isSameOrInside(workspace.path, resolved) || isSameOrInside(resolved, workspace.path),
      )
    ) {
      throw new AppError('CONFLICT', '该目录与已注册工作区重叠（相同或互相包含），请选择独立的项目根目录。');
    }
    const nameInput = typeof input.name === 'string' ? input.name.trim() : '';
    const baseName = nameInput || path.basename(resolved) || '工作区';
    const workspace: WorkspaceRecord = {
      id: randomId('ws', 8),
      name: uniqueWorkspaceName(deps, baseName),
      path: resolved,
      createdAt: deps.now().toISOString(),
    };
    deps.state.workspaces.push(workspace);
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    return {
      snapshot,
      workspaceId: workspace.id,
      message: `已添加工作区「${workspace.name}」；只注册项目并读取其中的 Agent 技能目录，不会修改项目文件。`,
    };
  });
}

export async function runRemoveWorkspace(
  deps: WorkspaceDeps,
  input: RemoveWorkspaceRequest,
): Promise<RemoveWorkspaceResult> {
  return deps.enqueue(async () => {
    const workspace = deps.state.workspaces.find((item) => item.id === input?.workspaceId);
    if (!workspace) throw new AppError('NOT_FOUND', '工作区不存在，可能已被移除。');
    const cleaned = await deps.removeActivationRecords(
      (record) => record.scopeKey === workspace.id,
      { removeExistingLinks: false },
    );
    const nowIso = deps.now().toISOString();
    for (const issue of deps.state.issues) {
      if (issue.status === 'open' && issue.scopeKey === workspace.id && issue.kind.startsWith('activation-')) {
        issue.status = 'resolved';
        issue.resolvedAt = nowIso;
        issue.updatedAt = nowIso;
        deps.markPendingDirty();
      }
    }
    deps.state.workspaces = deps.state.workspaces.filter((item) => item.id !== workspace.id);
    // Managed workspace Homes stay on disk untouched; only their records go away.
    deps.state.managedWorkspaceSkills = deps.state.managedWorkspaceSkills.filter(
      (item) => item.ownerScope !== workspace.id,
    );
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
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

export async function runAddLocalDir(
  deps: WorkspaceDeps,
  input: AddLocalDirRequest,
): Promise<MutationResult> {
  return deps.enqueue(async () => {
    if (!input || typeof input.path !== 'string') throw new AppError('VALIDATION', '请输入本地技能目录路径。');
    const raw = expandHome(input.path, deps.homeDir);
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
    if (samePath(resolved, deps.homeDir)) throw new AppError('VALIDATION', '不能把用户主目录本身作为本地技能目录。');
    if (isSameOrInside(deps.dataDir, resolved)) {
      throw new AppError('VALIDATION', '不能选择应用数据目录或其子目录作为本地发现目录。');
    }
    if (samePath(resolved, deps.defaultLocalDir) || deps.state.settings.localDiscoveryDirs.some((dir) => samePath(dir, resolved))) {
      throw new AppError('CONFLICT', '该目录已经在本地发现列表中。');
    }
    const roots = await agentRootPaths(deps);
    if (roots.some((root) => isSameOrInside(root, resolved))) {
      throw new AppError(
        'VALIDATION',
        '本地发现目录不能位于 Agent 根目录内（否则技能会绕过激活直接可见）。请选择独立的技能目录，例如 ~/my-skills。',
      );
    }
    deps.state.settings.localDiscoveryDirs.push(resolved);
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    return {
      snapshot,
      message: `已添加本地发现目录 ${deps.display(resolved)}；其中的合法技能会自动出现，内容不会被改写。`,
    };
  });
}

export async function runRemoveLocalDir(
  deps: WorkspaceDeps,
  input: RemoveLocalDirRequest,
): Promise<MutationResult> {
  return deps.enqueue(async () => {
    const rawPath = expandHome(input?.path ?? '', deps.homeDir);
    const resolvedInput = await fs.realpath(rawPath).catch(() => path.resolve(rawPath));
    const target = deps.state.settings.localDiscoveryDirs.find(
      (dir) => samePath(dir, input?.path ?? '') || samePath(dir, resolvedInput),
    );
    if (!target) {
      if (samePath(input?.path ?? '', deps.defaultLocalDir) || samePath(resolvedInput, deps.defaultLocalDir)) {
        throw new AppError('VALIDATION', `默认的 ${deps.display(deps.defaultLocalDir)} 目录不能被移除。`);
      }
      throw new AppError('NOT_FOUND', '该本地发现目录不在列表中。');
    }
    deps.state.settings.localDiscoveryDirs = deps.state.settings.localDiscoveryDirs.filter(
      (dir) => !samePath(dir, target),
    );
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    return {
      snapshot,
      message: `已停止扫描 ${deps.display(target)}；不会删除其中的任何文件，也不会删除已安装技能的投影记录以外的内容。`,
    };
  });
}

export async function runAddCustomAgent(
  deps: WorkspaceDeps,
  input: AddCustomAgentRequest,
): Promise<AddCustomAgentResult> {
  return deps.enqueue(async () => {
    if (!input || typeof input.name !== 'string' || typeof input.globalDir !== 'string' || typeof input.projectSubdir !== 'string') {
      throw new AppError('VALIDATION', '请完整填写自定义 Agent 的名称、全局目录与项目内目录。');
    }
    const name = input.name.trim();
    if (!name || name.length > 40) throw new AppError('VALIDATION', 'Agent 名称需为 1–40 个字符。');
    if (/[\u0000-\u001f\u007f]/.test(name)) throw new AppError('VALIDATION', 'Agent 名称包含非法字符。');
    const adapters = await buildAdapters(deps.state, deps.homeDir);
    if (adapters.some((adapter) => adapter.name.toLowerCase() === name.toLowerCase())) {
      throw new AppError('CONFLICT', `已存在名为“${name}”的 Agent。`);
    }
    const rawGlobal = expandHome(input.globalDir, deps.homeDir);
    if (!path.isAbsolute(rawGlobal)) throw new AppError('VALIDATION', '全局目录必须是绝对路径。');
    const globalDir = await fs.realpath(rawGlobal).catch(() => path.resolve(rawGlobal));
    if (isFilesystemRoot(globalDir)) throw new AppError('VALIDATION', '全局目录不能是磁盘根目录。');
    if (isSameOrInside(deps.dataDir, globalDir)) {
      throw new AppError('VALIDATION', '全局目录不能位于应用数据目录内。');
    }
    if (isSameOrInside(globalDir, deps.homeDir) || isSameOrInside(globalDir, deps.defaultLocalDir)) {
      throw new AppError(
        'VALIDATION',
        '自定义 Agent 的全局目录不能是用户主目录或包含本地发现目录。请使用独立的目录，例如 ~/.myagent/skills。',
      );
    }
    for (const localDir of getLocalDirSpecs(deps.state, deps.defaultLocalDir)) {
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
      createdAt: deps.now().toISOString(),
    };
    deps.state.customAgents.push(record);
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    return {
      snapshot,
      agentId: record.id,
      message: `已添加自定义 Agent「${name}」。它的验证级别为“未验证”，请确认其目录约定与运行时行为一致。`,
    };
  });
}

export async function runRemoveCustomAgent(
  deps: WorkspaceDeps,
  input: RemoveCustomAgentRequest,
): Promise<RemoveCustomAgentResult> {
  return deps.enqueue(async () => {
    const agent = deps.state.customAgents.find((item) => item.id === input?.agentId);
    if (!agent) throw new AppError('NOT_FOUND', '自定义 Agent 不存在，可能已被移除。');
    const cleaned = await deps.removeActivationRecords(
      (record) => record.agentId === agent.id,
      { removeExistingLinks: false },
    );
    const nowIso = deps.now().toISOString();
    for (const issue of deps.state.issues) {
      if (
        issue.status === 'open' &&
        issue.agentId === agent.id &&
        issue.kind.startsWith('activation-')
      ) {
        issue.status = 'resolved';
        issue.resolvedAt = nowIso;
        issue.updatedAt = nowIso;
        deps.markPendingDirty();
      }
    }
    deps.state.customAgents = deps.state.customAgents.filter((item) => item.id !== agent.id);
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    return {
      snapshot,
      removedLinks: cleaned.removedLinks,
      leftExistingLinks: cleaned.leftExistingLinks,
      message: `已移除自定义 Agent「${agent.name}」及由本应用创建的投影；技能本体和未纳管文件均保留。`,
    };
  });
}

export async function runUpdateSettings(
  deps: WorkspaceDeps,
  input: UpdateSettingsRequest,
): Promise<MutationResult> {
  return deps.enqueue(async () => {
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
      deps.state.settings.refreshIntervalMinutes = minutes;
    }
    if (input.closeToTray !== undefined) {
      if (typeof input.closeToTray !== 'boolean') throw new AppError('VALIDATION', '托盘设置必须是布尔值。');
      deps.state.settings.closeToTray = input.closeToTray;
    }
    if (input.theme !== undefined) {
      if (input.theme !== 'system' && input.theme !== 'light' && input.theme !== 'dark') {
        throw new AppError('VALIDATION', '主题设置不合法。');
      }
      deps.state.settings.theme = input.theme;
    }
    deps.markPendingDirty();
    const snapshot = await deps.reconcile();
    return { snapshot, message: '设置已保存。' };
  });
}
