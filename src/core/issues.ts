import type { Issue, IssueAction, IssueKind, IssueSeverity } from '@shared/contracts';
import { dateSortDesc } from './snapshot-view';
import { newIssue, type ConfigState } from './store';

export function activationIssueKey(skillId: string, agentId: string, scopeKey: string): string {
  return `activation:${skillId}:${agentId}:${scopeKey}`;
}

export function skillIssueKey(skillId: string): string {
  return `skill:${skillId}:attention`;
}

export function sourceIssueKey(sourceId: string): string {
  return `source:${sourceId}:fetch`;
}

export function jsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export interface IssueInput {
  key: string;
  kind: IssueKind;
  severity: IssueSeverity;
  title: string;
  body: string;
  sourceId?: string;
  sourceLabel?: string;
  skillId?: string;
  skillName?: string;
  agentId?: string;
  scopeKey?: string;
  actions: IssueAction[];
}

export function upsertIssue(state: ConfigState, input: IssueInput, nowIso: string): boolean {
  const existing = [...state.issues]
    .filter((issue) => issue.key === input.key)
    .sort((a, b) => dateSortDesc(a.updatedAt, b.updatedAt))[0];
  if (existing) {
    const next: Issue = {
      ...existing,
      kind: input.kind,
      severity: input.severity,
      status: 'open',
      title: input.title,
      body: input.body,
      actions: input.actions,
      updatedAt: nowIso,
      resolvedAt: undefined,
      ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
      ...(input.sourceLabel !== undefined ? { sourceLabel: input.sourceLabel } : {}),
      ...(input.skillId !== undefined ? { skillId: input.skillId } : {}),
      ...(input.skillName !== undefined ? { skillName: input.skillName } : {}),
      ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
      ...(input.scopeKey !== undefined ? { scopeKey: input.scopeKey } : {}),
    };
    const unchanged =
      existing.status === 'open' &&
      existing.kind === next.kind &&
      existing.severity === next.severity &&
      existing.title === next.title &&
      existing.body === next.body &&
      jsonEqual(existing.actions, next.actions) &&
      existing.sourceId === next.sourceId &&
      existing.sourceLabel === next.sourceLabel &&
      existing.skillId === next.skillId &&
      existing.skillName === next.skillName &&
      existing.agentId === next.agentId &&
      existing.scopeKey === next.scopeKey;
    if (unchanged) return false;
    Object.assign(existing, next);
    return true;
  }
  state.issues.push(
    newIssue({
      ...input,
      createdAt: nowIso,
      updatedAt: nowIso,
    }),
  );
  return true;
}

export function resolveIssueByKey(state: ConfigState, key: string, nowIso: string): boolean {
  let changed = false;
  for (const issue of state.issues) {
    if (issue.key === key && issue.status === 'open') {
      issue.status = 'resolved';
      issue.resolvedAt = nowIso;
      issue.updatedAt = nowIso;
      changed = true;
    }
  }
  return changed;
}
