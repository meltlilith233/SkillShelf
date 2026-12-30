import type {
  ActivationView,
  AgentView,
  EffectiveCell,
  ScopeKey,
  SkillCopyView,
  SkillView,
  Snapshot,
} from './contracts';

/**
 * Pure rules shared by the core service and the renderer. This module must stay
 * free of Node.js and Electron imports so both sides can use the same answers
 * for copies, native visibility, reader impact, shelf membership and conflicts.
 */

export const GLOBAL_SCOPE: ScopeKey = 'global';

export type NormalizePath = (value: string) => string;

/** Renderer-side path token; preserves the existing display-path comparison. */
export const uiPathKey: NormalizePath = (value) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

export function samePathToken(left: string, right: string, normalize: NormalizePath = uiPathKey): boolean {
  return normalize(left) === normalize(right);
}

export interface SkillCopySource {
  copies: SkillCopyView[];
  homePath: string;
  homeDisplayPath: string;
  placement: 'in-place' | 'managed';
}

/** All physical copies of a skill, falling back to the primary Home for legacy snapshots. */
export function skillCopies(skill: SkillCopySource): SkillCopyView[] {
  return skill.copies.length > 0
    ? skill.copies
    : [{ path: skill.homePath, displayPath: skill.homeDisplayPath, managed: skill.placement === 'managed' }];
}

/** The primary copy; always the first entry after normalization. */
export function primarySkillCopy(skill: SkillCopySource): SkillCopyView {
  return skillCopies(skill)[0]!;
}

export function effectiveCell(
  snapshot: Pick<Snapshot, 'effective'>,
  skillId: string,
  agentId: string,
  scopeKey: ScopeKey,
): EffectiveCell | undefined {
  return snapshot.effective[skillId]?.[agentId]?.[scopeKey];
}

export function hasInPlaceCopy(skill: SkillView): boolean {
  return skillCopies(skill).some((copy) => !copy.managed);
}

/**
 * A skill is on a scope's shelf when it is really there: it has an activation record in that
 * scope, or one of its copies is still an in-place directory owned by that scope. Any activation
 * record counts so blocked or broken projections stay visible where they were enabled.
 */
export function shelfSkillsForScope(snapshot: Snapshot, scopeKey: ScopeKey): SkillView[] {
  const inScope = new Set<string>();
  for (const relation of snapshot.activations) {
    if (relation.scopeKey === scopeKey) inScope.add(relation.skillId);
  }
  return snapshot.skills.filter(
    (skill) => inScope.has(skill.id) || (skill.ownerScope === scopeKey && hasInPlaceCopy(skill)),
  );
}

/** The physical directory a cell's effective state resolves to. */
export function copyForEffective(
  skill: Pick<SkillView, 'copies'> | undefined,
  eff: EffectiveCell | undefined,
  normalize: NormalizePath = uiPathKey,
): SkillCopyView | undefined {
  const matched = eff?.winner?.matchedCopyPath;
  if (!skill || !matched) return undefined;
  return skill.copies.find((copy) => samePathToken(copy.path, matched, normalize));
}

/** True when the cell is visible through a real project/global directory that is still in place. */
export function isInPlaceNative(
  skill: Pick<SkillView, 'copies'> | undefined,
  eff: EffectiveCell | undefined,
  normalize: NormalizePath = uiPathKey,
): boolean {
  const copy = copyForEffective(skill, eff, normalize);
  return Boolean(copy && !copy.managed);
}

/** Normalized paths of every native presence a cell resolves to. */
export function nativeCopyKeys(eff: EffectiveCell | undefined, normalize: NormalizePath = uiPathKey): string[] {
  if (!eff) return [];
  const paths = new Set<string>();
  for (const presence of eff.presences) {
    if (presence.kind === 'native' && presence.matchesHome && presence.matchedCopyPath) {
      paths.add(normalize(presence.matchedCopyPath));
    }
  }
  if (eff.winner?.kind === 'native' && eff.winner.matchedCopyPath) {
    paths.add(normalize(eff.winner.matchedCopyPath));
  }
  return [...paths];
}

export interface NativeStopImpact {
  /** In-place directories that will be moved into the managed library. */
  copies: SkillCopyView[];
  /** Agents that lose native visibility, the clicked Agent first. */
  stoppedAgents: AgentView[];
}

/**
 * What stopping native visibility for the clicked Agent does: every Agent that
 * reads one of the same in-place directories loses native visibility together
 * unless it has its own active projection keeping it enabled.
 */
export function nativeStopImpact(
  snapshot: Snapshot,
  skill: SkillView,
  clickedAgentId: string,
  scopeKey: ScopeKey,
  normalize: NormalizePath = uiPathKey,
): NativeStopImpact {
  const clickedCell = effectiveCell(snapshot, skill.id, clickedAgentId, scopeKey);
  const clickedPaths = new Set(nativeCopyKeys(clickedCell, normalize));
  const copies = skill.copies.filter(
    (copy) => !copy.managed && clickedPaths.has(normalize(copy.path)),
  );
  const adoptedPaths = new Set(copies.map((copy) => normalize(copy.path)));
  const stoppedAgents: AgentView[] = [];
  const clicked = snapshot.agents.find((agent) => agent.id === clickedAgentId);
  if (clicked) stoppedAgents.push(clicked);
  for (const agent of snapshot.agents) {
    if (agent.id === clickedAgentId) continue;
    const otherCell = effectiveCell(snapshot, skill.id, agent.id, scopeKey);
    if (!otherCell?.visible || otherCell.via !== 'native') continue;
    const otherPaths = nativeCopyKeys(otherCell, normalize);
    if (otherPaths.length === 0) continue;
    if (!otherPaths.every((item) => adoptedPaths.has(item))) continue;
    const relation = snapshot.activations.find(
      (entry) => entry.skillId === skill.id && entry.agentId === agent.id && entry.scopeKey === scopeKey,
    );
    if (relation && (relation.status === 'active' || relation.status === 'partial')) continue;
    stoppedAgents.push(agent);
  }
  return { copies, stoppedAgents };
}

export interface AdoptEnableImpact {
  /** Primary in-place copy that adoption moves into the managed library. */
  movedCopy: SkillCopyView | undefined;
  /** True when the target Agent itself directly reads the copy that will move. */
  targetReadsMovedCopy: boolean;
  /** Other Agents losing their native visibility unless a link keeps them visible. */
  otherReaders: AgentView[];
  /** Other Agents reading the moved copy that stay visible through another copy or an existing link. */
  unaffectedReaders: AgentView[];
}

/**
 * What adopting the primary in-place copy to enable one Agent in another scope
 * does to the other Agents that directly read that copy in the owner scope.
 * Another copy or an existing effective link keeps an Agent visible, so it is
 * not counted as affected but still listed as a reader.
 */
export function adoptEnableImpact(
  snapshot: Snapshot,
  skill: SkillView,
  targetAgentId: string,
  normalize: NormalizePath = uiPathKey,
): AdoptEnableImpact {
  const movedCopy = primarySkillCopy(skill);
  const movedPaths = new Set([normalize(movedCopy.path)]);
  if (movedCopy.originPath) movedPaths.add(normalize(movedCopy.originPath));
  const hasNativeMovedPresence = (agentId: string): boolean => {
    const cell = effectiveCell(snapshot, skill.id, agentId, skill.ownerScope);
    if (!cell) return false;
    return nativeCopyKeys(cell, normalize).some((item) => movedPaths.has(item));
  };
  const readsOnlyMovedCopy = (agentId: string): boolean => {
    const cell = effectiveCell(snapshot, skill.id, agentId, skill.ownerScope);
    if (!cell?.visible || cell.via !== 'native') return false;
    const nativePaths = nativeCopyKeys(cell, normalize);
    if (nativePaths.length === 0) return false;
    if (!nativePaths.every((item) => movedPaths.has(item))) return false;
    const hasExistingLink = snapshot.activations.some(
      (relation) =>
        relation.skillId === skill.id &&
        relation.agentId === agentId &&
        (relation.status === 'active' || relation.status === 'partial'),
    );
    return !hasExistingLink;
  };
  const targetReadsMovedCopy = readsOnlyMovedCopy(targetAgentId);
  const otherReaders: AgentView[] = [];
  const unaffectedReaders: AgentView[] = [];
  for (const agent of snapshot.agents) {
    if (agent.id === targetAgentId) continue;
    if (!hasNativeMovedPresence(agent.id)) continue;
    if (readsOnlyMovedCopy(agent.id)) otherReaders.push(agent);
    else unaffectedReaders.push(agent);
  }
  return { movedCopy, targetReadsMovedCopy, otherReaders, unaffectedReaders };
}

/** Agent names that directly read the given copy directory in the skill's owner scope. */
export function readersForCopy(
  snapshot: Snapshot,
  skill: SkillView,
  copy: Pick<SkillCopyView, 'path'>,
  normalize: NormalizePath = uiPathKey,
): string[] {
  const readers: string[] = [];
  const matched = normalize(copy.path);
  for (const agent of snapshot.agents) {
    const cell = effectiveCell(snapshot, skill.id, agent.id, skill.ownerScope);
    if (!cell) continue;
    const reads = cell.presences.some(
      (presence) =>
        presence.kind === 'native' &&
        presence.matchesHome &&
        Boolean(presence.matchedCopyPath) &&
        normalize(presence.matchedCopyPath!) === matched,
    );
    if (reads) readers.push(agent.name);
  }
  return readers;
}

/**
 * Relations of the same (skill × Agent) in the opposite scope group that would
 * conflict with enabling in `scopeKey`: for a workspace target the global
 * relation, for the global target any workspace relation.
 */
export function conflictingRelations<T extends Pick<ActivationView, 'skillId' | 'agentId' | 'scopeKey'>>(
  relations: readonly T[],
  skillId: string,
  agentId: string,
  scopeKey: ScopeKey,
): T[] {
  return relations.filter(
    (relation) =>
      relation.skillId === skillId &&
      relation.agentId === agentId &&
      (scopeKey === GLOBAL_SCOPE ? relation.scopeKey !== GLOBAL_SCOPE : relation.scopeKey === GLOBAL_SCOPE),
  );
}

export function conflictingRelationsFor(
  snapshot: Pick<Snapshot, 'activations'>,
  skillId: string,
  agentId: string,
  scopeKey: ScopeKey,
): ActivationView[] {
  return conflictingRelations(snapshot.activations, skillId, agentId, scopeKey);
}

export function isRelationActive(
  snapshot: Pick<Snapshot, 'activations'>,
  skillId: string,
  agentId: string,
  scopeKey: ScopeKey,
): boolean {
  return snapshot.activations.some(
    (item) =>
      item.skillId === skillId &&
      item.agentId === agentId &&
      item.scopeKey === scopeKey &&
      item.status === 'active',
  );
}

export function isScopeActuallyActive(
  snapshot: Pick<Snapshot, 'effective'>,
  skillId: string,
  agentId: string,
  scopeKey: ScopeKey,
): boolean {
  const cell = effectiveCell(snapshot, skillId, agentId, scopeKey);
  return Boolean(cell?.visible && cell.status === 'available');
}
