import fs from 'node:fs/promises';
import path from 'node:path';
import writeFileAtomic from 'write-file-atomic';
import { z } from 'zod';
import type {
  ActivationHealth,
  Issue,
  IssueAction,
  SettingsView,
  SourceLastStatus,
  ThemeSetting,
} from '@shared/contracts';
import { DEFAULT_REFRESH_INTERVAL_MINUTES, MAX_REFRESH_INTERVAL_MINUTES } from '@shared/contracts';
import type { ManifestEntry } from './skills';

export type RemoteSkillStatus =
  | 'ready'
  | 'drifted'
  | 'conflict'
  | 'update-failed'
  | 'upstream-removed'
  | 'local-retained';

export interface WorkspaceRecord {
  id: string;
  name: string;
  path: string;
  createdAt: string;
}

export interface CustomAgentRecord {
  id: string;
  name: string;
  globalDir: string;
  projectSubdir: string;
  effectiveWhen: string;
  createdAt: string;
}

export interface SourceCatalogRecord {
  name: string;
  pathInSource: string;
  description: string;
  skillFile: string;
}

export interface RemoteSourceRecord {
  id: string;
  owner: string;
  repo: string;
  label: string;
  repoUrl: string;
  /** Requested ref; null follows the default branch. */
  ref: string | null;
  resolvedRef: string;
  subPath: string | null;
  lastCommit?: string;
  lastCheckedAt?: string;
  lastRefreshedAt?: string;
  lastStatus: SourceLastStatus;
  lastError?: string;
  uninstalledUpstream: Array<{ name: string; pathInSource: string }>;
  /** Complete skill inventory of the repository at the last scan. */
  catalog: SourceCatalogRecord[];
  createdAt: string;
}

export interface RemoteSkillRecord {
  id: string;
  name: string;
  description: string;
  sourceId: string;
  pathInSource: string;
  homePath: string;
  installedAt: string;
  updatedAt: string;
  appliedCommit: string;
  manifest: ManifestEntry[];
  status: RemoteSkillStatus;
  statusDetail?: string;
  localOverride: boolean;
  upstreamRemoved: boolean;
  upstreamRemovedAcknowledged?: boolean;
  lastError?: string;
  lastCheckedAt?: string;
  pendingUpstreamCommit?: string;
  invocation: {
    modelInvocable: boolean | null;
    userInvocable: boolean | null;
    note: string;
  };
}

export interface ActivationTargetRecord {
  path: string;
  rootPath: string;
  rootLabel: string;
  rootScope: 'global' | 'workspace';
  workspaceId: string | null;
  createdBy: 'app' | 'existing';
  addedAt: string;
}

export interface ActivationRecord {
  id: string;
  skillId: string;
  skillName?: string;
  agentId: string;
  scopeKey: string;
  targets: ActivationTargetRecord[];
  createdAt: string;
}

export interface LocalSkillRecord {
  id: string;
  /**
   * Skill row this record belongs to when it is an extra managed copy.
   * Absent means the record is the row's primary copy (`id` is the row id).
   */
  skillId?: string;
  name: string;
  description: string;
  homePath: string;
  invocation: {
    modelInvocable: boolean | null;
    userInvocable: boolean | null;
    note: string;
  };
  /** Set when a previously workspace-adopted skill is explicitly kept in the global shelf. */
  keptInGlobal?: boolean;
  /** Provenance for records created by current adoption paths; legacy records leave it unset. */
  adoptedOrigin?: 'global';
  /** Original directory a managed copy was moved out of (set when adopted on demand). */
  originPath?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Workspace skill whose Home was moved out of the project Agent directory into
 * SkillShelf's managed library. The workspace keeps ownership; every Agent
 * sees the skill only through projections.
 */
export interface ManagedWorkspaceSkillRecord {
  id: string;
  /**
   * Skill row this record belongs to when it is an extra managed copy.
   * Absent means the record is the row's primary copy (`id` is the row id).
   */
  skillId?: string;
  ownerScope: string;
  name: string;
  description: string;
  homePath: string;
  /** Original project directory a managed Home was moved out of. */
  originPath?: string;
  invocation: {
    modelInvocable: boolean | null;
    userInvocable: boolean | null;
    note: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface SettingsRecord extends SettingsView {
  localDiscoveryDirs: string[];
}

/** An additional directory belonging to the same removed skill. */
export interface TrashExtraCopyRecord {
  trashPath: string;
  originalHomePath: string;
  managedKind?: 'local' | 'workspace';
  /** Managed record id to re-register when this copy lived in the library. */
  recordId?: string;
  originPath?: string;
  adoptedOrigin?: 'global';
  keptInGlobal?: boolean;
  description: string;
  invocation: {
    modelInvocable: boolean | null;
    userInvocable: boolean | null;
    note: string;
  };
}

/** A local skill directory moved off the shelf into the application recycle bin. */
export interface TrashEntryRecord {
  id: string;
  skillId: string;
  name: string;
  description: string;
  ownerScope: string;
  invocation: {
    modelInvocable: boolean | null;
    userInvocable: boolean | null;
    note: string;
  };
  /** Absolute location the directory is restored to. */
  originalHomePath: string;
  /** Absolute location inside `<data>/trash` that currently holds the directory. */
  trashPath: string;
  removedAt: string;
  /** Present when the removed skill lived in the managed library and must be re-registered on restore. */
  managedKind?: 'local' | 'workspace';
  /** Managed record id to re-register (defaults to `skillId` for older entries). */
  recordId?: string;
  originPath?: string;
  adoptedOrigin?: 'global';
  keptInGlobal?: boolean;
  /** Further directories of a skill that had more than one physical copy. */
  extraCopies?: TrashExtraCopyRecord[];
}

export interface ConfigState {
  schemaVersion: 1;
  settings: SettingsRecord;
  workspaces: WorkspaceRecord[];
  customAgents: CustomAgentRecord[];
  sources: RemoteSourceRecord[];
  remoteSkills: RemoteSkillRecord[];
  localSkills: LocalSkillRecord[];
  managedWorkspaceSkills: ManagedWorkspaceSkillRecord[];
  activations: ActivationRecord[];
  issues: Issue[];
  trash: TrashEntryRecord[];
  /** Paths skipped by local discovery; kept for configurations that predate the recycle bin. */
  ignoredLocalSkills: string[];
  lastRefreshAt?: string;
}

export const ISSUE_RETENTION = 80;
export const RESOLVED_ISSUE_RETENTION = 30;

export function defaultState(): ConfigState {
  return {
    schemaVersion: 1,
    settings: {
      refreshIntervalMinutes: DEFAULT_REFRESH_INTERVAL_MINUTES,
      closeToTray: true,
      theme: 'system',
      localDiscoveryDirs: [],
    },
    workspaces: [],
    customAgents: [],
    sources: [],
    remoteSkills: [],
    localSkills: [],
    managedWorkspaceSkills: [],
    activations: [],
    issues: [],
    trash: [],
    ignoredLocalSkills: [],
  };
}

const manifestEntrySchema = z.object({
  path: z.string(),
  sha256: z.string(),
  size: z.number().int().nonnegative(),
});

const activationTargetSchema = z.object({
  path: z.string(),
  rootPath: z.string(),
  rootLabel: z.string(),
  rootScope: z.enum(['global', 'workspace']),
  workspaceId: z.string().nullable(),
  createdBy: z.enum(['app', 'existing']),
  addedAt: z.string(),
});

const issueActionSchema = z.object({
  id: z.enum([
    'keep-local',
    'adopt-upstream',
    'retry-refresh',
    'acknowledge',
    'retry-activation',
    'forget-activation',
    'restore-to-workspace',
    'keep-in-global',
  ]),
  label: z.string(),
  tone: z.enum(['primary', 'danger', 'quiet']),
});

const issueSchema = z.object({
  id: z.string(),
  key: z.string(),
  kind: z.enum([
    'drift',
    'conflict',
    'update-failed',
    'source-failed',
    'upstream-removed',
    'activation-broken',
    'activation-blocked',
    'workspace-adoption',
  ]),
  severity: z.enum(['warning', 'error', 'info']),
  status: z.enum(['open', 'resolved']),
  title: z.string(),
  body: z.string(),
  sourceId: z.string().optional(),
  sourceLabel: z.string().optional(),
  skillId: z.string().optional(),
  skillName: z.string().optional(),
  agentId: z.string().optional(),
  scopeKey: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  resolvedAt: z.string().optional(),
  actions: z.array(issueActionSchema),
});

const configStateSchema = z.object({
  schemaVersion: z.literal(1),
  settings: z.object({
    refreshIntervalMinutes: z.number().int().min(0).max(MAX_REFRESH_INTERVAL_MINUTES),
    closeToTray: z.boolean(),
    theme: z.enum(['system', 'light', 'dark']),
    localDiscoveryDirs: z.array(z.string()),
  }),
  workspaces: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      path: z.string(),
      createdAt: z.string(),
    }),
  ),
  customAgents: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      globalDir: z.string(),
      projectSubdir: z.string(),
      effectiveWhen: z.string(),
      createdAt: z.string(),
    }),
  ),
  sources: z.array(
    z.object({
      id: z.string(),
      owner: z.string(),
      repo: z.string(),
      label: z.string(),
      repoUrl: z.string(),
      ref: z.string().nullable(),
      resolvedRef: z.string(),
      subPath: z.string().nullable(),
      lastCommit: z.string().optional(),
      lastCheckedAt: z.string().optional(),
      lastRefreshedAt: z.string().optional(),
      lastStatus: z.enum(['ok', 'attention', 'failed', 'never']),
      lastError: z.string().optional(),
      uninstalledUpstream: z.array(z.object({ name: z.string(), pathInSource: z.string() })),
      catalog: z
        .array(
          z.object({
            name: z.string(),
            pathInSource: z.string(),
            description: z.string(),
            skillFile: z.string(),
          }),
        )
        .default([]),
      createdAt: z.string(),
    }),
  ),
  remoteSkills: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      sourceId: z.string(),
      pathInSource: z.string(),
      homePath: z.string(),
      installedAt: z.string(),
      updatedAt: z.string(),
      appliedCommit: z.string(),
      manifest: z.array(manifestEntrySchema),
      status: z.enum([
        'ready',
        'drifted',
        'conflict',
        'update-failed',
        'upstream-removed',
        'local-retained',
      ]),
      statusDetail: z.string().optional(),
      localOverride: z.boolean(),
      upstreamRemoved: z.boolean(),
      upstreamRemovedAcknowledged: z.boolean().optional(),
      lastError: z.string().optional(),
      lastCheckedAt: z.string().optional(),
      pendingUpstreamCommit: z.string().optional(),
      invocation: z.object({
        modelInvocable: z.boolean().nullable(),
        userInvocable: z.boolean().nullable(),
        note: z.string(),
      }),
    }),
  ),
  localSkills: z
    .array(
      z.object({
        id: z.string(),
        skillId: z.string().optional(),
        name: z.string(),
        description: z.string(),
        homePath: z.string(),
        invocation: z.object({
          modelInvocable: z.boolean().nullable(),
          userInvocable: z.boolean().nullable(),
          note: z.string(),
        }),
        keptInGlobal: z.boolean().optional(),
        adoptedOrigin: z.enum(['global']).optional(),
        originPath: z.string().optional(),
        createdAt: z.string(),
        updatedAt: z.string(),
      }),
    )
    .default([]),
  managedWorkspaceSkills: z
    .array(
      z.object({
        id: z.string(),
        skillId: z.string().optional(),
        ownerScope: z.string(),
        name: z.string(),
        description: z.string(),
        homePath: z.string(),
        originPath: z.string().optional(),
        invocation: z.object({
          modelInvocable: z.boolean().nullable(),
          userInvocable: z.boolean().nullable(),
          note: z.string(),
        }),
        createdAt: z.string(),
        updatedAt: z.string(),
      }),
    )
    .default([]),
  activations: z.array(
    z.object({
      id: z.string(),
      skillId: z.string(),
      skillName: z.string().optional(),
      agentId: z.string(),
      scopeKey: z.string(),
      targets: z.array(activationTargetSchema),
      createdAt: z.string(),
    }),
  ),
  issues: z.array(issueSchema),
  trash: z
    .array(
      z.object({
        id: z.string(),
        skillId: z.string(),
        name: z.string(),
        description: z.string(),
        ownerScope: z.string(),
        invocation: z.object({
          modelInvocable: z.boolean().nullable(),
          userInvocable: z.boolean().nullable(),
          note: z.string(),
        }),
        originalHomePath: z.string(),
        trashPath: z.string(),
        removedAt: z.string(),
        managedKind: z.enum(['local', 'workspace']).optional(),
        recordId: z.string().optional(),
        originPath: z.string().optional(),
        adoptedOrigin: z.enum(['global']).optional(),
        keptInGlobal: z.boolean().optional(),
        extraCopies: z
          .array(
            z.object({
              trashPath: z.string(),
              originalHomePath: z.string(),
              managedKind: z.enum(['local', 'workspace']).optional(),
              recordId: z.string().optional(),
              originPath: z.string().optional(),
              adoptedOrigin: z.enum(['global']).optional(),
              keptInGlobal: z.boolean().optional(),
              description: z.string(),
              invocation: z.object({
                modelInvocable: z.boolean().nullable(),
                userInvocable: z.boolean().nullable(),
                note: z.string(),
              }),
            }),
          )
          .optional(),
      }),
    )
    .default([]),
  ignoredLocalSkills: z.array(z.string()).default([]),
  lastRefreshAt: z.string().optional(),
});

export function configPath(dataDir: string): string {
  return path.join(dataDir, 'config.json');
}

export interface LoadedConfig {
  state: ConfigState;
  recoveredFrom?: string;
  warning?: string;
}

export async function loadConfig(dataDir: string): Promise<LoadedConfig> {
  const file = configPath(dataDir);
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: defaultState() };
    }
    throw error;
  }
  try {
    const parsedJson: unknown = JSON.parse(raw);
    const result = configStateSchema.safeParse(parsedJson);
    if (!result.success) {
      throw new Error(result.error.issues[0]?.message ?? '配置结构不合法');
    }
    const state = result.data as ConfigState;
    if (state.issues.length > ISSUE_RETENTION) state.issues = state.issues.slice(-ISSUE_RETENTION);
    return { state };
  } catch (error) {
    const backup = path.join(dataDir, `config.corrupt-${Date.now()}.json`);
    await fs.rename(file, backup).catch(() => undefined);
    return {
      state: defaultState(),
      recoveredFrom: backup,
      warning: `配置文件无法读取，已备份为 ${path.basename(backup)} 并重新开始。原因：${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

export async function saveConfig(dataDir: string, state: ConfigState): Promise<void> {
  await fs.mkdir(dataDir, { recursive: true });
  const data = `${JSON.stringify(state, null, 2)}\n`;
  await new Promise<void>((resolve, reject) => {
    writeFileAtomic(configPath(dataDir), data, { encoding: 'utf8' }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export function pruneIssues(issues: Issue[]): Issue[] {
  const open = issues.filter((issue) => issue.status === 'open');
  const resolved = issues
    .filter((issue) => issue.status === 'resolved')
    .sort((a, b) => (a.resolvedAt ?? a.updatedAt).localeCompare(b.resolvedAt ?? b.updatedAt))
    .slice(-RESOLVED_ISSUE_RETENTION);
  return [...open, ...resolved];
}

export function newIssue(input: Omit<Issue, 'id' | 'createdAt' | 'updatedAt' | 'status'> & {
  id?: string;
  createdAt?: string;
  updatedAt?: string;
  actions: IssueAction[];
}): Issue {
  const now = new Date().toISOString();
  return {
    ...input,
    id: input.id ?? `issue_${Math.random().toString(36).slice(2, 12)}`,
    status: 'open',
    createdAt: input.createdAt ?? now,
    updatedAt: input.updatedAt ?? now,
  };
}

export type { ActivationHealth, Issue, IssueAction, ThemeSetting };
