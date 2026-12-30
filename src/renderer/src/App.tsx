import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { Toaster, toast } from 'sonner';
import type {
  AppInfo,
  IssueActionId,
  OpenPathRequest,
  RefreshResult,
  ScopeKey,
  Snapshot,
  ThemeSetting,
} from '@shared/contracts';
import { primarySkillCopy, samePathToken } from '@shared/skill-rules';
import { api, errorMessage, hasBridge } from './lib/api';
import { cn } from './lib/cn';
import {
  adoptEnableImpact,
  ALL_SCOPE,
  issueActionKey,
  nativeStopImpact,
  scopeLabel,
  sourceIssuesForSkill,
} from './lib/derive';
import { refreshAllToast, showToneToast } from './lib/toast';
import { useMediaQuery } from './hooks/useMediaQuery';
import { useThemeSetting } from './hooks/useThemeSetting';
import { useSkillActions } from './hooks/useSkillActions';
import { RuntimeContext, type IssueResolution, type Runtime, type View } from './hooks/useRuntime';
import { TitleBar } from './components/TitleBar';
import { Sidebar } from './components/Sidebar';
import { Inventory } from './components/Inventory';
import { Inspector } from './components/Inspector';
import { Sources } from './components/Sources';
import { RecycleBin } from './components/RecycleBin';
import { Settings } from './components/Settings';
import { CommandPalette } from './components/CommandPalette';
import { AddSourceDialog } from './components/AddSourceDialog';
import { AddWorkspaceDialog } from './components/AddWorkspaceDialog';
import { BootErrorScreen, BootScreen } from './components/BootScreen';
import { ConfirmDialog } from './components/ConfirmDialog';

type BootState = 'loading' | 'ready' | 'error';

function hasOpenOverlay(): boolean {
  return Boolean(
    document.querySelector(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"], [data-radix-popper-content-wrapper]',
    ),
  );
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], [role="combobox"]',
    ),
  );
}

function escapeSelector(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/["\\]/g, '\\$&');
}

export default function App() {
  const [boot, setBoot] = useState<BootState>('loading');
  const [bootError, setBootError] = useState('');
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const snapshotRef = useRef<Snapshot | null>(null);
  const appRef = useRef<AppInfo | null>(null);

  const [view, setView] = useState<View>('inventory');
  const [scopeKey, setScopeKey] = useState<ScopeKey>('global');
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [commandOpen, setCommandOpen] = useState(false);
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [addWorkspaceOpen, setAddWorkspaceOpen] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [pendingIssueActions, setPendingIssueActions] = useState<ReadonlySet<string>>(new Set());
  const [themeOverride, setThemeOverride] = useState<ThemeSetting | null>(null);
  const [themePending, setThemePending] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const refreshingRef = useRef(false);
  const themePendingRef = useRef(false);
  const isWide = useMediaQuery('(min-width: 1250px)');

  const themeSetting: ThemeSetting = themeOverride ?? snapshot?.settings.theme ?? 'system';
  const resolvedTheme = useThemeSetting(themeSetting);

  const adopt = useCallback((next: Snapshot) => {
    const current = snapshotRef.current;
    if (!current || next.revision >= current.revision) {
      snapshotRef.current = next;
      setSnapshot(next);
    }
  }, []);

  const load = useCallback(async () => {
    setBoot('loading');
    setBootError('');
    if (!hasBridge()) {
      setBoot('error');
      setBootError('没有找到桌面桥接（window.skillshelf）。请从 SkillShelf 桌面应用打开此界面。');
      return;
    }
    try {
      const data = await api.getBootstrap();
      appRef.current = data.app;
      setAppInfo(data.app);
      const current = snapshotRef.current;
      if (!current || data.snapshot.revision >= current.revision) {
        snapshotRef.current = data.snapshot;
        setSnapshot(data.snapshot);
      }
      setBoot('ready');
    } catch (error) {
      setBoot('error');
      setBootError(errorMessage(error, '无法读取书架数据，请稍后重试。'));
    }
  }, []);

  useEffect(() => {
    const unsubscribe = api.onSnapshot((next) => {
      adopt(next);
    });
    void load();
    return unsubscribe;
  }, [adopt, load]);

  // Drop selections that no longer exist after a background snapshot.
  useEffect(() => {
    if (!snapshot) return;
    if (selectedSkillId && !snapshot.skills.some((skill) => skill.id === selectedSkillId)) {
      setSelectedSkillId(null);
    }
  }, [snapshot, selectedSkillId]);

  // Fall back to the global scope when the selected workspace disappears.
  useEffect(() => {
    if (!snapshot) return;
    if (scopeKey === ALL_SCOPE || scopeKey === 'global') return;
    if (!snapshot.workspaces.some((workspace) => workspace.id === scopeKey)) {
      setScopeKey('global');
    }
  }, [snapshot, scopeKey]);

  // Each view starts at the top of the shelf.
  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
  }, [view]);

  const setScope = useCallback((next: ScopeKey) => {
    setScopeKey(next);
  }, []);

  const setTheme = useCallback(
    async (theme: ThemeSetting): Promise<void> => {
      if (themePendingRef.current) return;
      themePendingRef.current = true;
      setThemeOverride(theme);
      setThemePending(true);
      try {
        const result = await api.updateSettings({ theme });
        adopt(result.snapshot);
      } catch (error) {
        toast.error('外观没有切换成功', { description: errorMessage(error) });
      } finally {
        themePendingRef.current = false;
        setThemeOverride(null);
        setThemePending(false);
      }
    },
    [adopt],
  );

  const goToView = useCallback((next: View) => {
    setView(next);
    if (next !== 'inventory') setSelectedSkillId(null);
  }, []);

  const openSkill = useCallback((skillId: string) => {
    setView('inventory');
    setSelectedSkillId(skillId);
  }, []);

  const closeInspector = useCallback(() => {
    const id = selectedSkillId;
    setSelectedSkillId(null);
    if (id) {
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>(`[data-skill-row="${escapeSelector(id)}"]`)?.focus();
      });
    }
  }, [selectedSkillId]);

  const focusSearch = useCallback(() => {
    const input = searchInputRef.current;
    if (input) {
      input.focus();
      input.select();
      return;
    }
    setView('inventory');
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    });
  }, []);

  const refreshAll = useCallback(
    async (options?: { silent?: boolean }): Promise<RefreshResult | null> => {
      if (refreshingRef.current) return null;
      refreshingRef.current = true;
      setRefreshingAll(true);
      try {
        const result = await api.refreshAll();
        adopt(result.snapshot);
        if (!options?.silent) {
          const summary = refreshAllToast(result);
          showToneToast(summary.tone, summary.title, summary.description);
        }
        return result;
      } catch (error) {
        toast.error('刷新没有完成', {
          description: errorMessage(error, '刷新全部来源时遇到问题，请稍后重试。'),
        });
        return null;
      } finally {
        refreshingRef.current = false;
        setRefreshingAll(false);
      }
    },
    [adopt],
  );

  const {
    pendingActivations,
    flowDialog,
    flowBusy,
    flowError,
    setFlowDialog,
    undoActivation,
    setActivation,
    adoptSkill,
    removeSkill,
    toggleBookmarkActivation,
    activateMatrixCell,
    confirmFlow,
  } = useSkillActions({ snapshotRef, adopt, openSkill });

  const resolveIssue = useCallback(
    async (issueId: string, action: IssueActionId): Promise<IssueResolution> => {
      const key = issueActionKey(issueId, action);
      setPendingIssueActions((prev) => new Set(prev).add(key));
      try {
        const data = await api.resolveIssue({ issueId, action });
        adopt(data.snapshot);
        return { ok: true, message: data.message?.trim() || '已处理' };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        setPendingIssueActions((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [adopt],
  );

  const openPath = useCallback(async (input: OpenPathRequest): Promise<void> => {
    try {
      await api.openPath(input);
    } catch (error) {
      toast.error('无法打开', { description: errorMessage(error) });
    }
  }, []);

  const recheck = useCallback(
    async (skillId?: string, options?: { silent?: boolean }): Promise<Snapshot | null> => {
      const countFor = (snap: Snapshot, id: string): number => {
        const skill = snap.skills.find((item) => item.id === id);
        if (!skill) return 0;
        const issueCount = snap.issues.filter((issue) => issue.status === 'open' && issue.skillId === id).length;
        return issueCount + sourceIssuesForSkill(snap, skill).length;
      };
      try {
        const next = await api.scan();
        const beforeCount = skillId && snapshotRef.current ? countFor(snapshotRef.current, skillId) : 0;
        const nextSkill = skillId ? next.skills.find((item) => item.id === skillId) : undefined;
        const afterCount = skillId && nextSkill ? countFor(next, skillId) : 0;
        adopt(next);
        if (options?.silent) {
          if (skillId && beforeCount > 0 && afterCount === 0 && nextSkill) {
            toast.success(`已重新检查：${nextSkill.name} 现在没有阻塞了`);
          }
          return next;
        }
        if (!skillId) {
          toast.success('已重新检查所有技能', { description: '状态已按当前文件夹更新。' });
        } else if (!nextSkill) {
          toast.warning('要检查的技能已不在技能库中');
        } else if (afterCount === 0) {
          toast.success(`重新检查完成：${nextSkill.name} 现在没有阻塞了`);
        } else {
          toast.warning(`重新检查完成：${nextSkill.name} 还有 ${afterCount} 项需要处理`, {
            description: '右侧「需要留意」写明了要处理的副本和文件夹。',
          });
        }
        return next;
      } catch (error) {
        if (!options?.silent) {
          toast.error('重新检查没有完成', {
            description: errorMessage(error, '读取当前文件夹时遇到问题，请稍后重试。'),
          });
        }
        return null;
      }
    },
    [adopt],
  );

  const ready = boot === 'ready' && snapshot !== null && appInfo !== null;

  // Global keyboard layer: Ctrl/Cmd+K, `/`, and Esc for the docked inspector.
  useEffect(() => {
    if (!ready) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();

      if (mod && !event.altKey && key === 'k') {
        if (commandOpen) {
          event.preventDefault();
          setCommandOpen(false);
          return;
        }
        if (hasOpenOverlay()) return;
        event.preventDefault();
        setCommandOpen(true);
        return;
      }

      if (event.key === 'Escape') {
        if (hasOpenOverlay()) return;
        if (selectedSkillId && isWide) {
          event.preventDefault();
          closeInspector();
        }
        return;
      }

      if (
        event.key === '/' &&
        !mod &&
        !event.altKey &&
        !event.shiftKey &&
        !isTypingTarget(event.target) &&
        !hasOpenOverlay()
      ) {
        event.preventDefault();
        focusSearch();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [ready, commandOpen, selectedSkillId, isWide, closeInspector, focusSearch]);

  useEffect(() => {
    if (!ready) return;
    const onFocus = (): void => {
      if (selectedSkillId) void recheck(selectedSkillId, { silent: true });
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [ready, recheck, selectedSkillId]);

  const runtime = useMemo<Runtime | null>(() => {
    if (!snapshot || !appInfo) return null;
    return {
      snapshot,
      app: appInfo,
      view,
      scopeKey,
      isWide,
      selectedSkillId,
      refreshingAll,
      pendingActivations,
      pendingIssueActions,
      themeSetting,
      themePending,
      adopt,
      setTheme,
      goToView,
      setScope,
      openSkill,
      closeInspector,
      openAddSource: () => setAddSourceOpen(true),
      openAddWorkspace: () => setAddWorkspaceOpen(true),
      refreshAll,
      setActivation,
      adoptSkill,
      removeSkill,
      undoActivation,
      toggleBookmarkActivation,
      activateMatrixCell,
      resolveIssue,
      recheck,
      openPath,
    };
  }, [
    snapshot,
    appInfo,
    view,
    scopeKey,
    isWide,
    selectedSkillId,
    refreshingAll,
    pendingActivations,
    pendingIssueActions,
    themeSetting,
    themePending,
    adopt,
    setTheme,
    goToView,
    setScope,
    openSkill,
    closeInspector,
    refreshAll,
    setActivation,
    adoptSkill,
    removeSkill,
    undoActivation,
    toggleBookmarkActivation,
    activateMatrixCell,
    resolveIssue,
    recheck,
    openPath,
  ]);

  if (boot === 'loading') return <BootScreen />;
  if (boot === 'error' || !snapshot || !appInfo || !runtime) {
    return (
      <BootErrorScreen
        message={bootError || '无法读取书架数据，请稍后重试。'}
        bridgeMissing={!hasBridge()}
        onRetry={() => void load()}
      />
    );
  }

  const selectedSkill = selectedSkillId
    ? (snapshot.skills.find((skill) => skill.id === selectedSkillId) ?? null)
    : null;

  const flowCopy = (() => {
    if (!flowDialog) return null;
    const targetScopeName = scopeLabel(snapshot, flowDialog.scopeKey);
    if (flowDialog.kind === 'adopt-stop') {
      const impact = nativeStopImpact(snapshot, flowDialog.skill, flowDialog.agent.id, flowDialog.scopeKey);
      const movingCopies = impact.copies.length > 0 ? impact.copies : [primarySkillCopy(flowDialog.skill)];
      const managedPath =
        flowDialog.skill.managedHomeDisplayPath ?? `受管库 library/local/${flowDialog.skill.name}`;
      const movedIsPrimary =
        movingCopies.length === 1 && samePathToken(movingCopies[0]!.path, flowDialog.skill.homePath);
      const alsoStopped = impact.stoppedAgents.filter((agent) => agent.id !== flowDialog.agent.id);
      const readers = [flowDialog.agent, ...alsoStopped];
      const alsoText =
        alsoStopped.length > 0
          ? `；${alsoStopped.map((agent) => agent.name).join('、')} 也直接读取${movingCopies.length > 1 ? '其中' : '这个'}目录，会一起停用`
          : '';
      return {
        kicker: '停用原位技能',
        title: `停用 ${flowDialog.agent.name} 对「${flowDialog.skill.name}」的原位可见？`,
        confirmLabel: '停用并纳入管理',
        cancelLabel: '先不',
        description: (
          <>
            {movingCopies.length > 1 ? (
              <>
                这个技能有 {movingCopies.length} 个目录由 {readers.map((agent) => agent.name).join('、')} 直接读取。停用会先把这些目录分别迁入
                SkillShelf 的受管库：
                {movingCopies.map((copy) => (
                  <code key={copy.path}>{copy.displayPath}</code>
                ))}
                ，<strong>原位置不再保留真实文件夹</strong>
                {alsoText}；其他已启用的 Agent 链接会改指新位置。操作可以撤销。
              </>
            ) : (
              <>
                这个目录现在由 {readers.map((agent) => agent.name).join('、')} 直接读取。停用会先把目录从{' '}
                <code>{movingCopies[0]!.displayPath}</code> 迁入{' '}
                {movedIsPrimary ? <code>{managedPath}</code> : 'SkillShelf 的受管库'}，
                <strong>原位置不再保留真实文件夹</strong>
                {alsoText}；其他已启用的 Agent 链接会改指新位置。操作可以撤销。
              </>
            )}
          </>
        ),
      };
    }
    if (flowDialog.kind === 'adopt-enable') {
      const managedPath =
        flowDialog.skill.managedHomeDisplayPath ?? `受管库 library/local/${flowDialog.skill.name}`;
      const ownerLabel = scopeLabel(snapshot, flowDialog.skill.ownerScope);
      const impact = adoptEnableImpact(snapshot, flowDialog.skill, flowDialog.agent.id);
      const otherNames = impact.otherReaders.map((agent) => agent.name).join('、');
      const unaffectedNames = impact.unaffectedReaders.map((agent) => agent.name).join('、');
      const allOtherNames = [otherNames, unaffectedNames].filter(Boolean).join('、');
      return {
        kicker: '跨范围启用原位技能',
        title: `在「${targetScopeName}」启用前先纳入管理「${flowDialog.skill.name}」？`,
        confirmLabel: '纳入管理并启用',
        cancelLabel: '先不',
        description: (
          <>
            原位技能要加入原位置以外的范围，需要先把本体从 <code>{flowDialog.skill.homeDisplayPath}</code> 迁入{' '}
            <code>{managedPath}</code>，<strong>原位置不再保留真实文件夹</strong>；其他已启用的 Agent
            链接会改指新位置。
            <ul className="confirm__facts">
              <li>
                <strong>目标{flowDialog.agent.name}</strong>
                将在「{targetScopeName}」启用
                {impact.targetReadsMovedCopy
                  ? '；它当前也直接读取该目录，启用后只在新范围生效，不在原范围保留链接。'
                  : '。'}
              </li>
              {allOtherNames ? (
                <>
                  <li>
                    <strong>其他读取者</strong>
                    {allOtherNames} 当前也直接读取将迁移的目录。
                  </li>
                  {impact.otherReaders.length > 0 ? (
                    <li>
                      <strong>保留访问</strong>
                      会为 {otherNames} 在各自根目录建立指向受管本体的链接，他们仍可在「{ownerLabel}」使用。
                    </li>
                  ) : null}
                  {impact.unaffectedReaders.length > 0 ? (
                    <li>
                      <strong>不受影响</strong>
                      {unaffectedNames} 已有其他副本或生效链接，迁移后仍然可见，不需要额外保留。
                    </li>
                  ) : null}
                </>
              ) : (
                <li>
                  <strong>其他读取者</strong>
                  没有其他 Agent 直接读取将迁移的目录。
                </li>
              )}
            </ul>
          </>
        ),
        children: null,
      };
    }
    const fromLabels = flowDialog.fromScopes
      .map((item) => `「${scopeLabel(snapshot, item)}」`)
      .join('、');
    return {
      kicker: '同一 Agent 不能同时在全局和工作区启用',
      title: `把 ${flowDialog.agent.name} 从${fromLabels}移到「${targetScopeName}」启用？`,
      confirmLabel: '停用原范围并在此启用',
      cancelLabel: '先不',
      description: (
        <>
          「{flowDialog.skill.name}」已在{fromLabels}为 {flowDialog.agent.name} 启用。确认后会先停用{fromLabels}的{' '}
          {flowDialog.agent.name}（移除对应投影），再在「{targetScopeName}」启用；其他 Agent 不受影响。操作可以撤销。
        </>
      ),
    };
  })();

  return (
    <TooltipPrimitive.Provider delayDuration={280} skipDelayDuration={120}>
      <RuntimeContext.Provider value={runtime}>
        <div className={cn('app-shell', isWide ? 'is-wide' : 'is-narrow')}>
          <a className="skip-link" href="#main">
            跳到主要内容
          </a>
          <TitleBar onSearch={focusSearch} onOpenCommand={() => setCommandOpen(true)} />
          <div className="app-body">
            <Sidebar />
            <main className="app-main" id="main" ref={mainRef} tabIndex={-1}>
              {view === 'inventory' ? <Inventory searchRef={searchInputRef} /> : null}
              {view === 'sources' ? <Sources /> : null}
              {view === 'trash' ? <RecycleBin /> : null}
              {view === 'settings' ? <Settings /> : null}
            </main>
            {view === 'inventory' && selectedSkill && isWide ? (
              <aside className="inspector-dock" aria-label={`「${selectedSkill.name}」的详情`}>
                <Inspector key={selectedSkill.id} skill={selectedSkill} variant="dock" onClose={closeInspector} />
              </aside>
            ) : null}
          </div>

          {view === 'inventory' && selectedSkill && !isWide ? (
            <Dialog.Root
              open
              onOpenChange={(open) => {
                if (!open) closeInspector();
              }}
            >
              <Dialog.Portal>
                <Dialog.Overlay className="drawer-overlay" />
                <Dialog.Content className="drawer-content">
                  <Dialog.Title className="sr-only">{selectedSkill.name} · 详情</Dialog.Title>
                  <Dialog.Description className="sr-only">
                    查看技能状态与路径，或移除该技能。按 Esc 关闭。
                  </Dialog.Description>
                  <Inspector key={selectedSkill.id} skill={selectedSkill} variant="drawer" onClose={closeInspector} />
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
          ) : null}

          <AddSourceDialog open={addSourceOpen} onOpenChange={setAddSourceOpen} />
          <AddWorkspaceDialog open={addWorkspaceOpen} onOpenChange={setAddWorkspaceOpen} />
          <CommandPalette open={commandOpen} onOpenChange={setCommandOpen} />

          <ConfirmDialog
            open={flowDialog !== null}
            onOpenChange={(open) => {
              if (open || flowBusy) return;
              setFlowDialog(null);
            }}
            kicker={flowCopy?.kicker}
            title={flowCopy?.title ?? ''}
            tone="danger"
            confirmLabel={flowCopy?.confirmLabel ?? '确认'}
            cancelLabel={flowCopy?.cancelLabel ?? '先不'}
            pending={flowBusy}
            error={flowError}
            onConfirm={() => void confirmFlow()}
            description={flowCopy?.description ?? ''}
          >
            {flowCopy?.children}
          </ConfirmDialog>

          <Toaster
            theme={resolvedTheme}
            position="bottom-right"
            offset={22}
            gap={10}
            duration={6000}
            visibleToasts={4}
            toastOptions={{ className: 'ss-toast' }}
          />
        </div>
      </RuntimeContext.Provider>
    </TooltipPrimitive.Provider>
  );
}
