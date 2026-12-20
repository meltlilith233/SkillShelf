import { createContext, useContext } from 'react';
import type {
  ActivationRequest,
  ActivationResult,
  AdoptSkillRequest,
  AdoptSkillResult,
  AgentView,
  AppInfo,
  BatchRemoveSkillsResult,
  IssueActionId,
  OpenPathRequest,
  RefreshResult,
  ScopeKey,
  SkillView,
  Snapshot,
  ThemeSetting,
} from '@shared/contracts';
import type { MatrixCellState } from '../lib/derive';

export type View = 'inventory' | 'sources' | 'trash' | 'settings';
export type InventoryFilter = 'all' | 'enabled' | 'attention';

export type IssueResolution = { ok: true; message: string } | { ok: false; error: string };

/**
 * The shared runtime that every view talks to. App owns the snapshot and the
 * modal state; views read data and invoke actions through this object.
 */
export interface Runtime {
  snapshot: Snapshot;
  app: AppInfo;
  view: View;
  /** Scope view of the inventory (global or one workspace). */
  scopeKey: ScopeKey;
  isWide: boolean;
  selectedSkillId: string | null;
  refreshingAll: boolean;
  pendingActivations: ReadonlySet<string>;
  pendingIssueActions: ReadonlySet<string>;
  /** Effective theme setting (optimistic while a change is being saved). */
  themeSetting: ThemeSetting;
  themePending: boolean;

  adopt(next: Snapshot): void;
  setTheme(theme: ThemeSetting): Promise<void>;
  goToView(view: View): void;
  setScope(scopeKey: ScopeKey): void;
  openSkill(skillId: string): void;
  closeInspector(): void;
  openAddSource(): void;
  openAddWorkspace(): void;

  refreshAll(options?: { silent?: boolean }): Promise<RefreshResult | null>;
  setActivation(input: ActivationRequest): Promise<ActivationResult | null>;
  adoptSkill(input: AdoptSkillRequest): Promise<AdoptSkillResult | null>;
  removeSkill(skillId: string): Promise<BatchRemoveSkillsResult | null>;
  undoActivation(undoToken: string): Promise<ActivationResult | null>;
  /** Bookmark click: enable/disable in the scope view, confirming conflicts or adoption when needed. */
  toggleBookmarkActivation(skill: SkillView, agent: AgentView, scopeKey: ScopeKey): void;
  /** Matrix cell click in the inspector: scoped enable/disable/move/adopt flows. */
  activateMatrixCell(skill: SkillView, agent: AgentView, scopeKey: ScopeKey, cell: MatrixCellState): void;
  resolveIssue(issueId: string, action: IssueActionId): Promise<IssueResolution>;
  /** Re-scan real directories; with a skillId, report whether its blockers cleared. */
  recheck(skillId?: string, options?: { silent?: boolean }): Promise<Snapshot | null>;
  openPath(input: OpenPathRequest): Promise<void>;
}

export const RuntimeContext = createContext<Runtime | null>(null);

export function useRuntime(): Runtime {
  const runtime = useContext(RuntimeContext);
  if (!runtime) throw new Error('useRuntime must be used inside the SkillShelf runtime provider.');
  return runtime;
}
