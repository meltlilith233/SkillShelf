/**
 * Pure helpers for the persisted copy model. They keep the row-id rule and the
 * primary-copy rule in one place so discovery, adoption and undo cannot drift.
 */

export interface CopyRecordIdentity {
  id: string;
  /** Present on extra managed copies; absent on the row's primary copy. */
  skillId?: string;
}

/** Skill row that owns a managed copy record. */
export function copyRecordRowId(record: CopyRecordIdentity): string {
  return record.skillId ?? record.id;
}

export interface PrimaryCopyCandidate {
  managed: boolean;
  /** Managed record holding this copy; absent for in-place copies. */
  recordId?: string;
}

/**
 * Pick the primary copy: a managed record whose id is the skill row id stays
 * primary; otherwise the first in-place directory does; otherwise the first copy.
 */
export function selectPrimaryCopy<T extends PrimaryCopyCandidate>(
  copies: readonly T[],
  rowId: string,
): T | undefined {
  return copies.find((copy) => copy.recordId === rowId) ?? copies.find((copy) => !copy.managed) ?? copies[0];
}
