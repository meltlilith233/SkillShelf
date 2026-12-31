import fs from 'node:fs/promises';
import type {
  ActivationHealth,
  ActivationTargetView,
  ActivationView,
  EffectiveIndex,
} from '@shared/contracts';
import type { AgentRuntime } from '../adapters';
import { errorMessage } from '../errors';
import { classifyLinkTarget, removeDirectoryLink } from '../fs-ops';
import {
  activationIssueKey,
  jsonEqual,
  resolveIssueByKey,
  skillIssueKey,
  upsertIssue,
} from '../issues';
import { shortCommit } from '../paths';
import { buildManifestFromDirectory, manifestEquals, type Manifest } from '../skills';
import { pruneIssues, type ConfigState, type WorkspaceRecord } from '../store';
import { statusLabel, type Claim } from './claims';
import { discoverInventory } from './discovery';
import { computeEffective } from './effective';

export interface ReconcileInventoryInput {
  state: ConfigState;
  adapters: AgentRuntime[];
  workspaces: WorkspaceRecord[];
  dataDir: string;
  defaultLocalDir: string;
  nowIso: string;
  pendingDirty: boolean;
  display: (input: string) => string;
  scopeLabel: (scopeKey: string) => string;
  agentName: (agentId: string) => string;
}

export interface ReconcileInventoryResult {
  claims: Claim[];
  activations: ActivationView[];
  effective: EffectiveIndex;
  dirty: boolean;
}

async function refreshRemoteClaimStatus(claim: Claim, dirtyRef: { value: boolean }): Promise<void> {
  if (!claim.remote) return;
  const record = claim.remote.record;
  const previous = {
    status: record.status,
    statusDetail: record.statusDetail,
  };
  if (record.localOverride) {
    record.status = 'local-retained';
    record.statusDetail = '已保留本地改动，自动更新已暂停。';
  } else if (record.upstreamRemoved) {
    record.status = 'upstream-removed';
    record.statusDetail = '上游已不再提供该技能；本地版本已保留，不会自动删除。';
  } else {
    let current: Manifest | null = null;
    let readableError: string | undefined;
    try {
      current = await buildManifestFromDirectory(claim.homePath);
    } catch (error) {
      readableError = `本地本体无法读取：${errorMessage(error)}`;
    }
    const drifted = !current || !manifestEquals(current, record.manifest);
    if (drifted) {
      const pending = record.pendingUpstreamCommit !== undefined;
      record.status = pending ? 'conflict' : 'drifted';
      record.statusDetail =
        readableError ??
        (pending
          ? '本地改动与上游更新冲突；自动更新已暂停，等待处理。'
          : '检测到本地改动；自动更新已暂停，等待处理。');
    } else if (record.lastError) {
      record.status = 'update-failed';
      record.statusDetail = `更新失败，上一版本仍可用：${record.lastError}`;
    } else if (record.status === 'drifted' || record.status === 'conflict' || record.status === 'update-failed') {
      record.status = 'ready';
      record.statusDetail = undefined;
      record.pendingUpstreamCommit = undefined;
    }
  }
  claim.status = record.status;
  claim.statusLabel = statusLabel(record.status);
  claim.statusDetail = record.statusDetail;
  if (!jsonEqual(previous, { status: record.status, statusDetail: record.statusDetail })) {
    dirtyRef.value = true;
  }
}

function syncRemoteIssue(state: ConfigState, claim: Claim, nowIso: string): boolean {
  if (!claim.remote) return false;
  const record = claim.remote.record;
  const source = claim.remote.source;
  const key = skillIssueKey(record.id);
  const context = {
    key,
    sourceId: record.sourceId,
    sourceLabel: source?.label,
    skillId: record.id,
    skillName: claim.name,
  };
  if (record.status === 'drifted') {
    return upsertIssue(
      state,
      {
        ...context,
        kind: 'drift',
        severity: 'warning',
        title: `「${claim.name}」有未应用的本地改动`,
        body:
          record.statusDetail ??
          '本地本体与上次应用的版本不一致，自动更新已暂停。可以保留本地改动，或用上游版本覆盖。',
        actions: [
          { id: 'keep-local', label: '保留本地', tone: 'primary' },
          { id: 'adopt-upstream', label: '采用上游…', tone: 'danger' },
        ],
      },
      nowIso,
    );
  }
  if (record.status === 'conflict') {
    const pending = record.pendingUpstreamCommit ? `（${shortCommit(record.pendingUpstreamCommit)}）` : '';
    return upsertIssue(
      state,
      {
        ...context,
        kind: 'conflict',
        severity: 'warning',
        title: `「${claim.name}」的本地改动与上游更新冲突`,
        body: `上游已有更新${pending}，但本地本体也有改动。自动更新已暂停。请保留本地改动，或采用上游版本——后者会覆盖这些本地改动。`,
        actions: [
          { id: 'keep-local', label: '保留本地', tone: 'primary' },
          { id: 'adopt-upstream', label: '采用上游…', tone: 'danger' },
        ],
      },
      nowIso,
    );
  }
  if (record.status === 'update-failed') {
    return upsertIssue(
      state,
      {
        ...context,
        kind: 'update-failed',
        severity: 'warning',
        title: `「${claim.name}」更新失败，上一版本仍然可用`,
        body: record.lastError ?? record.statusDetail ?? '上游更新未通过校验或未能写入，已保留上一个可用版本。',
        actions: [],
      },
      nowIso,
    );
  }
  if (record.status === 'upstream-removed') {
    return upsertIssue(
      state,
      {
        ...context,
        kind: 'upstream-removed',
        severity: 'info',
        title: `「${claim.name}」已从上游移除`,
        body: '该技能仍保留在本地技能库，现有激活不受影响；SkillShelf 不会自动删除它。',
        actions: [],
      },
      nowIso,
    );
  }
  return resolveIssueByKey(state, key, nowIso);
}

export async function reconcileInventory(input: ReconcileInventoryInput): Promise<ReconcileInventoryResult> {
  const { state, adapters, workspaces, dataDir, defaultLocalDir, nowIso, display, scopeLabel, agentName } = input;
  const discovered = await discoverInventory({
    state,
    adapters,
    workspaces,
    dataDir,
    defaultLocalDir,
    nowIso,
    display,
  });
  const { claimsById, rootCache } = discovered;
  const dirty = { value: input.pendingDirty || discovered.dirty };

  // 5. Refresh derived remote status (drift/conflict/removed) and ensure its
  // issue state mirrors reality.
  for (const claim of claimsById.values()) {
    if (!claim.remote) continue;
    await refreshRemoteClaimStatus(claim, dirty);
    if (syncRemoteIssue(state, claim, nowIso)) dirty.value = true;
  }

  // 6. Verify every recorded projection against the filesystem and reconcile
  // the record with reality. Missing projections are forgotten automatically;
  // only occupied targets need a decision from the user.
  const activationViews: ActivationView[] = [];
  const activationHealth = new Map<string, ActivationView>();
  for (const record of [...state.activations]) {
    const claim = claimsById.get(record.skillId);
    const issueKey = activationIssueKey(record.skillId, record.agentId, record.scopeKey);
    if (!claim) {
      // The Home no longer exists in the inventory. Clean up only clearly
      // dangling links created by us; never touch valid or unmanaged paths.
      for (const target of record.targets) {
        if (target.createdBy !== 'app') continue;
        try {
          const stat = await fs.lstat(target.path);
          if (stat.isSymbolicLink()) {
            try {
              await fs.realpath(target.path);
            } catch {
              await removeDirectoryLink(target.path).catch(() => undefined);
            }
          }
        } catch {
          // already gone
        }
      }
      const index = state.activations.findIndex((item) => item.id === record.id);
      if (index >= 0) state.activations.splice(index, 1);
      if (resolveIssueByKey(state, issueKey, nowIso)) dirty.value = true;
      dirty.value = true;
      continue;
    }
    const targets: ActivationTargetView[] = [];
    const keptTargets: typeof record.targets = [];
    let active = 0;
    for (const target of record.targets) {
      const status = await classifyLinkTarget(
        target.path,
        claim.copies.map((copy) => copy.homePath),
      );
      if (status.status === 'missing') {
        // The projection is gone. Drop it from the record; remove our own
        // dangling link if one is left behind, never other files.
        if (target.createdBy === 'app') {
          try {
            const stat = await fs.lstat(target.path);
            if (stat.isSymbolicLink()) {
              try {
                await fs.realpath(target.path);
              } catch {
                await removeDirectoryLink(target.path).catch(() => undefined);
              }
            }
          } catch {
            // already gone
          }
        }
        continue;
      }
      keptTargets.push(target);
      if (status.status === 'active') active += 1;
      targets.push({
        path: target.path,
        displayPath: display(target.path),
        rootPath: target.rootPath,
        rootLabel: target.rootLabel,
        rootScope: target.rootScope,
        workspaceId: target.workspaceId,
        createdBy: target.createdBy,
        status: status.status,
        ...(status.status !== 'active' ? { message: status.message } : {}),
      });
    }
    if (keptTargets.length !== record.targets.length) {
      record.targets = keptTargets;
      dirty.value = true;
    }
    if (keptTargets.length === 0) {
      // Every recorded projection is gone; forget the stale relation so the
      // shelf reflects the real state without asking for confirmation.
      const index = state.activations.findIndex((item) => item.id === record.id);
      if (index >= 0) {
        state.activations.splice(index, 1);
        dirty.value = true;
      }
      if (resolveIssueByKey(state, issueKey, nowIso)) dirty.value = true;
      continue;
    }
    let health: ActivationHealth;
    if (active === targets.length) health = 'active';
    else if (active > 0) health = 'partial';
    else health = 'blocked';
    const message =
      health === 'active'
        ? '投影已验证。'
        : health === 'partial'
          ? `${active}/${targets.length} 个投影有效，其余投影被占用。`
          : '目标位置被占用，投影未写入或已被替换。';
    const view: ActivationView = {
      id: record.id,
      skillId: record.skillId,
      agentId: record.agentId,
      scopeKey: record.scopeKey,
      status: health,
      message,
      targets,
      createdAt: record.createdAt,
    };
    activationViews.push(view);
    activationHealth.set(activationIssueKey(record.skillId, record.agentId, record.scopeKey), view);

    const key = activationIssueKey(record.skillId, record.agentId, record.scopeKey);
    if (health === 'active') {
      if (resolveIssueByKey(state, key, nowIso)) dirty.value = true;
    } else {
      const notes = targets
        .filter((target) => target.status !== 'active')
        .map((target) => `${target.displayPath}：${target.message ?? '目标被占用'}`)
        .join('；');
      const scope = scopeLabel(record.scopeKey);
      const issueTitle =
        health === 'partial'
          ? `「${claim.name}」的部分投影未生效`
          : `「${claim.name}」的投影被阻塞`;
      if (
        upsertIssue(
          state,
          {
            key,
            kind: 'activation-blocked',
            severity: 'warning',
            title: issueTitle,
            body: `${agentName(record.agentId)} · ${scope}：${notes || message}`,
            sourceId: claim.remote?.record.sourceId,
            sourceLabel: claim.remote?.source?.label,
            skillId: claim.id,
            skillName: claim.name,
            agentId: record.agentId,
            scopeKey: record.scopeKey,
            actions: [],
          },
          nowIso,
        )
      ) {
        dirty.value = true;
      }
    }
  }

  // 7. Derive effective visibility from real root directories.
  const effective = await computeEffective(
    [...claimsById.values()],
    adapters,
    workspaces,
    activationViews,
    rootCache,
    { display: (input) => display(input) },
  );

  const prunedIssues = pruneIssues(state.issues);
  if (prunedIssues.length !== state.issues.length) {
    state.issues = prunedIssues;
    dirty.value = true;
  }

  return {
    claims: [...claimsById.values()],
    activations: activationViews,
    effective,
    dirty: dirty.value,
  };
}
