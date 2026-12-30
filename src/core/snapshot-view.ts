import type {
  ActivationView,
  AgentView,
  EffectiveIndex,
  IssueSeverity,
  LocalDirView,
  SkillCopyView,
  SkillView,
  Snapshot,
  SourceCatalogSkill,
  SourceView,
  TrashEntryView,
  Workspace,
} from '@shared/contracts';
import type { ConfigState, RemoteSkillRecord, RemoteSourceRecord, WorkspaceRecord } from './store';
import type { SkillDefinition } from './skills';
import { shortCommit } from './paths';

/** Newest first for ISO timestamps; missing dates sort last. */
export function dateSortDesc(left: string | undefined, right: string | undefined): number {
  return (right ?? '').localeCompare(left ?? '');
}

/** Minimal fact shape the read model needs from an inventory claim. */
export interface SnapshotClaim {
  id: string;
  name: string;
  description: string;
  origin: 'remote' | 'local';
  ownerScope: string;
  homePath: string;
  definition: SkillDefinition;
  updatedAt: string;
  remote?: { record: RemoteSkillRecord; source?: RemoteSourceRecord };
  copies: Array<{
    homePath: string;
    managed: boolean;
    originPath?: string;
  }>;
  status: SkillView['status'];
  statusLabel: string;
  statusDetail?: string;
  managed?: boolean;
}

export interface SnapshotViewInput {
  revision: number;
  scannedAt: string;
  claims: readonly SnapshotClaim[];
  state: ConfigState;
  workspaces: readonly WorkspaceRecord[];
  agents: AgentView[];
  activations: ActivationView[];
  effective: EffectiveIndex;
  localDirs: LocalDirView[];
  existingSkills: readonly SkillView[];
  display: (input: string) => string;
  managedWorkspaceHomePath: (workspaceId: string, name: string) => string;
}

function sourceCatalogView(
  source: RemoteSourceRecord,
  remoteSkills: readonly RemoteSkillRecord[],
  shelfSkills: readonly SkillView[],
): SourceCatalogSkill[] {
  const owned = new Map(
    remoteSkills.filter((record) => record.sourceId === source.id).map((record) => [record.name, record]),
  );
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
    const existingRemote = remoteSkills.find((record) => record.name === item.name);
    const local = shelfSkills.find(
      (skill) => skill.ownerScope === 'global' && skill.origin === 'local' && skill.name === item.name,
    );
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

/** Assemble the renderer-facing snapshot from persisted facts and observed effective state. */
export function buildSnapshotView(input: SnapshotViewInput): Snapshot {
  const { state, display } = input;

  const skillViews: SkillView[] = [...input.claims]
    .map((claim) => {
      const source = claim.remote?.source;
      const remoteInfo = claim.remote
        ? {
            sourceId: claim.remote.record.sourceId,
            label: source?.label ?? claim.remote.record.sourceId,
            refLabel: source?.resolvedRef ?? '默认分支',
            pathInSource: claim.remote.record.pathInSource,
            commit: claim.remote.record.appliedCommit,
            commitShort: shortCommit(claim.remote.record.appliedCommit),
          }
        : undefined;
      const managedPath =
        claim.ownerScope !== 'global' ? input.managedWorkspaceHomePath(claim.ownerScope, claim.name) : undefined;
      const managed = Boolean(claim.managed || claim.remote);
      return {
        id: claim.id,
        name: claim.name,
        description: claim.description,
        origin: claim.origin,
        ownerScope: claim.ownerScope,
        placement: managed ? 'managed' : 'in-place',
        homePath: claim.homePath,
        homeDisplayPath: display(claim.homePath),
        ...(managedPath
          ? {
              managedHomePath: managedPath,
              managedHomeDisplayPath: display(managedPath),
            }
          : {}),
        ...(remoteInfo ? { remote: remoteInfo } : {}),
        status: claim.status,
        statusLabel: claim.statusLabel,
        ...(claim.statusDetail ? { statusDetail: claim.statusDetail } : {}),
        updatedAt: claim.updatedAt,
        invocation: claim.definition.invocation,
        copies: claim.copies.map(
          (copy): SkillCopyView => ({
            path: copy.homePath,
            displayPath: display(copy.homePath),
            managed: copy.managed,
            ...(copy.originPath
              ? { originPath: copy.originPath, originDisplayPath: display(copy.originPath) }
              : {}),
          }),
        ),
      } satisfies SkillView;
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }));

  const sourceViews: SourceView[] = state.sources.map((source) => {
    const installed = state.remoteSkills.filter((skill) => skill.sourceId === source.id);
    const commit = source.lastCommit;
    return {
      id: source.id,
      label: source.label,
      repoUrl: source.repoUrl,
      refLabel: source.resolvedRef || source.ref || '默认分支',
      resolvedRef: source.resolvedRef,
      ...(commit ? { lastCommit: commit, lastCommitShort: shortCommit(commit) } : {}),
      installedSkillNames: installed.map((skill) => skill.name),
      skills: sourceCatalogView(source, state.remoteSkills, input.existingSkills),
      ...(source.lastCheckedAt ? { lastCheckedAt: source.lastCheckedAt } : {}),
      ...(source.lastRefreshedAt ? { lastRefreshedAt: source.lastRefreshedAt } : {}),
      lastStatus: source.lastStatus,
      ...(source.lastError ? { lastError: source.lastError } : {}),
    };
  });

  const severityRank: Record<IssueSeverity, number> = { error: 0, warning: 1, info: 2 };
  const sortedIssues = [...state.issues].sort((a, b) => {
    if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
    if (a.status === 'open') {
      const rank = severityRank[a.severity] - severityRank[b.severity];
      if (rank !== 0) return rank;
      return dateSortDesc(a.updatedAt, b.updatedAt);
    }
    return dateSortDesc(a.resolvedAt ?? a.updatedAt, b.resolvedAt ?? b.updatedAt);
  });

  const trash: TrashEntryView[] = state.trash
    .map((entry) => {
      const workspace = state.workspaces.find((item) => item.id === entry.ownerScope);
      return {
        id: entry.id,
        skillId: entry.skillId,
        name: entry.name,
        description: entry.description,
        ownerScope: entry.ownerScope,
        ownerScopeLabel: entry.ownerScope === 'global' ? '全局' : (workspace?.name ?? '已移除的工作区'),
        originalHomePath: entry.originalHomePath,
        originalHomeDisplayPath: display(entry.originalHomePath),
        trashPath: entry.trashPath,
        trashDisplayPath: display(entry.trashPath),
        removedAt: entry.removedAt,
        ...(entry.extraCopies && entry.extraCopies.length > 0
          ? {
              extraCopies: entry.extraCopies.map((copy) => ({
                originalHomePath: copy.originalHomePath,
                originalHomeDisplayPath: display(copy.originalHomePath),
                trashPath: copy.trashPath,
                trashDisplayPath: display(copy.trashPath),
              })),
            }
          : {}),
      };
    })
    .sort((a, b) => dateSortDesc(a.removedAt, b.removedAt) || a.name.localeCompare(b.name));

  const workspaces: Workspace[] = input.workspaces.map((workspace) => ({
    id: workspace.id,
    name: workspace.name,
    path: workspace.path,
    displayPath: display(workspace.path),
    createdAt: workspace.createdAt,
  }));

  return {
    revision: input.revision,
    scannedAt: input.scannedAt,
    skills: skillViews,
    workspaces,
    agents: input.agents,
    activations: input.activations,
    effective: input.effective,
    sources: sourceViews,
    settings: {
      refreshIntervalMinutes: state.settings.refreshIntervalMinutes,
      closeToTray: state.settings.closeToTray,
      theme: state.settings.theme,
    },
    localDirs: input.localDirs,
    trash,
    issues: sortedIssues,
    ...(state.lastRefreshAt ? { lastRefreshAt: state.lastRefreshAt } : {}),
  };
}
