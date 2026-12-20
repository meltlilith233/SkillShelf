import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentView, RootInfo, VerificationLevel } from '@shared/contracts';
import { displayPath } from './paths';
import type { ConfigState, WorkspaceRecord } from './store';

export interface RootRuntime {
  rootPath: string;
  template: string;
  label: string;
  rank: number;
  materialize: boolean;
  rootScope: 'global' | 'workspace';
  workspaceId: string | null;
}

export interface AgentRuntime {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  detected: boolean;
  verification: VerificationLevel;
  effectiveWhen: string;
  materialization: 'junction' | 'symlink';
  globalRoots: RootRuntime[];
  projectRoots: Map<string, RootRuntime[]>;
  projectRootTemplates: RootInfo[];
  custom?: {
    globalDir: string;
    projectSubdir: string;
  };
}

export interface RootOccurrence {
  agentId: string;
  scopeKey: string;
  root: RootRuntime;
}

export interface MaterializeRoot {
  rootPath: string;
  label: string;
}

interface BuiltinRootSpec {
  relative: string[];
  template: string;
  label: string;
  rank: number;
  materialize: boolean;
}

interface BuiltinSpec {
  id: string;
  name: string;
  description: string;
  verification: VerificationLevel;
  effectiveWhen: string;
  detectionPaths: (homeDir: string, workspacePaths: string[]) => string[];
  globalRoots: (homeDir: string) => BuiltinRootSpec[];
  projectRoots: () => BuiltinRootSpec[];
}

const BUILTINS: BuiltinSpec[] = [
  {
    id: 'dsh',
    name: 'DSH',
    description: 'DeepSeek Harness。同时读取项目级与用户级多根目录；优先级与根目录约定经 DSH 0.3.0-rc.2 源码核对。',
    verification: 'verified',
    effectiveWhen: '下一次技能目录读取或文件监听刷新时',
    detectionPaths: (homeDir, workspacePaths) => [
      path.join(homeDir, '.dsh'),
      path.join(homeDir, '.agents'),
      ...workspacePaths.flatMap((workspace) => [
        path.join(workspace, '.dsh'),
        path.join(workspace, '.agents'),
      ]),
    ],
    globalRoots: () => [
      {
        relative: ['.dsh', 'skills'],
        template: '~/.dsh/skills',
        label: 'DSH 用户目录',
        rank: 400,
        materialize: true,
      },
      {
        relative: ['.agents', 'skills'],
        template: '~/.agents/skills',
        label: '共享 Agent 目录',
        rank: 500,
        materialize: false,
      },
    ],
    projectRoots: () => [
      {
        relative: ['.dsh', 'skills'],
        template: '<workspace>/.dsh/skills',
        label: '项目 DSH 目录',
        rank: 100,
        materialize: true,
      },
      {
        relative: ['.agents', 'skills'],
        template: '<workspace>/.agents/skills',
        label: '项目共享目录',
        rank: 200,
        materialize: false,
      },
    ],
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    description: 'Anthropic Claude Code。按社区与官方文档约定使用 .claude/skills 目录；本版本未在真实运行时上逐项验证加载细节。',
    verification: 'convention',
    effectiveWhen: '新会话启动时',
    detectionPaths: (homeDir, workspacePaths) => [
      path.join(homeDir, '.claude'),
      ...workspacePaths.map((workspace) => path.join(workspace, '.claude')),
    ],
    globalRoots: () => [
      {
        relative: ['.claude', 'skills'],
        template: '~/.claude/skills',
        label: 'Claude 用户目录',
        rank: 400,
        materialize: true,
      },
    ],
    projectRoots: () => [
      {
        relative: ['.claude', 'skills'],
        template: '<workspace>/.claude/skills',
        label: '项目 Claude 目录',
        rank: 100,
        materialize: true,
      },
    ],
  },
  {
    id: 'codex',
    name: 'Codex',
    description: 'OpenAI Codex CLI。按约定的 .codex/skills 目录物化，同时读取 .agents/skills 共享目录；本版本未在真实运行时上逐项验证加载细节。',
    verification: 'convention',
    effectiveWhen: '新会话启动时',
    detectionPaths: (homeDir, workspacePaths) => [
      path.join(homeDir, '.codex'),
      ...workspacePaths.map((workspace) => path.join(workspace, '.codex')),
    ],
    globalRoots: () => [
      {
        relative: ['.codex', 'skills'],
        template: '~/.codex/skills',
        label: 'Codex 用户目录',
        rank: 400,
        materialize: true,
      },
      {
        relative: ['.agents', 'skills'],
        template: '~/.agents/skills',
        label: '共享 Agent 目录',
        rank: 500,
        materialize: false,
      },
    ],
    projectRoots: () => [
      {
        relative: ['.codex', 'skills'],
        template: '<workspace>/.codex/skills',
        label: '项目 Codex 目录',
        rank: 100,
        materialize: true,
      },
      {
        relative: ['.agents', 'skills'],
        template: '<workspace>/.agents/skills',
        label: '项目共享目录',
        rank: 200,
        materialize: false,
      },
    ],
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    description: 'WorkBuddy。沿用 .workbuddy/skills 目录约定；本版本未在真实运行时上逐项验证加载细节。',
    verification: 'convention',
    effectiveWhen: '新会话启动时',
    detectionPaths: (homeDir, workspacePaths) => [
      path.join(homeDir, '.workbuddy'),
      ...workspacePaths.map((workspace) => path.join(workspace, '.workbuddy')),
    ],
    globalRoots: () => [
      {
        relative: ['.workbuddy', 'skills'],
        template: '~/.workbuddy/skills',
        label: 'WorkBuddy 用户目录',
        rank: 400,
        materialize: true,
      },
    ],
    projectRoots: () => [
      {
        relative: ['.workbuddy', 'skills'],
        template: '<workspace>/.workbuddy/skills',
        label: '项目 WorkBuddy 目录',
        rank: 100,
        materialize: true,
      },
    ],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    description: 'Cursor。按约定的 .cursor/skills 目录物化；本工具不修改 Cursor 的其他配置。',
    verification: 'convention',
    effectiveWhen: '新会话启动时',
    detectionPaths: (homeDir, workspacePaths) => [
      path.join(homeDir, '.cursor'),
      ...workspacePaths.map((workspace) => path.join(workspace, '.cursor')),
    ],
    globalRoots: () => [
      {
        relative: ['.cursor', 'skills'],
        template: '~/.cursor/skills',
        label: 'Cursor 用户目录',
        rank: 400,
        materialize: true,
      },
    ],
    projectRoots: () => [
      {
        relative: ['.cursor', 'skills'],
        template: '<workspace>/.cursor/skills',
        label: '项目 Cursor 目录',
        rank: 100,
        materialize: true,
      },
    ],
  },
];

async function directoryExists(input: string): Promise<boolean> {
  try {
    const stat = await fs.stat(input);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

function runtimeRoots(
  specs: BuiltinRootSpec[],
  base: string,
  rootScope: 'global' | 'workspace',
  workspaceId: string | null,
): RootRuntime[] {
  return specs.map((spec) => ({
    rootPath: path.join(base, ...spec.relative),
    template: spec.template,
    label: spec.label,
    rank: spec.rank,
    materialize: spec.materialize,
    rootScope,
    workspaceId,
  }));
}

export function materializationForPlatform(platform: NodeJS.Platform = process.platform): 'junction' | 'symlink' {
  return platform === 'win32' ? 'junction' : 'symlink';
}

export async function buildAdapters(state: ConfigState, homeDir: string): Promise<AgentRuntime[]> {
  const materialization = materializationForPlatform();
  const workspacePaths = state.workspaces.map((workspace) => workspace.path);
  const adapters: AgentRuntime[] = [];

  for (const spec of BUILTINS) {
    const detection = await Promise.all(spec.detectionPaths(homeDir, workspacePaths).map(directoryExists));
    const detected = detection.some(Boolean);
    const globalRoots = runtimeRoots(spec.globalRoots(homeDir), homeDir, 'global', null);
    const projectTemplates: RootInfo[] = spec.projectRoots().map((item) => ({
      label: item.label,
      template: item.template,
      rank: item.rank,
      materialize: item.materialize,
    }));
    const projectRoots = new Map<string, RootRuntime[]>();
    for (const workspace of state.workspaces) {
      projectRoots.set(
        workspace.id,
        runtimeRoots(spec.projectRoots(), workspace.path, 'workspace', workspace.id),
      );
    }
    adapters.push({
      id: spec.id,
      name: spec.name,
      description: spec.description,
      builtin: true,
      detected,
      verification: spec.verification,
      effectiveWhen: spec.effectiveWhen,
      materialization,
      globalRoots,
      projectRoots,
      projectRootTemplates: projectTemplates,
    });
  }

  for (const custom of state.customAgents) {
    const globalRoot: RootRuntime = {
      rootPath: custom.globalDir,
      template: displayPath(custom.globalDir, homeDir),
      label: '自定义全局目录',
      rank: 400,
      materialize: true,
      rootScope: 'global',
      workspaceId: null,
    };
    const projectRoots = new Map<string, RootRuntime[]>();
    for (const workspace of state.workspaces) {
      projectRoots.set(workspace.id, [
        {
          rootPath: path.join(workspace.path, ...custom.projectSubdir.split('/')),
          template: `<workspace>/${custom.projectSubdir}`,
          label: '自定义项目目录',
          rank: 100,
          materialize: true,
          rootScope: 'workspace',
          workspaceId: workspace.id,
        },
      ]);
    }
    adapters.push({
      id: custom.id,
      name: custom.name,
      description: '用户自定义 Agent 适配器（未验证，按声明的目录物化）。',
      builtin: false,
      detected: true,
      verification: 'unverified',
      effectiveWhen: custom.effectiveWhen || '新会话启动时',
      materialization,
      globalRoots: [globalRoot],
      projectRoots,
      projectRootTemplates: [
        {
          label: '自定义项目目录',
          template: `<workspace>/${custom.projectSubdir}`,
          rank: 100,
          materialize: true,
        },
      ],
      custom: {
        globalDir: custom.globalDir,
        projectSubdir: custom.projectSubdir,
      },
    });
  }

  return adapters;
}

export function isAgentTargetable(agent: AgentRuntime): boolean {
  return !agent.builtin || agent.detected;
}

export function findAdapter(adapters: AgentRuntime[], agentId: string): AgentRuntime | undefined {
  return adapters.find((adapter) => adapter.id === agentId);
}

/**
 * Roots an Agent reads in a context, sorted by declared priority. A workspace
 * context reads project roots plus global roots. Global context reads only
 * user-level roots.
 */
export function getRootsForContext(
  adapter: AgentRuntime,
  scopeKey: string,
  workspaces: WorkspaceRecord[],
): RootRuntime[] {
  if (scopeKey === 'global') {
    return [...adapter.globalRoots].sort((a, b) => a.rank - b.rank);
  }
  const workspace = workspaces.find((item) => item.id === scopeKey);
  if (!workspace) return [];
  const project = adapter.projectRoots.get(workspace.id) ?? [];
  return [...project, ...adapter.globalRoots].sort((a, b) => a.rank - b.rank);
}

export function getPrimaryMaterializeRoot(
  adapter: AgentRuntime,
  scopeKey: string,
  workspaces: WorkspaceRecord[],
): MaterializeRoot | null {
  if (scopeKey === 'global') {
    const root = [...adapter.globalRoots]
      .filter((item) => item.materialize && item.rootScope === 'global')
      .sort((a, b) => a.rank - b.rank)[0];
    return root ? { rootPath: root.rootPath, label: root.label } : null;
  }
  const workspace = workspaces.find((item) => item.id === scopeKey);
  if (!workspace) return null;
  const project = (adapter.projectRoots.get(workspace.id) ?? [])
    .filter((item) => item.materialize)
    .sort((a, b) => a.rank - b.rank)[0];
  if (project) return { rootPath: project.rootPath, label: project.label };
  const fallback = [...adapter.globalRoots]
    .filter((item) => item.materialize)
    .sort((a, b) => a.rank - b.rank)[0];
  return fallback ? { rootPath: fallback.rootPath, label: fallback.label } : null;
}

export function getAllRootOccurrences(adapters: AgentRuntime[], workspaces: WorkspaceRecord[]): RootOccurrence[] {
  const occurrences: RootOccurrence[] = [];
  for (const adapter of adapters) {
    for (const root of [...adapter.globalRoots].sort((a, b) => a.rank - b.rank)) {
      occurrences.push({ agentId: adapter.id, scopeKey: 'global', root });
    }
    for (const workspace of workspaces) {
      for (const root of adapter.projectRoots.get(workspace.id) ?? []) {
        occurrences.push({ agentId: adapter.id, scopeKey: workspace.id, root });
      }
    }
  }
  return occurrences;
}

export function toAgentView(adapter: AgentRuntime): AgentView {
  const toRootInfo = (root: RootRuntime): RootInfo => ({
    label: root.label,
    template: root.template,
    rank: root.rank,
    materialize: root.materialize,
  });
  return {
    id: adapter.id,
    name: adapter.name,
    description: adapter.description,
    builtin: adapter.builtin,
    detected: adapter.detected,
    verification: adapter.verification,
    effectiveWhen: adapter.effectiveWhen,
    materialization: adapter.materialization,
    globalRoots: adapter.globalRoots.map(toRootInfo),
    projectRoots: adapter.projectRootTemplates,
    ...(adapter.custom ? { custom: adapter.custom } : {}),
  };
}

/** Project root path for a custom Agent and workspace, for UI hints and tests. */
export function resolveProjectRoot(workspace: WorkspaceRecord, projectSubdir: string): string {
  return path.join(workspace.path, ...projectSubdir.split('/'));
}
