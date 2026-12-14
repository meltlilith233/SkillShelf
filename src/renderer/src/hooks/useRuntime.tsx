import { createContext, useContext } from 'react';
import type {
  ActivationRequest,
  ActivationResult,
  AppInfo,
  IssueActionId,
  OpenPathRequest,
  RefreshResult,
  ScopeKey,
  Snapshot,
  ThemeSetting,
} from '@shared/contracts';

export type View = 'inventory' | 'inbox' | 'sources' | 'settings';
export type InventoryFilter = 'all' | 'enabled' | 'attention';
export type InboxTab = 'issues' | 'receipts';

export type IssueResolution = { ok: true; message: string } | { ok: false; error: string };

/**
 * The shared runtime that every view talks to. App owns the snapshot and the
 * modal state; views read data and invoke actions through this object.
 */
export interface Runtime {
  snapshot: Snapshot;
  app: AppInfo;
  view: View;
  scopeKey: ScopeKey;
  isWide: boolean;
  selectedSkillId: string | null;
  inboxTab: InboxTab;
  focusIssueId: string | null;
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
  setInboxTab(tab: InboxTab): void;
  openSkill(skillId: string): void;
  closeInspector(): void;
  openIssue(issueId?: string): void;
  openAddSource(): void;
  openAddWorkspace(): void;

  refreshAll(options?: { silent?: boolean }): Promise<RefreshResult | null>;
  setActivation(input: ActivationRequest): Promise<ActivationResult | null>;
  undoActivation(undoToken: string): Promise<ActivationResult | null>;
  resolveIssue(issueId: string, action: IssueActionId): Promise<IssueResolution>;
  openPath(input: OpenPathRequest): Promise<void>;
}

export const RuntimeContext = createContext<Runtime | null>(null);

export function useRuntime(): Runtime {
  const runtime = useContext(RuntimeContext);
  if (!runtime) throw new Error('useRuntime must be used inside the SkillShelf runtime provider.');
  return runtime;
}
