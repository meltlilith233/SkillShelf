import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Checkbox from '@radix-ui/react-checkbox';
import * as Dialog from '@radix-ui/react-dialog';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { Check, CircleAlert } from 'lucide-react';
import { Toaster, toast } from 'sonner';
import type {
  ActivationRecoveryView,
  ActivationRequest,
  ActivationResult,
  ActivationView,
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
import { api, errorMessage, hasBridge, isApiError } from './lib/api';
import { cn } from './lib/cn';
import {
  activationKey,
  adoptEnableImpact,
  ALL_SCOPE,
  collectAttentions,
  conflictingRelationsFor,
  getBookmarkState,
  isInPlaceNative,
  issueActionKey,
  nativeStopImpact,
  scopeLabel,
  sourceIssuesForSkill,
  type MatrixCellState,
} from './lib/derive';
import { refreshAllToast, showToneToast } from './lib/toast';
import { useMediaQuery } from './hooks/useMediaQuery';
import { useThemeSetting } from './hooks/useThemeSetting';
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

type FlowDialog =
  | { kind: 'adopt-stop'; skill: SkillView; agent: AgentView; scopeKey: ScopeKey }
  | { kind: 'adopt-enable'; skill: SkillView; agent: AgentView; scopeKey: ScopeKey; conflicts: ActivationView[] }
  | { kind: 'move'; skill: SkillView; agent: AgentView; scopeKey: ScopeKey; fromScopes: ScopeKey[] };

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
  const [flowDialog, setFlowDialog] = useState<FlowDialog | null>(null);
  const [flowBusy, setFlowBusy] = useState(false);
  const [flowError, setFlowError] = useState<string | null>(null);
  const [keepOtherReaders, setKeepOtherReaders] = useState(true);
  const [dropConfirm, setDropConfirm] = useState(false);
  const [recoveryNotice, setRecoveryNotice] = useState<ActivationRecoveryView | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);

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

  const undoActivation = useCallback(
    async (undoToken: string): Promise<ActivationResult | null> => {
      try {
        const result = await api.undo({ undoToken });
        adopt(result.snapshot);
        if (result.verified && (result.outcome === 'active' || result.outcome === 'inactive')) {
          toast.success(result.message?.trim() || '已撤销上一步操作');
        } else if (result.outcome === 'broken' || result.outcome === 'blocked') {
          toast.error(result.message?.trim() || '撤销后状态异常');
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
      try {
        const result = await api.setActivation(input);
        adopt(result.snapshot);
        if (result.recovery) return result;
        const current = snapshotRef.current;
        const agent = current?.agents.find((item) => item.id === input.agentId);
        const skill = current?.skills.find((item) => item.id === input.skillId);
        const relation = current?.activations.find(
          (item) => item.skillId === input.skillId && item.agentId === input.agentId && item.scopeKey === input.scopeKey,
        );
        const scopeName = current ? scopeLabel(current, input.scopeKey) : '工作区';
        const fallback = `${agent?.name ?? 'Agent'} · ${scopeName}：${
          input.enabled ? '启用' : '停用'
        }「${skill?.name ?? '技能'}」`;
        const title = result.message?.trim() || fallback;
        const targetPaths = [...new Set((relation?.targets ?? []).map((target) => target.displayPath))];
        const description = [
          `${skill?.name ?? '技能'} · ${agent?.name ?? 'Agent'} · ${scopeName}`,
          targetPaths.length > 0 ? `${input.enabled ? '写入' : '移除'} ${targetPaths.join('、')}` : null,
          agent?.effectiveWhen ? `生效：${agent.effectiveWhen}` : null,
        ]
          .filter((part): part is string => Boolean(part))
          .join(' · ');
        const undoToken = result.undoToken;
        const options = {
          description,
          duration: 9000,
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
        if (result.outcome === 'broken' || result.outcome === 'blocked') toast.error(title, options);
        else if (!result.verified || result.outcome === 'partial') toast.warning(title, options);
        else toast.success(title, options);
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

  const adoptSkill = useCallback(
    async (input: AdoptSkillRequest): Promise<AdoptSkillResult | null> => {
      const key = `adopt:${input.skillId}`;
      setPendingActivations((prev) => new Set(prev).add(key));
      try {
        const result = await api.adoptSkill(input);
        adopt(result.snapshot);
        const moved = result.movedProjections.map((item) => `${item.agentName} ${item.displayPath}`);
        const adoptedCopies =
          result.adoptedCopies && result.adoptedCopies.length > 0
            ? result.adoptedCopies
            : [
                {
                  originDisplayPath: result.originDisplayPath,
                  managedHomeDisplayPath: result.managedHomeDisplayPath,
                },
              ];
        const description = [
          adoptedCopies.length === 1
            ? `目录 ${adoptedCopies[0]!.originDisplayPath} → ${adoptedCopies[0]!.managedHomeDisplayPath}`
            : `迁入受管库：${adoptedCopies.map((copy) => `${copy.originDisplayPath} → ${copy.managedHomeDisplayPath}`).join('；')}`,
          moved.length > 0 ? `保持启用并改指：${moved.join('、')}` : null,
        ]
          .filter((part): part is string => Boolean(part))
          .join(' · ');
        const undoToken = result.undoToken;
        const options = {
          description,
          duration: 12000,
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
        if (result.verified) toast.success(result.message, options);
        else if (result.outcome === 'partial') toast.warning(result.message, options);
        else toast.error(result.message, options);
        return result;
      } catch (error) {
        toast.error('停用没有完成', { description: errorMessage(error) });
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

  const removeSkill = useCallback(
    async (skillId: string): Promise<BatchRemoveSkillsResult | null> => {
      try {
        const result = await api.batchRemoveSkills({ skillIds: [skillId] });
        adopt(result.snapshot);
        const item = result.results[0];
        if (!item || item.outcome === 'failed') {
          toast.error(item?.message || '移除没有完成');
        } else if (item.outcome === 'skipped') {
          toast.warning(item.message);
        } else {
          toast.success(item.message);
        }
        return result;
      } catch (error) {
        toast.error('移除没有完成', { description: errorMessage(error, '请稍后重试。') });
        return null;
      }
    },
    [adopt],
  );

  const requestEnable = useCallback(
    (skill: SkillView, agent: AgentView, targetScope: ScopeKey) => {
      const current = snapshotRef.current;
      if (!current) return;
      const conflicts = conflictingRelationsFor(current, skill.id, agent.id, targetScope);
      setFlowError(null);
      if (skill.placement === 'in-place' && targetScope !== skill.ownerScope) {
        setKeepOtherReaders(true);
        setDropConfirm(false);
        setFlowDialog({ kind: 'adopt-enable', skill, agent, scopeKey: targetScope, conflicts });
        return;
      }
      if (conflicts.length > 0) {
        setFlowDialog({
          kind: 'move',
          skill,
          agent,
          scopeKey: targetScope,
          fromScopes: conflicts.map((item) => item.scopeKey),
        });
        return;
      }
      void setActivation({ skillId: skill.id, agentId: agent.id, scopeKey: targetScope, enabled: true });
    },
    [setActivation],
  );

  const toggleBookmarkActivation = useCallback(
    (skill: SkillView, agent: AgentView, targetScope: ScopeKey) => {
      const current = snapshotRef.current;
      if (!current) return;
      const state = getBookmarkState(current, skill.id, agent.id, targetScope);
      if (state.kind === 'on') {
        void setActivation({ skillId: skill.id, agentId: agent.id, scopeKey: targetScope, enabled: false });
        return;
      }
      if (state.kind === 'off' || state.kind === 'inherited') {
        requestEnable(skill, agent, targetScope);
        return;
      }
      if (state.kind === 'native') {
        if (targetScope === skill.ownerScope && isInPlaceNative(skill, state.effective)) {
          setFlowError(null);
          setFlowDialog({ kind: 'adopt-stop', skill, agent, scopeKey: targetScope });
        } else {
          openSkill(skill.id);
        }
        return;
      }
      openSkill(skill.id);
    },
    [openSkill, requestEnable, setActivation],
  );

  const activateMatrixCell = useCallback(
    (skill: SkillView, agent: AgentView, targetScope: ScopeKey, cell: MatrixCellState) => {
      if (cell.click === 'enable' || cell.click === 'move') {
        requestEnable(skill, agent, targetScope);
        return;
      }
      if (cell.click === 'disable') {
        void setActivation({ skillId: skill.id, agentId: agent.id, scopeKey: targetScope, enabled: false });
        return;
      }
      if (cell.click === 'convert-native') {
        setFlowError(null);
        setFlowDialog({ kind: 'adopt-stop', skill, agent, scopeKey: targetScope });
        return;
      }
      if (cell.click === 'native-info') {
        const path = cell.effective?.winner?.displayPath ?? cell.effective?.shadowedBy?.displayPath;
        toast('原生可见，尚无激活记录', {
          description: `${agent.name} 在 ${path ? `${path} ` : ''}原本就可见。SkillShelf 只维护自己创建的投影，这里不提供直接停用。`,
        });
        return;
      }
      if (cell.click === 'focus-attention') {
        toast(cell.ariaLabel, { description: cell.tooltip });
      }
    },
    [requestEnable, setActivation],
  );

  const confirmFlow = useCallback(async (): Promise<void> => {
    const dialog = flowDialog;
    if (!dialog || flowBusy) return;
    setFlowBusy(true);
    setFlowError(null);
    try {
      if (dialog.kind === 'adopt-stop') {
        const result = await adoptSkill({ skillId: dialog.skill.id, agentId: dialog.agent.id });
        if (result) {
          if (result.verified) setFlowDialog(null);
          else setFlowError(result.message);
        } else {
          setFlowError('停用没有完成，请重试。');
        }
        return;
      }
      if (dialog.kind === 'move') {
        const result = await setActivation({
          skillId: dialog.skill.id,
          agentId: dialog.agent.id,
          scopeKey: dialog.scopeKey,
          enabled: true,
          replaceConflicts: true,
        });
        if (result) {
          if (result.recovery && !result.recovery.allRestored) {
            setFlowDialog(null);
            setRecoveryError(null);
            setRecoveryNotice(result.recovery);
            return;
          }
          if (result.verified || result.outcome === 'active' || result.outcome === 'partial') {
            setFlowDialog(null);
          } else {
            setFlowError(result.message);
          }
        } else {
          setFlowError('操作没有完成，请重试。');
        }
        return;
      }
      // adopt-enable: adopt the in-place Home, enable the target Agent and keep other readers in one backend operation.
      const current = snapshotRef.current;
      const impact = current
        ? adoptEnableImpact(current, dialog.skill, dialog.agent.id)
        : { movedCopy: undefined, targetReadsMovedCopy: false, otherReaders: [], unaffectedReaders: [] };
      if (impact.otherReaders.length > 0 && !keepOtherReaders && !dropConfirm) {
        setDropConfirm(true);
        return;
      }
      const pendingKey = `adopt:${dialog.skill.id}`;
      setPendingActivations((prev) => new Set(prev).add(pendingKey));
      try {
        let result: AdoptSkillResult;
        try {
          result = await api.adoptSkill({
            skillId: dialog.skill.id,
            enable: {
              agentId: dialog.agent.id,
              scopeKey: dialog.scopeKey,
              ...(dialog.conflicts.length > 0 ? { replaceConflicts: true } : {}),
              keepOtherReaders,
            },
          });
        } catch (error) {
          setFlowError(errorMessage(error));
          return;
        }
        adopt(result.snapshot);
        if (!result.verified) {
          setFlowError(result.message);
          return;
        }
        setFlowDialog(null);
        const description = [
          `本体 ${result.originDisplayPath} → ${result.managedHomeDisplayPath}`,
          dialog.agent.effectiveWhen ? `生效：${dialog.agent.effectiveWhen}` : null,
        ]
          .filter((part): part is string => Boolean(part))
          .join(' · ');
        const undoToken = result.undoToken;
        const options = {
          description,
          duration: 12000,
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
        if (result.outcome === 'partial') toast.warning(result.message, options);
        else toast.success(result.message, options);
      } finally {
        setPendingActivations((prev) => {
          const next = new Set(prev);
          next.delete(pendingKey);
          return next;
        });
      }
    } finally {
      setFlowBusy(false);
    }
  }, [adopt, adoptSkill, dropConfirm, flowBusy, flowDialog, keepOtherReaders, setActivation, undoActivation]);

  const retryRecovery = useCallback(async (): Promise<void> => {
    const notice = recoveryNotice;
    if (!notice?.retryToken || recoveryBusy) return;
    setRecoveryBusy(true);
    setRecoveryError(null);
    try {
      const result = await api.retryActivationRecovery({ retryToken: notice.retryToken });
      adopt(result.snapshot);
      if (result.verified) {
        setRecoveryNotice(null);
        toast.success(result.message);
        return;
      }
      if (result.recovery) setRecoveryNotice(result.recovery);
      setRecoveryError(result.message);
    } catch (error) {
      setRecoveryError(errorMessage(error));
      if (isApiError(error) && error.code === 'UNDO_EXPIRED') {
        setRecoveryNotice((current) =>
          current ? { ...current, retryToken: undefined } : current,
        );
      }
    } finally {
      setRecoveryBusy(false);
    }
  }, [adopt, recoveryBusy, recoveryNotice]);

  const viewRecoveryDetail = useCallback((): void => {
    const notice = recoveryNotice;
    if (!notice) return;
    setRecoveryNotice(null);
    setRecoveryError(null);
    openSkill(notice.skillId);
  }, [openSkill, recoveryNotice]);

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
      const movingCopies =
        impact.copies.length > 0
          ? impact.copies
          : [{ path: flowDialog.skill.homePath, displayPath: flowDialog.skill.homeDisplayPath, managed: false }];
      const managedPath =
        flowDialog.skill.managedHomeDisplayPath ?? `受管库 library/local/${flowDialog.skill.name}`;
      const movedIsPrimary =
        movingCopies.length === 1 &&
        movingCopies[0]!.path.replace(/\\/g, '/').toLowerCase() ===
          flowDialog.skill.homePath.replace(/\\/g, '/').toLowerCase();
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
      const conflictsText =
        flowDialog.conflicts.length > 0
          ? `同时会停用${flowDialog.conflicts
              .map((item) => `「${scopeLabel(snapshot, item.scopeKey)}」`)
              .join('、')}的 ${flowDialog.agent.name}（移除对应投影），因为同一个 Agent 不能同时在全局和工作区启用。`
          : '';
      if (dropConfirm && impact.otherReaders.length > 0) {
        return {
          kicker: '确认不保留其他 Agent 的访问',
          title: `确认让 ${otherNames} 失去「${flowDialog.skill.name}」的原范围可见？`,
          confirmLabel: '确认不保留并启用',
          cancelLabel: '返回',
          description: (
            <>
              你已取消“保留其他 Agent 原范围访问”。迁移「{flowDialog.skill.name}」后，
              <strong>{otherNames} 将不能再在「{ownerLabel}」看到该技能</strong>
              ；共享目录里的真实文件夹会被移走，也不会再为他们建立链接。
              {flowDialog.agent.name} 仍会在「{targetScopeName}」启用。操作可以撤销。
            </>
          ),
          children: null,
        };
      }
      const keepChecked = keepOtherReaders;
      return {
        kicker: '跨范围启用原位技能',
        title: `在「${targetScopeName}」启用前先纳入管理「${flowDialog.skill.name}」？`,
        confirmLabel: '纳入管理并启用',
        cancelLabel: '先不',
        description: (
          <>
            原位技能要加入原位置以外的范围，需要先把本体从 <code>{flowDialog.skill.homeDisplayPath}</code> 迁入{' '}
            <code>{managedPath}</code>，<strong>原位置不再保留真实文件夹</strong>；其他已启用的 Agent
            链接会改指新位置。{conflictsText}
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
                      <strong>{keepChecked ? '保留' : '已取消保留'}</strong>
                      {keepChecked
                        ? `会为 ${otherNames} 在各自根目录建立指向受管本体的链接，他们仍可在「${ownerLabel}」使用。`
                        : `不会建立链接，迁移后 ${otherNames} 将在「${ownerLabel}」失去可见。`}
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
        children:
          impact.otherReaders.length > 0 ? (
            <div className="confirm__option">
              <Checkbox.Root
                id={`keep-readers-${flowDialog.skill.id}`}
                className="checkbox"
                checked={keepChecked}
                onCheckedChange={(checked) => {
                  setKeepOtherReaders(checked === true);
                  setDropConfirm(false);
                }}
              >
                <Checkbox.Indicator className="checkbox__indicator">
                  <Check size={12} strokeWidth={2.8} aria-hidden="true" />
                </Checkbox.Indicator>
              </Checkbox.Root>
              <label htmlFor={`keep-readers-${flowDialog.skill.id}`}>
                保留 {otherNames} 在「{ownerLabel}」的访问
              </label>
            </div>
          ) : null,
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
              if (flowDialog?.kind === 'adopt-enable' && dropConfirm) {
                setDropConfirm(false);
                return;
              }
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

          {recoveryNotice ? (
            <Dialog.Root
              open
              onOpenChange={(open) => {
                if (!open && !recoveryBusy) {
                  setRecoveryNotice(null);
                  setRecoveryError(null);
                }
              }}
            >
              <Dialog.Portal>
                <Dialog.Overlay className="dialog-overlay" />
                <Dialog.Content className="dialog-content dialog-content--sm confirm-dialog">
                  <p className="dialog-kicker dialog-kicker--danger">
                    <span className="overline__rule" aria-hidden="true" />
                    跨范围移动未完成
                  </p>
                  <Dialog.Title className="dialog-title">
                    原范围没有恢复：{recoveryNotice.agentName} · 「{recoveryNotice.skillName}」
                  </Dialog.Title>
                  <Dialog.Description className="dialog-desc confirm-dialog__desc">
                    没有迁移到「{recoveryNotice.targetScopeLabel}」，恢复原范围时也失败。以下是从当前文件夹重新核对后的实际状态：
                  </Dialog.Description>
                  <ul className="confirm__facts" aria-label="各范围实际状态">
                    {recoveryNotice.states.map((state) => (
                      <li key={state.scopeKey}>
                        <strong>{state.scopeLabel}</strong>
                        {state.active ? '已生效' : '未生效'}
                      </li>
                    ))}
                  </ul>
                  {recoveryNotice.oldScopes.some((item) => !item.restored) ? (
                    <ul className="confirm__list" aria-label="未恢复的原范围">
                      {recoveryNotice.oldScopes
                        .filter((item) => !item.restored)
                        .map((item) => (
                          <li key={item.scopeKey}>
                            <span className="confirm__list-name">{item.scopeLabel}</span>
                            <span className="confirm__list-meta">未恢复</span>
                            {item.message ? <code>{item.message}</code> : null}
                          </li>
                        ))}
                    </ul>
                  ) : null}
                  {recoveryError ? (
                    <p className="inline-error" role="alert">
                      <CircleAlert size={15} aria-hidden="true" />
                      <span>{recoveryError}</span>
                    </p>
                  ) : null}
                  <div className="dialog-actions">
                    <button
                      type="button"
                      className="btn btn--quiet"
                      disabled={recoveryBusy}
                      onClick={() => {
                        setRecoveryNotice(null);
                        setRecoveryError(null);
                      }}
                    >
                      关闭
                    </button>
                    <button
                      type="button"
                      className="btn btn--quiet"
                      disabled={recoveryBusy}
                      onClick={viewRecoveryDetail}
                    >
                      查看详情
                    </button>
                    <button
                      type="button"
                      className="btn btn--primary"
                      disabled={recoveryBusy || !recoveryNotice.retryToken}
                      aria-busy={recoveryBusy || undefined}
                      title={recoveryNotice.retryToken ? undefined : '重试已过期，请重新检查当前状态'}
                      onClick={() => void retryRecovery()}
                    >
                      {recoveryBusy ? '重试中…' : '重试恢复原范围'}
                    </button>
                  </div>
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
          ) : null}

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
