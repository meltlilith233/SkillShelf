import type { SkillStatus } from '@shared/contracts';
import { copyRecordRowId, selectPrimaryCopy } from '../copy-model';
import { samePath } from '../paths';
import type { SkillDefinition } from '../skills';
import type { ManagedWorkspaceSkillRecord, RemoteSkillRecord, RemoteSourceRecord } from '../store';

export const SCOPE_GLOBAL = 'global';

export interface ClaimCopy {
  /** Current physical directory of this copy (real path when local). */
  homePath: string;
  homeRealPath: string;
  /** True when the directory lives in SkillShelf's managed library. */
  managed: boolean;
  /** Original directory a managed copy was moved out of. */
  originPath?: string;
  /** Record in `localSkills` / `managedWorkspaceSkills` holding this copy. */
  recordId?: string;
  definition: SkillDefinition;
  updatedAt: string;
}

export interface Claim {
  id: string;
  name: string;
  description: string;
  origin: 'remote' | 'local';
  /** `'global'` or the owning workspace id. */
  ownerScope: string;
  /** Primary copy fields; mirrors `copies[0]` after normalization. */
  homePath: string;
  homeRealPath: string;
  definition: SkillDefinition;
  updatedAt: string;
  remote?: {
    record: RemoteSkillRecord;
    source?: RemoteSourceRecord;
  };
  /** Every physical directory of this skill; the primary copy comes first after normalization. */
  copies: ClaimCopy[];
  status: SkillStatus;
  statusLabel: string;
  statusDetail?: string;
  /** True when the Home lives in SkillShelf's library (or is a remote copy); false when discovered in place. */
  managed?: boolean;
}

export function statusLabel(status: SkillStatus): string {
  switch (status) {
    case 'ready':
      return '已就绪';
    case 'drifted':
      return '本地有改动';
    case 'conflict':
      return '与上游冲突';
    case 'update-failed':
      return '更新失败';
    case 'upstream-removed':
      return '上游已移除';
    case 'local-retained':
      return '已保留本地';
  }
}

export function makeClaimCopy(claim: Claim, overrides?: Partial<ClaimCopy>): ClaimCopy {
  const definition = overrides?.definition ?? claim.definition;
  return {
    homePath: overrides?.homePath ?? claim.homePath,
    homeRealPath: overrides?.homeRealPath ?? claim.homeRealPath,
    managed: overrides?.managed ?? Boolean(claim.managed),
    ...(overrides?.originPath ? { originPath: overrides.originPath } : {}),
    ...(overrides?.recordId ? { recordId: overrides.recordId } : {}),
    definition,
    updatedAt: overrides?.updatedAt ?? claim.updatedAt,
  };
}

export function addClaimCopy(claim: Claim, copy: ClaimCopy): boolean {
  if (
    claim.copies.some(
      (item) =>
        samePath(item.homeRealPath, copy.homeRealPath) || Boolean(copy.recordId && item.recordId === copy.recordId),
    )
  ) {
    return false;
  }
  claim.copies.push(copy);
  return true;
}

export function findClaimCopy(claim: Claim, target: string): ClaimCopy | undefined {
  return claim.copies.find((copy) => samePath(copy.homePath, target) || samePath(copy.homeRealPath, target));
}

/**
 * Keep the primary copy stable: a managed record whose id is the skill row id
 * stays primary; otherwise the first in-place directory does.
 */
export function normalizeClaimCopies(claim: Claim): void {
  if (claim.copies.length === 0) return;
  const primary = selectPrimaryCopy(claim.copies, claim.id) ?? claim.copies[0]!;
  claim.copies = [primary, ...claim.copies.filter((copy) => copy !== primary)];
  claim.homePath = primary.homePath;
  claim.homeRealPath = primary.homeRealPath;
  claim.description = primary.definition.description;
  claim.definition = primary.definition;
  claim.updatedAt = primary.updatedAt;
  claim.managed = Boolean(claim.remote) || primary.managed;
}

/**
 * Workspace skill row ids stay stable when the first copy moves into the
 * library and another physical copy remains in the project.
 */
export function managedWorkspaceRowIds(records: readonly ManagedWorkspaceSkillRecord[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const record of records) {
    const key = `${record.ownerScope}\u0000${record.name}`;
    const rowId = copyRecordRowId(record);
    if (!map.has(key)) map.set(key, rowId);
  }
  return map;
}
