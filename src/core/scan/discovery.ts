import fs from 'node:fs/promises';
import path from 'node:path';
import type { LocalDirView } from '@shared/contracts';
import { getAllRootOccurrences, type AgentRuntime } from '../adapters';
import { copyRecordRowId } from '../copy-model';
import { jsonEqual } from '../issues';
import { isSameOrInside, localSkillId, pathKey, samePath, workspaceSkillId } from '../paths';
import { buildManifestFromDirectory, type Manifest } from '../skills';
import type { ConfigState, LocalSkillRecord, WorkspaceRecord } from '../store';
import { addActivationTarget } from './activation-targets';
import {
  addClaimCopy,
  findClaimCopy,
  makeClaimCopy,
  managedWorkspaceRowIds,
  normalizeClaimCopies,
  SCOPE_GLOBAL,
  statusLabel,
  type Claim,
} from './claims';
import {
  inspectLinkedDirectory,
  inspectPlainDirectory,
  loadRootEntries,
  type RootEntryInfo,
} from './inspection';

export interface DiscoverInventoryInput {
  state: ConfigState;
  adapters: AgentRuntime[];
  workspaces: WorkspaceRecord[];
  dataDir: string;
  defaultLocalDir: string;
  nowIso: string;
  display: (input: string) => string;
}

export interface DiscoverInventoryResult {
  claims: Map<string, Claim>;
  claimsById: Map<string, Claim>;
  rootCache: Map<string, Map<string, RootEntryInfo>>;
  dirty: boolean;
}

export function getLocalDirSpecs(
  state: ConfigState,
  defaultLocalDir: string,
): Array<{ path: string; isDefault: boolean }> {
  const specs: Array<{ path: string; isDefault: boolean }> = [
    { path: defaultLocalDir, isDefault: true },
  ];
  for (const configured of state.settings.localDiscoveryDirs) {
    specs.push({ path: configured, isDefault: false });
  }
  const seen = new Set<string>();
  return specs.filter((spec) => {
    const key = pathKey(spec.path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function localDirViews(
  state: ConfigState,
  defaultLocalDir: string,
  display: (input: string) => string,
): Promise<LocalDirView[]> {
  const views: LocalDirView[] = [];
  for (const spec of getLocalDirSpecs(state, defaultLocalDir)) {
    const exists = await fs
      .stat(spec.path)
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    views.push({
      path: spec.path,
      displayPath: display(spec.path),
      isDefault: spec.isDefault,
      exists,
    });
  }
  return views;
}

async function scanLocalDiscoveryDirectory(params: {
  dir: string;
  claims: Map<string, Claim>;
  claimsById: Map<string, Claim>;
  rootPaths: string[];
  nowIso: string;
  dataDir: string;
}): Promise<void> {
  const { dir, claims, claimsById, rootPaths, nowIso, dataDir } = params;
  const dirStat = await fs.stat(dir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) return;
  const dirReal = await fs.realpath(dir).catch(() => path.resolve(dir));

  const consider = async (candidate: string, viaLink: boolean): Promise<void> => {
    let real: string;
    try {
      real = await fs.realpath(candidate);
      const stat = await fs.stat(real);
      if (!stat.isDirectory()) return;
    } catch {
      return;
    }
    if (isSameOrInside(dataDir, real)) return;
    // Skills physically inside the scanned shared root (e.g. ~/.agents/skills)
    // belong here; links that resolve into a different Agent root do not.
    if (rootPaths.some((root) => isSameOrInside(root, real) && !isSameOrInside(dirReal, root))) return;
    const inspection = await inspectPlainDirectory(real);
    if (inspection.kind === 'not-directory') return;
    if (inspection.kind === 'invalid' || !inspection.definition) {
      return;
    }
    const definition = inspection.definition;
    let manifest: Manifest;
    try {
      manifest = await buildManifestFromDirectory(real);
      if (!manifest.some((entry) => entry.path === 'SKILL.md')) throw new Error('清单缺少 SKILL.md');
    } catch {
      return;
    }
    const existing = claims.get(definition.name);
    let updatedAt = nowIso;
    try {
      const skillStat = await fs.stat(path.join(real, 'SKILL.md'));
      updatedAt = skillStat.mtime.toISOString();
    } catch {
      // keep scan timestamp
    }
    if (existing) {
      if (existing.origin === 'local' && existing.ownerScope === SCOPE_GLOBAL) {
        // Another real directory with the same local skill name: a further
        // copy of the same skill row.
        addClaimCopy(
          existing,
          makeClaimCopy(existing, { homePath: real, homeRealPath: real, managed: false, definition, updatedAt }),
        );
        return;
      }
      if (existing.copies.some((copy) => samePath(copy.homeRealPath, real))) return;
      return;
    }
    const id = localSkillId(real);
    const claim: Claim = {
      id,
      name: definition.name,
      description: definition.description,
      origin: 'local',
      ownerScope: SCOPE_GLOBAL,
      homePath: real,
      homeRealPath: real,
      definition,
      updatedAt,
      copies: [],
      status: 'ready',
      statusLabel: statusLabel('ready'),
    };
    claim.copies.push(makeClaimCopy(claim, { managed: false }));
    claims.set(claim.name, claim);
    claimsById.set(claim.id, claim);
    void viaLink;
    void manifest;
  };

  const rootSkill = await inspectPlainDirectory(dir);
  if (rootSkill.kind === 'skill' && rootSkill.definition) {
    await consider(dir, false);
    return;
  }
  let dirents;
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const sorted = dirents.filter((entry) => !entry.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name));
  for (const dirent of sorted) {
    const child = path.join(dir, dirent.name);
    let stat;
    try {
      stat = await fs.stat(child);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    await consider(child, dirent.isSymbolicLink());
  }
}

export function ensureLocalSkillRecord(state: ConfigState, claim: Claim, nowIso: string): boolean {
  const invocation = {
    modelInvocable: claim.definition.invocation.modelInvocable,
    userInvocable: claim.definition.invocation.userInvocable,
    note: claim.definition.invocation.note,
  };
  const existing = state.localSkills.find(
    (record) => record.id === claim.id || samePath(record.homePath, claim.homePath),
  );
  if (existing) {
    const changed =
      existing.name !== claim.name ||
      existing.description !== claim.description ||
      existing.homePath !== claim.homePath ||
      !jsonEqual(existing.invocation, invocation);
    if (changed) {
      existing.name = claim.name;
      existing.description = claim.description;
      existing.homePath = claim.homePath;
      existing.invocation = invocation;
      existing.updatedAt = nowIso;
      return true;
    }
    return false;
  }
  const record: LocalSkillRecord = {
    id: claim.id,
    name: claim.name,
    description: claim.description,
    homePath: claim.homePath,
    invocation,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  state.localSkills.push(record);
  return true;
}

export async function discoverInventory(input: DiscoverInventoryInput): Promise<DiscoverInventoryResult> {
  const { state, adapters, workspaces, dataDir, defaultLocalDir, nowIso } = input;
  const dirty = { value: false };
  const claims = new Map<string, Claim>();
  const claimsById = new Map<string, Claim>();
  const workspaceClaims = new Map<string, Map<string, Claim>>();
  const rootCache = new Map<string, Map<string, RootEntryInfo>>();
  const occurrences = getAllRootOccurrences(adapters, workspaces);
  const rootPaths = [...new Set(occurrences.map((occurrence) => occurrence.root.rootPath))];

  const workspaceClaimsFor = (workspaceId: string): Map<string, Claim> => {
    let map = workspaceClaims.get(workspaceId);
    if (!map) {
      map = new Map();
      workspaceClaims.set(workspaceId, map);
    }
    return map;
  };

  // 1. Remote records own their names before any local scanning, preventing a
  // stray local copy from hijacking an installed remote skill.
  for (const record of state.remoteSkills) {
    if (claims.has(record.name)) continue;
    const source = state.sources.find((item) => item.id === record.sourceId);
    const homeRealPath = await fs.realpath(record.homePath).catch(() => path.resolve(record.homePath));
    const claim: Claim = {
      id: record.id,
      name: record.name,
      description: record.description,
      origin: 'remote',
      ownerScope: SCOPE_GLOBAL,
      homePath: record.homePath,
      homeRealPath,
      definition: {
        name: record.name,
        description: record.description,
        invocation: { readOnly: true, ...record.invocation },
      },
      updatedAt: record.updatedAt,
      remote: { record, source },
      copies: [],
      status: record.status,
      statusLabel: statusLabel(record.status),
      statusDetail: record.statusDetail,
      managed: true,
    };
    claim.copies.push(makeClaimCopy(claim, { managed: true }));
    claims.set(claim.name, claim);
    claimsById.set(claim.id, claim);
  }

  // 1b. Seeded local records are global-shelf skills whose Home lives in the
  // managed library or in a discovery directory. They remain in the global
  // shelf even after their last projection is disabled or their link removed.
  for (const localRecord of [...state.localSkills]) {
    const real = await fs.realpath(localRecord.homePath).catch(() => null);
    if (!real) {
      state.localSkills = state.localSkills.filter((item) => item.id !== localRecord.id);
      dirty.value = true;
      continue;
    }
    const inspection = await inspectPlainDirectory(real);
    if (inspection.kind !== 'skill' || !inspection.definition) {
      state.localSkills = state.localSkills.filter((item) => item.id !== localRecord.id);
      dirty.value = true;
      continue;
    }
    const definition = inspection.definition;
    const rowId = copyRecordRowId(localRecord);
    const existing = claims.get(definition.name);
    if (existing) {
      if (existing.origin === 'remote') {
        continue;
      }
      if (existing.copies.some((copy) => samePath(copy.homeRealPath, real))) continue;
      const rowKey = copyRecordRowId(localRecord);
      if (existing.id === rowKey || claimsById.get(rowKey) === existing) {
        addClaimCopy(
          existing,
          makeClaimCopy(existing, {
            homePath: real,
            homeRealPath: real,
            managed: true,
            definition,
            updatedAt: localRecord.updatedAt,
            recordId: localRecord.id,
            originPath: localRecord.originPath,
          }),
        );
        continue;
      }
      continue;
    }
    const claim: Claim = {
      id: rowId,
      name: definition.name,
      description: definition.description,
      origin: 'local',
      ownerScope: SCOPE_GLOBAL,
      homePath: real,
      homeRealPath: real,
      definition,
      updatedAt: localRecord.updatedAt,
      copies: [],
      status: 'ready',
      statusLabel: statusLabel('ready'),
      managed: true,
    };
    claim.copies.push(
      makeClaimCopy(claim, {
        managed: true,
        definition,
        updatedAt: localRecord.updatedAt,
        recordId: localRecord.id,
        originPath: localRecord.originPath,
      }),
    );
    claims.set(claim.name, claim);
    claimsById.set(claim.id, claim);
    ensureLocalSkillRecord(state, claim, nowIso);
  }

  // 2. Auto-discover local skills in ~/.agents/skills and configured local folders.
  for (const spec of getLocalDirSpecs(state, defaultLocalDir)) {
    const stat = await fs.stat(spec.path).catch(() => null);
    if (!stat?.isDirectory()) continue;
    const overlappingRoot = rootPaths.find((root) => isSameOrInside(root, spec.path));
    // The default ~/.agents/skills directory is itself a shared Agent root;
    // scan it in place instead of flagging overlap. Nested directories inside
    // another Agent root stay skipped.
    if (overlappingRoot && !samePath(overlappingRoot, spec.path)) {
      continue;
    }
    await scanLocalDiscoveryDirectory({
      dir: spec.path,
      claims,
      claimsById,
      rootPaths,
      nowIso,
      dataDir,
    });
  }

  // 3. Real local skill directories found directly inside GLOBAL Agent
  // roots are indexed in place, read-only. Nothing is moved, copied, linked
  // or recorded; they are only taken under management when the user asks
  // to stop or re-scope them.
  for (const occurrence of occurrences) {
    if (occurrence.scopeKey !== SCOPE_GLOBAL) continue;
    const entries = await loadRootEntries(occurrence.root.rootPath, rootCache);
    const sortedEntries = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sortedEntries) {
      if (entry.isSymbolicLink || !entry.isDirectory) continue;
      const real = await fs.realpath(entry.path).catch(() => path.resolve(entry.path));
      const existing = claims.get(entry.name);
      if (existing && existing.origin === 'remote') continue;
      if (existing && existing.copies.some((copy) => samePath(copy.homeRealPath, real))) continue;
      const inspection = await inspectPlainDirectory(real);
      if (inspection.kind === 'not-directory') continue;
      if (inspection.kind === 'invalid' || !inspection.definition) {
        continue;
      }
      const definition = inspection.definition;
      if (definition.name !== entry.name) {
        continue;
      }
      if (claims.has(definition.name) && !existing) continue;
      let updatedAt = nowIso;
      try {
        const skillStat = await fs.stat(path.join(real, 'SKILL.md'));
        updatedAt = skillStat.mtime.toISOString();
      } catch {
        // keep scan timestamp
      }
      if (existing) {
        if (existing.ownerScope === SCOPE_GLOBAL && existing.origin === 'local') {
          addClaimCopy(
            existing,
            makeClaimCopy(existing, {
              homePath: real,
              homeRealPath: real,
              managed: false,
              definition,
              updatedAt,
            }),
          );
        }
        continue;
      }
      const id = localSkillId(real);
      const claim: Claim = {
        id,
        name: definition.name,
        description: definition.description,
        origin: 'local',
        ownerScope: SCOPE_GLOBAL,
        homePath: real,
        homeRealPath: real,
        definition,
        updatedAt,
        copies: [],
        status: 'ready',
        statusLabel: statusLabel('ready'),
      };
      claim.copies.push(makeClaimCopy(claim, { managed: false }));
      claims.set(claim.name, claim);
      claimsById.set(claim.id, claim);
    }
  }

  // 3b. Workspace roots are indexed read-only: a real skill directory stays
  // where it is and becomes a skill owned by that workspace. Nothing is moved,
  // copied into the library, or linked on registration.
  const workspaceRowIds = managedWorkspaceRowIds(state.managedWorkspaceSkills);
  for (const occurrence of occurrences) {
    if (occurrence.scopeKey === SCOPE_GLOBAL) continue;
    const workspaceId = occurrence.scopeKey;
    const ownerClaims = workspaceClaimsFor(workspaceId);
    const entries = await loadRootEntries(occurrence.root.rootPath, rootCache);
    const sortedEntries = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sortedEntries) {
      if (entry.isSymbolicLink || !entry.isDirectory) continue;
      const real = await fs.realpath(entry.path).catch(() => path.resolve(entry.path));
      // Another Agent root in the same project may legitimately carry its
      // own copy of the same skill name; every valid directory is a real copy
      // of the same skill row.
      if (ownerClaims.has(entry.name)) {
        const owner = ownerClaims.get(entry.name)!;
        if (owner.copies.some((copy) => samePath(copy.homeRealPath, real))) continue;
        const inspection = await inspectPlainDirectory(real);
        if (inspection.kind === 'skill' && inspection.definition?.name === entry.name) {
          let updatedAt = nowIso;
          try {
            const stat = await fs.stat(path.join(real, 'SKILL.md'));
            updatedAt = stat.mtime.toISOString();
          } catch {
            // keep scan timestamp
          }
          addClaimCopy(
            owner,
            makeClaimCopy(owner, {
              homePath: real,
              homeRealPath: real,
              managed: false,
              definition: inspection.definition,
              updatedAt,
            }),
          );
        }
        continue;
      }
      const inspection = await inspectPlainDirectory(real);
      if (inspection.kind === 'not-directory') continue;
      if (inspection.kind === 'invalid' || !inspection.definition) {
        continue;
      }
      const definition = inspection.definition;
      if (definition.name !== entry.name) {
        continue;
      }
      let updatedAt = nowIso;
      try {
        const stat = await fs.stat(path.join(real, 'SKILL.md'));
        updatedAt = stat.mtime.toISOString();
      } catch {
        // keep scan timestamp
      }
      const rowId = workspaceRowIds.get(`${workspaceId}\u0000${definition.name}`);
      const id = rowId ?? workspaceSkillId(workspaceId, real);
      const claim: Claim = {
        id,
        name: definition.name,
        description: definition.description,
        origin: 'local',
        ownerScope: workspaceId,
        homePath: real,
        homeRealPath: real,
        definition,
        updatedAt,
        copies: [],
        status: 'ready',
        statusLabel: statusLabel('ready'),
      };
      claim.copies.push(makeClaimCopy(claim, { managed: false }));
      ownerClaims.set(claim.name, claim);
      claimsById.set(claim.id, claim);
    }
  }

  // 3c. Managed workspace Homes live in SkillShelf's library after an explicit
  // native adoption. They are loaded from config records instead of project
  // roots and stay owned by their workspace.
  for (const record of [...state.managedWorkspaceSkills]) {
    const workspace = state.workspaces.find((item) => item.id === record.ownerScope);
    const dropRecord = (): void => {
      state.managedWorkspaceSkills = state.managedWorkspaceSkills.filter(
        (item) => item.id !== record.id,
      );
      dirty.value = true;
    };
    if (!workspace) {
      dropRecord();
      continue;
    }
    const real = await fs.realpath(record.homePath).catch(() => null);
    if (!real) {
      dropRecord();
      continue;
    }
    const inspection = await inspectPlainDirectory(real);
    if (inspection.kind !== 'skill' || !inspection.definition || inspection.definition.name !== record.name) {
      dropRecord();
      continue;
    }
    const definition = inspection.definition;
    const invocation = {
      modelInvocable: definition.invocation.modelInvocable,
      userInvocable: definition.invocation.userInvocable,
      note: definition.invocation.note,
    };
    if (
      record.homePath !== real ||
      record.description !== definition.description ||
      !jsonEqual(record.invocation, invocation)
    ) {
      record.homePath = real;
      record.description = definition.description;
      record.invocation = invocation;
      record.updatedAt = nowIso;
      dirty.value = true;
    }
    const ownerClaims = workspaceClaimsFor(workspace.id);
    const existing = ownerClaims.get(record.name);
    let updatedAt = record.updatedAt;
    try {
      const skillStat = await fs.stat(path.join(real, 'SKILL.md'));
      updatedAt = skillStat.mtime.toISOString();
    } catch {
      // keep record timestamp
    }
    if (existing) {
      if (record.id !== existing.id && record.skillId !== existing.id) {
        record.skillId = existing.id;
        dirty.value = true;
      }
      addClaimCopy(
        existing,
        makeClaimCopy(existing, {
          homePath: real,
          homeRealPath: real,
          managed: true,
          originPath: record.originPath,
          recordId: record.id,
          definition,
          updatedAt,
        }),
      );
      continue;
    }
    const rowId = copyRecordRowId(record);
    const claim: Claim = {
      id: rowId,
      name: definition.name,
      description: definition.description,
      origin: 'local',
      ownerScope: workspace.id,
      homePath: real,
      homeRealPath: real,
      definition,
      updatedAt,
      copies: [],
      status: 'ready',
      statusLabel: statusLabel('ready'),
      managed: true,
    };
    claim.copies.push(
      makeClaimCopy(claim, {
        homePath: real,
        homeRealPath: real,
        managed: true,
        originPath: record.originPath,
        recordId: record.id,
        definition,
        updatedAt,
      }),
    );
    ownerClaims.set(claim.name, claim);
    claimsById.set(claim.id, claim);
  }

  for (const claim of claimsById.values()) {
    normalizeClaimCopies(claim);
  }

  // 4. Respect pre-existing links in Agent roots: adopt them as projections
  // of the matching global or workspace skill (or, when they point at an
  // unknown valid skill, as a skill Home at the link target).
  for (const occurrence of occurrences) {
    const entries = await loadRootEntries(occurrence.root.rootPath, rootCache);
    const sortedEntries = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sortedEntries) {
      if (!entry.isSymbolicLink) continue;
      const inspection = await inspectLinkedDirectory(entry.path);
      if (inspection.kind === 'missing' || inspection.kind === 'not-directory') continue;
      if (inspection.kind === 'invalid' || !inspection.definition) continue;
      const definition = inspection.definition;
      if (definition.name !== entry.name) {
        continue;
      }
      let real: string;
      try {
        real = await fs.realpath(entry.path);
      } catch {
        continue;
      }
      const inWorkspace = occurrence.scopeKey !== SCOPE_GLOBAL;
      const ownerClaims = inWorkspace ? workspaceClaimsFor(occurrence.scopeKey) : undefined;

      // Any existing link pointing at a known Home is a projection of that
      // skill in the scope where the link sits, regardless of which shelf
      // owns the skill (a global-shelf skill can be enabled in a workspace
      // and a workspace skill can be enabled globally).
      const homeOwner = [...claimsById.values()].find((item) =>
        item.copies.some((copy) => samePath(copy.homeRealPath, real)),
      );
      if (homeOwner) {
        if (
          addActivationTarget(state, {
            skillId: homeOwner.id,
            skillName: homeOwner.name,
            agentId: occurrence.agentId,
            scopeKey: occurrence.scopeKey,
            targetPath: entry.path,
            root: occurrence.root,
            createdBy: 'existing',
            nowIso,
          })
        ) {
          dirty.value = true;
        }
        continue;
      }

      const globalExisting = claims.get(definition.name);
      const ownerExisting = ownerClaims?.get(definition.name);
      if (ownerExisting) {
        if (findClaimCopy(ownerExisting, real)) {
          if (
            addActivationTarget(state, {
              skillId: ownerExisting.id,
              skillName: ownerExisting.name,
              agentId: occurrence.agentId,
              scopeKey: occurrence.scopeKey,
              targetPath: entry.path,
              root: occurrence.root,
              createdBy: 'existing',
              nowIso,
            })
          ) {
            dirty.value = true;
          }
        }
        continue;
      }
      if (globalExisting && !inWorkspace) continue;

      let manifest: Manifest;
      try {
        manifest = await buildManifestFromDirectory(real);
        if (!manifest.some((item) => item.path === 'SKILL.md')) continue;
      } catch {
        continue;
      }
      if (inWorkspace && ownerClaims) {
        const rowId = workspaceRowIds.get(`${occurrence.scopeKey}\u0000${definition.name}`);
        const id = rowId ?? workspaceSkillId(occurrence.scopeKey, real);
        const claim: Claim = {
          id,
          name: definition.name,
          description: definition.description,
          origin: 'local',
          ownerScope: occurrence.scopeKey,
          homePath: real,
          homeRealPath: real,
          definition,
          updatedAt: nowIso,
          copies: [],
          status: 'ready',
          statusLabel: statusLabel('ready'),
        };
        claim.copies.push(makeClaimCopy(claim, { managed: false }));
        ownerClaims.set(claim.name, claim);
        claimsById.set(claim.id, claim);
        addActivationTarget(state, {
          skillId: id,
          skillName: definition.name,
          agentId: occurrence.agentId,
          scopeKey: occurrence.scopeKey,
          targetPath: entry.path,
          root: occurrence.root,
          createdBy: 'existing',
          nowIso,
        });
        dirty.value = true;
        continue;
      }
      const id = localSkillId(real);
      const claim: Claim = {
        id,
        name: definition.name,
        description: definition.description,
        origin: 'local',
        ownerScope: SCOPE_GLOBAL,
        homePath: real,
        homeRealPath: real,
        definition,
        updatedAt: nowIso,
        copies: [],
        status: 'ready',
        statusLabel: statusLabel('ready'),
        managed: true,
      };
      claim.copies.push(makeClaimCopy(claim, { managed: true }));
      claims.set(claim.name, claim);
      claimsById.set(claim.id, claim);
      ensureLocalSkillRecord(state, claim, nowIso);
      addActivationTarget(state, {
        skillId: id,
        skillName: definition.name,
        agentId: occurrence.agentId,
        scopeKey: occurrence.scopeKey,
        targetPath: entry.path,
        root: occurrence.root,
        createdBy: 'existing',
        nowIso,
      });
      dirty.value = true;
    }
  }

  return { claims, claimsById, rootCache, dirty: dirty.value };
}
