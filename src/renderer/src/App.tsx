import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { Toaster, toast } from 'sonner';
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
import { api, errorMessage, hasBridge } from './lib/api';
import { cn } from './lib/cn';
import { activationKey, collectAttentions, issueActionKey, sourceIssuesForSkill } from './lib/derive';
import { refreshAllToast, showToneToast } from './lib/toast';
import { useMediaQuery } from './hooks/useMediaQuery';
import { useThemeSetting } from './hooks/useThemeSetting';
import {
  RuntimeContext,
  type IssueResolution,
  type Runtime,
  type View,
} from './hooks/useRuntime';
import { TitleBar } from './components/TitleBar';
import { Sidebar } from './components/Sidebar';
import { Inventory } from './components/Inventory';
import { Inspector } from './components/Inspector';
import { Sources } from './components/Sources';
import { Settings } from './components/Settings';
import { CommandPalette } from './components/CommandPalette';
import { AddSourceDialog } from './components/AddSourceDialog';
import { AddWorkspaceDialog } from './components/AddWorkspaceDialog';
import { BootErrorScreen, BootScreen } from './components/BootScreen';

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
  const [pendingActivations, setPendingActivations] = useState<ReadonlySet<string>>(new Set());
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
    if (scopeKey !== 'global' && !snapshot.workspaces.some((workspace) => workspace.id === scopeKey)) {
      setScopeKey('global');
    }
    if (selectedSkillId && !snapshot.skills.some((skill) => skill.id === selectedSkillId)) {
      setSelectedSkillId(null);
    }
  }, [snapshot, scopeKey, selectedSkillId]);

  // Each view and scope starts at the top of the shelf.
  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
  }, [view, scopeKey]);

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

  const setScope = useCallback((next: ScopeKey) => {
    setScopeKey(next);
    setView('inventory');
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

  const undoActivation = useCallback(
    async (undoToken: string): Promise<ActivationResult | null> => {
      try {
        const result = await api.undo({ undoToken });
        adopt(result.snapshot);
        if (result.verified && (result.outcome === 'active' || result.outcome === 'inactive')) {
          toast.success(result.message?.trim() || '已撤销上一步操作');
        } else if (result.outcome === 'broken' || result.outcome === 'blocked') {
          toast.error(result.message?.trim() || '撤销后状态异常，请打开检查器查看');
        } else {
          toast.warning(result.message?.trim() || '已撤销，但生效状态需要留意');
        }
        return result;
      } catch (error) {
        toast.error('无法撤销', { description: errorMessage(error) });
        return null;
      }
    },
    [adopt],
  );

  const setActivation = useCallback(
    async (input: ActivationRequest): Promise<ActivationResult | null> => {
      const key = activationKey(input.skillId, input.agentId, input.scopeKey);
      setPendingActivations((prev) => new Set(prev).add(key));
      const before = snapshotRef.current;
      const previousRelation = before?.activations.find(
        (item) =>
          item.skillId === input.skillId && item.agentId === input.agentId && item.scopeKey === input.scopeKey,
      );
      try {
        const result = await api.setActivation(input);
        adopt(result.snapshot);

        const current = snapshotRef.current;
        const agent = current?.agents.find((item) => item.id === input.agentId);
        const skill = current?.skills.find((item) => item.id === input.skillId);
        const relation =
          current?.activations.find(
            (item) =>
              item.skillId === input.skillId && item.agentId === input.agentId && item.scopeKey === input.scopeKey,
          ) ?? previousRelation;
        const scopeName =
          input.scopeKey === 'global'
            ? '全局'
            : (current?.workspaces.find((item) => item.id === input.scopeKey)?.name ?? '工作区');
        const fallback = `${agent?.name ?? 'Agent'} · ${scopeName}：${
          input.enabled ? '启用' : '停用'
        }「${skill?.name ?? '技能'}」`;
        const title = result.message?.trim() || fallback;
        const context = `${skill?.name ?? '技能'} · ${agent?.name ?? 'Agent'} · ${scopeName}`;
        // Blast-radius feedback: say where the link was written/removed and when
        // the Agent is expected to pick the change up, using the verified view.
        const targetPaths = [...new Set((relation?.targets ?? []).map((target) => target.displayPath))];
        const description = [
          context,
          targetPaths.length > 0 ? `${input.enabled ? '写入' : '移除'} ${targetPaths.join('、')}` : null,
          agent?.effectiveWhen ? `生效：${agent.effectiveWhen}` : null,
        ]
          .filter((part): part is string => Boolean(part))
          .join(' · ');
        const undoToken = result.undoToken;
        const options = {
          description,
          duration: 8000,
          ...(undoToken
            ? {
                action: {
                  label: '撤销',
                  onClick: () => {
                    void undoActivation(undoToken);
                  },
                },
              }
            : {}),
        };

        if (result.outcome === 'broken' || result.outcome === 'blocked') {
          toast.error(title, options);
        } else if (!result.verified || result.outcome === 'partial') {
          toast.warning(title, options);
        } else {
          toast.success(title, options);
        }
        return result;
      } catch (error) {
        toast.error('操作没有完成', { description: errorMessage(error) });
        return null;
      } finally {
        setPendingActivations((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [adopt, undoActivation],
  );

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
        return collectAttentions(snap, id).length + sourceIssuesForSkill(snap, skill).length;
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
          toast.error('重新检查没有完成', { description: errorMessage(error, '读取当前文件夹时遇到问题，请稍后重试。') });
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
      undoActivation,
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
    undoActivation,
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
              {view === 'settings' ? <Settings /> : null}
            </main>
            {view === 'inventory' && selectedSkill && isWide ? (
              <aside className="inspector-dock" aria-label={`「${selectedSkill.name}」的检查器`}>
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
                  <Dialog.Title className="sr-only">{selectedSkill.name} · 检查器</Dialog.Title>
                  <Dialog.Description className="sr-only">
                    查看技能的来源与版本、激活矩阵、需要留意的事项与路径诊断。按 Esc 关闭。
                  </Dialog.Description>
                  <Inspector key={selectedSkill.id} skill={selectedSkill} variant="drawer" onClose={closeInspector} />
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
          ) : null}

          <AddSourceDialog open={addSourceOpen} onOpenChange={setAddSourceOpen} />
          <AddWorkspaceDialog open={addWorkspaceOpen} onOpenChange={setAddWorkspaceOpen} />
          <CommandPalette open={commandOpen} onOpenChange={setCommandOpen} />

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
