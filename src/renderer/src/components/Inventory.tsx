import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import * as Checkbox from '@radix-ui/react-checkbox';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Info,
  Layers,
  LibraryBig,
  Minus,
  Plus,
  Search,
  Square,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type { AgentView, BatchSummary, ScopeKey, SkillView, Snapshot } from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { cn } from '../lib/cn';
import {
  inheritedGlobalSkillsForScope,
  ALL_SCOPE,
  GLOBAL_SCOPE,
  scopeLabel,
  scopesOf,
  shelfSkillsForScope,
  skillsForView,
  skillScopeText,
  sortSkills,
  summarizeSkillEverywhere,
  summarizeSkillScope,
  targetableAgents,
  type SkillScopeSummary,
  type ScopeOption,
} from '../lib/derive';
import { formatRelative } from '../lib/format';
import { useRuntime, type InventoryFilter } from '../hooks/useRuntime';
import { ConfirmDialog } from './ConfirmDialog';
import { SkillRow } from './SkillRow';
import { ShelfEmptyArt } from './EmptyArt';
import { GlobalShelfPicker } from './GlobalShelfPicker';
import { Kbd } from './ui';

interface InventoryProps {
  searchRef: RefObject<HTMLInputElement | null>;
}

const FILTERS: { key: InventoryFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'enabled', label: '已启用' },
  { key: 'attention', label: '需留意' },
];

/** Small shelves use the plain list; large shelves only mount rows near the viewport. */
const VIRTUALIZE_AFTER = 80;
const ROW_ESTIMATE = 114;
const COLLAPSE_STORAGE_KEY = 'skillshelf.inventory.collapsed.v1';

interface GroupNode {
  key: string;
  label: string;
  kind: 'local' | 'source';
  skills: SkillView[];
}

/** One entry of the scope switch: the all-skills view plus every real scope. */
type SwitchOption = ScopeOption & { isAll: boolean };

interface GroupTreeRow {
  kind: 'group';
  key: string;
  label: string;
  scopeLabel: string;
  skillIds: string[];
  selectableIds: string[];
  collapsed: boolean;
}

/** Only the scope that owns a skill's Home can select or remove it from the shelf. */
function isOwnedInScope(skill: SkillView, scopeKey: ScopeKey): boolean {
  return skill.ownerScope === scopeKey;
}

interface SkillTreeRow {
  kind: 'skill';
  key: string;
  skill: SkillView;
}

type TreeRow = GroupTreeRow | SkillTreeRow;

function readCollapsed(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSE_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((item): item is string => typeof item === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function writeCollapsed(next: Set<string>): void {
  try {
    window.localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify([...next]));
  } catch {
    // storage is a convenience; the tree still works without it
  }
}

function buildGroups(skills: SkillView[], snapshot: Snapshot): GroupNode[] {
  const groups = new Map<string, GroupNode>();
  const orderedKeys: string[] = [];
  const ensureGroup = (key: string, label: string, kind: GroupNode['kind']): GroupNode => {
    const existing = groups.get(key);
    if (existing) return existing;
    const node: GroupNode = { key, label, kind, skills: [] };
    groups.set(key, node);
    orderedKeys.push(key);
    return node;
  };
  for (const source of snapshot.sources) {
    ensureGroup(`source:${source.id}`, source.label, 'source');
  }
  const hasLocal = skills.some((skill) => skill.origin === 'local');
  if (hasLocal) ensureGroup('local', '本地', 'local');

  for (const skill of skills) {
    const groupKey = skill.origin === 'local' ? 'local' : `source:${skill.remote?.sourceId ?? 'unknown'}`;
    const group =
      groups.get(groupKey) ??
      ensureGroup(groupKey, skill.remote?.label ?? '未知来源', skill.origin === 'local' ? 'local' : 'source');
    group.skills.push(skill);
  }

  const sourceOrder = new Map(snapshot.sources.map((source, index) => [`source:${source.id}`, index]));
  const ordered = orderedKeys.map((key) => groups.get(key)!).filter(Boolean);
  // Keep groups with visible skills only; source order first, local last.
  return ordered
    .filter((group) => group.skills.length > 0)
    .sort((a, b) => {
      const aOrder = a.kind === 'local' ? Number.MAX_SAFE_INTEGER : (sourceOrder.get(a.key) ?? Number.MAX_SAFE_INTEGER);
      const bOrder = b.kind === 'local' ? Number.MAX_SAFE_INTEGER : (sourceOrder.get(b.key) ?? Number.MAX_SAFE_INTEGER);
      return aOrder - bOrder;
    });
}

function flattenTree(
  groups: GroupNode[],
  collapsed: Set<string>,
  forceExpand: boolean,
  isSelectable: (skill: SkillView) => boolean,
): TreeRow[] {
  const rows: TreeRow[] = [];
  const isCollapsed = (key: string): boolean => !forceExpand && collapsed.has(key);
  for (const group of groups) {
    const groupCollapsed = isCollapsed(group.key);
    const selectableIds = group.skills.filter(isSelectable).map((skill) => skill.id);
    rows.push({
      kind: 'group',
      key: `row:${group.key}`,
      label: group.label,
      scopeLabel: group.kind === 'local' ? '本地技能' : '远端来源',
      skillIds: group.skills.map((skill) => skill.id),
      selectableIds,
      collapsed: groupCollapsed,
    });
    if (groupCollapsed) continue;
    for (const skill of group.skills) {
      rows.push({ kind: 'skill', key: `skill:${skill.id}`, skill });
    }
  }
  return rows;
}

interface BatchResultView {
  title: string;
  summary: BatchSummary;
  items: Array<{ key: string; label: string; tone: 'ok' | 'skipped' | 'failed'; message: string }>;
}

export function Inventory({ searchRef }: InventoryProps) {
  const runtime = useRuntime();
  const {
    snapshot,
    app,
    scopeKey,
    setScope,
    openAddSource,
    openAddWorkspace,
    openPath,
    pendingActivations,
    openSkill,
    goToView,
    adopt,
    toggleBookmarkActivation,
    removeSkill,
  } = runtime;

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<InventoryFilter>('all');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => readCollapsed());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchScope, setBatchScope] = useState<ScopeKey>(scopeKey);
  const [batchAgents, setBatchAgents] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchResult, setBatchResult] = useState<BatchResultView | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removeLocalChanges, setRemoveLocalChanges] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [singleRemoveTarget, setSingleRemoveTarget] = useState<{ skillId: string; name: string } | null>(null);
  const [singleRemoving, setSingleRemoving] = useState(false);
  const [singleRemoveError, setSingleRemoveError] = useState<string | null>(null);

  // A new scope is a fresh reading of the shelf: start from a clean view.
  useEffect(() => {
    setQuery('');
    setFilter('all');
    setSelectedIds(new Set());
    setBatchScope(scopeKey === ALL_SCOPE ? GLOBAL_SCOPE : scopeKey);
    setBatchResult(null);
    setPickerOpen(false);
  }, [scopeKey]);

  useEffect(() => {
    writeCollapsed(collapsed);
  }, [collapsed]);

  // Drop selections for skills that left the shelf after a background snapshot.
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const known = new Set(snapshot.skills.map((skill) => skill.id));
      const next = new Set([...prev].filter((id) => known.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [snapshot.skills]);

  const agents = useMemo(() => targetableAgents(snapshot), [snapshot]);
  const workspace = snapshot.workspaces.find((item) => item.id === scopeKey);
  const isAll = scopeKey === ALL_SCOPE;
  const isGlobal = scopeKey === GLOBAL_SCOPE;
  /** 全部 and 全局 are not bound to one workspace: batch actions pick their scope, the picker stays closed. */
  const isLibraryView = isGlobal || isAll;
  const scopeName = isAll ? '全部' : isGlobal ? '全局' : (workspace?.name ?? '未知工作区');
  const shelfSkills = useMemo(() => skillsForView(snapshot, scopeKey), [snapshot, scopeKey]);
  const inheritedGlobal = useMemo(
    () => (isAll ? [] : inheritedGlobalSkillsForScope(snapshot, scopeKey)),
    [snapshot, scopeKey, isAll],
  );
  const total = shelfSkills.length;

  // Batch Agent choice starts empty; prune ids that are no longer targetable.
  useEffect(() => {
    setBatchAgents((prev) => {
      if (prev.size === 0) return prev;
      const known = new Set(agents.map((agent) => agent.id));
      const kept = [...prev].filter((id) => known.has(id));
      return kept.length === prev.size ? prev : new Set(kept);
    });
  }, [agents]);

  const summaries = useMemo(() => {
    const map = new Map<string, SkillScopeSummary>();
    for (const skill of shelfSkills) {
      map.set(
        skill.id,
        isAll
          ? summarizeSkillEverywhere(snapshot, skill, agents)
          : summarizeSkillScope(snapshot, skill, scopeKey, agents),
      );
    }
    return map;
  }, [snapshot, shelfSkills, scopeKey, agents, isAll]);

  const attentionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, summary] of summaries) {
      if (summary.attention) ids.add(id);
    }
    return ids;
  }, [summaries]);

  const enabledCount = useMemo(
    () => shelfSkills.filter((skill) => summaries.get(skill.id)?.enabled).length,
    [shelfSkills, summaries],
  );
  const attentionCount = attentionIds.size;

  const counts: Record<InventoryFilter, number> = {
    all: total,
    enabled: enabledCount,
    attention: attentionCount,
  };

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = shelfSkills.filter((skill) => {
      const summary = summaries.get(skill.id);
      if (filter === 'enabled' && !summary?.enabled) return false;
      if (filter === 'attention' && !summary?.attention) return false;
      if (needle && !`${skill.name}\n${skill.description}`.toLowerCase().includes(needle)) return false;
      return true;
    });
    return sortSkills(list, attentionIds);
  }, [shelfSkills, summaries, filter, query, attentionIds]);

  const forceExpand = query.trim() !== '' || filter !== 'all';

  const groups = useMemo(() => buildGroups(filtered, snapshot), [filtered, snapshot]);
  const rows = useMemo(
    () =>
      flattenTree(
        groups,
        collapsed,
        forceExpand,
        isAll ? () => true : (skill) => isOwnedInScope(skill, scopeKey),
      ),
    [groups, collapsed, forceExpand, scopeKey, isAll],
  );
  const visibleSkillCount = rows.filter((row) => row.kind === 'skill').length;

  const hasActiveFilters = query.trim() !== '' || filter !== 'all';

  const clearFilters = (): void => {
    setQuery('');
    setFilter('all');
    searchRef.current?.focus();
  };

  const toggleCollapsed = (key: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const setAllExpanded = (expand: boolean): void => {
    if (expand) {
      setCollapsed(new Set());
      return;
    }
    const next = new Set<string>();
    for (const row of rows) {
      if (row.kind === 'group') next.add(row.key.replace(/^row:/, ''));
    }
    setCollapsed(next);
  };

  const toggleSelectSkill = (skillId: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(skillId)) next.delete(skillId);
      else next.add(skillId);
      return next;
    });
  };

  const toggleSelectMany = (ids: string[], checked: boolean): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const selectedSkills = useMemo(
    () => shelfSkills.filter((skill) => selectedIds.has(skill.id)),
    [shelfSkills, selectedIds],
  );

  const dirtySelected = useMemo(
    () =>
      selectedSkills.filter(
        (skill) =>
          skill.origin === 'remote' &&
          (skill.status === 'drifted' || skill.status === 'conflict' || skill.status === 'local-retained'),
      ),
    [selectedSkills],
  );

  const listRef = useRef<HTMLUListElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const virtualize = visibleSkillCount > VIRTUALIZE_AFTER;

  // `.app-main` scrolls the whole page, while the virtualizer measures its
  // viewport from the top of that scroll container. Track the list's offset
  // inside the scroll content so the two coordinate systems agree.
  useLayoutEffect(() => {
    if (!virtualize) return;
    const list = listRef.current;
    const scroll = document.getElementById('main');
    if (!list || !scroll) return;
    const next = Math.max(
      0,
      Math.round(list.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop),
    );
    setScrollMargin((previous) => (previous === next ? previous : next));
  }, [virtualize, rows.length, scopeKey, snapshot.revision, runtime.isWide, runtime.selectedSkillId]);

  const rowVirtualizer = useVirtualizer<HTMLElement, HTMLLIElement>({
    count: rows.length,
    getScrollElement: () => document.getElementById('main'),
    estimateSize: (index) => (rows[index]?.kind === 'skill' ? ROW_ESTIMATE : 46),
    overscan: 6,
    scrollMargin,
    getItemKey: (index) => rows[index]?.key ?? index,
    enabled: virtualize,
  });

  const toggleAgentChoice = (id: string): void => {
    setBatchAgents((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const runBatchActivation = async (enabled: boolean): Promise<void> => {
    if (batchBusy) return;
    if (selectedSkills.length === 0) return;
    const agentIds = agents.filter((agent) => batchAgents.has(agent.id)).map((agent) => agent.id);
    if (agentIds.length === 0) {
      toast.error('请至少选择一个 Agent');
      return;
    }
    setBatchBusy(true);
    try {
      const result = await api.batchSetActivation({
        skillIds: selectedSkills.map((skill) => skill.id),
        agentIds,
        scopeKey: isLibraryView ? batchScope : scopeKey,
        enabled,
      });
      adopt(result.snapshot);
      const nonOk = result.results.filter((item) => item.outcome !== 'ok');
      const view: BatchResultView = {
        title: result.message,
        summary: result.summary,
        items: result.results.map((item) => ({
          key: `${item.skillId}:${item.agentId}`,
          label: `${item.skillName} · ${item.agentName}`,
          tone: item.outcome,
          message: item.message,
        })),
      };
      setBatchResult(view);
      if (result.summary.failed > 0 || result.summary.skipped > 0) {
        toast.warning(result.message, {
          description: nonOk
            .slice(0, 3)
            .map((item) => `${item.skillName} · ${item.agentName}：${item.message}`)
            .join('\n'),
        });
      } else {
        toast.success(result.message);
      }
      setSelectedIds(new Set());
    } catch (error) {
      toast.error(enabled ? '批量启用没有完成' : '批量停用没有完成', { description: errorMessage(error) });
    } finally {
      setBatchBusy(false);
    }
  };

  const handleConfirmRemove = async (): Promise<void> => {
    if (removing) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      const affected = removeLocalChanges
        ? selectedSkills
        : selectedSkills.filter((skill) => !dirtySelected.some((dirty) => dirty.id === skill.id));
      const result = await api.batchRemoveSkills({
        skillIds: affected.map((skill) => skill.id),
        ...(removeLocalChanges ? { includeLocalChanges: true } : {}),
      });
      adopt(result.snapshot);
      setRemoveOpen(false);
      setRemoveLocalChanges(false);
      setBatchResult({
        title: result.message,
        summary: result.summary,
        items: result.results.map((item) => ({
          key: item.skillId,
          label: item.skillName,
          tone: item.outcome,
          message: item.message,
        })),
      });
      if (result.summary.failed > 0 || result.summary.skipped > 0) {
        toast.warning(result.message, {
          description: result.results
            .filter((item) => item.outcome !== 'ok')
            .slice(0, 3)
            .map((item) => `${item.skillName}：${item.message}`)
            .join('\n'),
        });
      } else {
        toast.success(result.message, {
          description: result.results
            .filter((item) => item.preservedPath)
            .slice(0, 1)
            .map((item) => item.message)
            .join('\n'),
        });
      }
      setSelectedIds(new Set());
    } catch (error) {
      setRemoveError(errorMessage(error));
    } finally {
      setRemoving(false);
    }
  };

  const confirmSingleRemove = async (): Promise<void> => {
    if (!singleRemoveTarget || singleRemoving) return;
    setSingleRemoving(true);
    setSingleRemoveError(null);
    const result = await removeSkill(singleRemoveTarget.skillId);
    setSingleRemoving(false);
    if (result) {
      setSingleRemoveTarget(null);
    } else {
      setSingleRemoveError('移除没有完成，请重试。');
    }
  };

  const skillRowFor = (skill: SkillView, virtualRow?: { index: number; start: number }) => {
    const summary = summaries.get(skill.id);
    if (!summary) return null;
    const selectable = isAll || isOwnedInScope(skill, scopeKey);
    return (
      <SkillRow
        key={`skill:${skill.id}`}
        skill={skill}
        agents={agents}
        snapshot={snapshot}
        scopeKey={scopeKey}
        scopeName={scopeName}
        summary={summary}
        selected={runtime.selectedSkillId === skill.id}
        pendingKeys={pendingActivations}
        onOpen={() => openSkill(skill.id)}
        onAgentClick={isAll ? undefined : (agent) => toggleBookmarkActivation(skill, agent, scopeKey)}
        showBookmarks={!isAll}
        scopeText={isAll ? skillScopeText(snapshot, skill) : undefined}
        onRemove={
          selectable
            ? () => {
                setSingleRemoveError(null);
                setSingleRemoveTarget({ skillId: skill.id, name: skill.name });
              }
            : undefined
        }
        selectedForBatch={selectable && selectedIds.has(skill.id)}
        onToggleSelect={selectable ? () => toggleSelectSkill(skill.id) : undefined}
        rowRef={virtualRow ? rowVirtualizer.measureElement : undefined}
        virtualIndex={virtualRow?.index}
        style={
          virtualRow
            ? {
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualRow.start - scrollMargin}px)`,
              }
            : undefined
        }
      />
    );
  };

  const renderRow = (row: TreeRow, virtualRow?: { index: number; start: number }) => {
    if (row.kind === 'skill') {
      return skillRowFor(row.skill, virtualRow);
    }
    const style = virtualRow
      ? {
          position: 'absolute' as const,
          top: 0,
          left: 0,
          width: '100%',
          transform: `translateY(${virtualRow.start - scrollMargin}px)`,
        }
      : undefined;
    const virtualProps = virtualRow ? { ref: rowVirtualizer.measureElement, 'data-index': virtualRow.index } : {};
    const selectedCount = row.selectableIds.filter((id) => selectedIds.has(id)).length;
    const allSelected = row.selectableIds.length > 0 && selectedCount === row.selectableIds.length;
    const someSelected = selectedCount > 0 && selectedCount < row.selectableIds.length;
    const stats = row.skillIds.reduce(
      (acc, id) => {
        const summary = summaries.get(id);
        if (summary?.enabled) acc.enabled += 1;
        if (summary?.attention) acc.attention += 1;
        return acc;
      },
      { enabled: 0, attention: 0 },
    );
    return (
      <li
        {...virtualProps}
        key={row.key}
        style={style}
        className={cn('tree-row', 'tree-group', row.collapsed && 'is-collapsed')}
      >
        <div className="tree-row__inner">
          {row.selectableIds.length > 0 ? (
            <Checkbox.Root
              className="checkbox"
              aria-label={`选择「${row.label}」下全部技能`}
              checked={allSelected ? true : someSelected ? 'indeterminate' : false}
              onCheckedChange={(checked) => toggleSelectMany(row.selectableIds, checked === true)}
            >
              <Checkbox.Indicator className="checkbox__indicator">
                {someSelected ? (
                  <Minus size={12} strokeWidth={2.8} aria-hidden="true" />
                ) : (
                  <Check size={12} strokeWidth={2.8} aria-hidden="true" />
                )}
              </Checkbox.Indicator>
            </Checkbox.Root>
          ) : (
            <span className="tree-row__check-spacer" aria-hidden="true" />
          )}
          <button
            type="button"
            className="tree-toggle"
            aria-expanded={!row.collapsed}
            onClick={() => toggleCollapsed(row.key.replace(/^row:/, ''))}
          >
            {row.collapsed ? (
              <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />
            ) : (
              <ChevronDown size={15} strokeWidth={2} aria-hidden="true" />
            )}
            {row.collapsed ? (
              <Folder size={16} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <FolderOpen size={16} strokeWidth={1.8} aria-hidden="true" />
            )}
            <span className="tree-row__label">{row.label}</span>
            <span className="tree-row__scope">{row.scopeLabel}</span>
            <span className="tree-row__meta">
              {row.skillIds.length} 个技能
              {stats.enabled > 0 ? ` · 已启用 ${stats.enabled}` : ''}
              {stats.attention > 0 ? ` · 需留意 ${stats.attention}` : ''}
            </span>
          </button>
        </div>
      </li>
    );
  };

  const workspaceName = workspace?.name ?? scopeName;
  const scopeOptions = useMemo(() => scopesOf(snapshot), [snapshot]);
  const switchOptions = useMemo<SwitchOption[]>(
    () => [
      { key: ALL_SCOPE, label: '全部', isGlobal: false, isAll: true },
      ...scopeOptions.map((option) => ({ ...option, isAll: false })),
    ],
    [scopeOptions],
  );
  const scopeCounts = useMemo(() => {
    const counts = new Map<string, number>([[ALL_SCOPE, snapshot.skills.length]]);
    for (const option of scopeOptions) {
      counts.set(option.key, shelfSkillsForScope(snapshot, option.key).length);
    }
    return counts;
  }, [scopeOptions, snapshot]);
  const batchScopeLabel = isLibraryView ? scopeLabel(snapshot, batchScope) : scopeName;

  return (
    <div className="view inventory">
      <header className="page-head">
        <div className="page-head__text">
          <p className="overline">
            <span className="overline__rule" aria-hidden="true" />
            技能库存 · {isAll ? '全部已收录技能' : isGlobal ? '全局作用域' : '工作区作用域'}
          </p>
          <h1 className="display-title">技能库</h1>
        </div>
        <div className="page-head__actions">
          <button type="button" className="btn btn--soft" onClick={openAddWorkspace}>
            <FolderPlus size={15} strokeWidth={2} aria-hidden="true" />
            添加工作区
          </button>
          {isLibraryView ? (
            <button type="button" className="btn btn--primary" onClick={openAddSource}>
              <Plus size={15} strokeWidth={2.2} aria-hidden="true" />
              添加远端来源
            </button>
          ) : (
            <button type="button" className="btn btn--primary" onClick={() => setPickerOpen(true)}>
              <LibraryBig size={15} strokeWidth={2} aria-hidden="true" />
              从全局书库启用…
            </button>
          )}
        </div>
      </header>

      <div className="scope-switch" role="group" aria-label="技能库范围视图">
        {switchOptions.map((option) => {
          const active = option.key === scopeKey;
          const count = scopeCounts.get(option.key) ?? 0;
          return (
            <button
              key={option.key}
              type="button"
              className={cn('scope-switch__item', active && 'is-active')}
              aria-pressed={active}
              title={option.workspace?.displayPath}
              onClick={() => setScope(option.key)}
            >
              {option.isAll ? (
                <Layers size={14} strokeWidth={1.8} aria-hidden="true" />
              ) : option.isGlobal ? (
                <LibraryBig size={14} strokeWidth={1.8} aria-hidden="true" />
              ) : (
                <Folder size={14} strokeWidth={1.8} aria-hidden="true" />
              )}
              <span className="scope-switch__label">{option.label}</span>
              <span className="scope-switch__count" aria-label={`${count} 个技能`}>
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {!isLibraryView && inheritedGlobal.length > 0 ? (
        <div className="notice notice--banner workspace-inherit-note" role="status">
          <Info size={16} strokeWidth={1.8} aria-hidden="true" />
          <span className="notice__text">另有 {inheritedGlobal.length} 个全局启用的技能对所有工作区生效。</span>
          <button type="button" className="btn btn--soft btn--sm" onClick={() => setScope('global')}>
            查看全局
          </button>
        </div>
      ) : null}

      {total === 0 ? (
        snapshot.skills.length === 0 ? (
          isLibraryView ? (
            <section className="empty-state empty-state--inventory" aria-labelledby="empty-shelf-title">
              <ShelfEmptyArt className="empty-state__art" />
              <h2 id="empty-shelf-title" className="empty-state__title">
                技能库还空着
              </h2>
              <p className="empty-state__text">
                从 GitHub 添加一个远端来源，或把自写技能放进本地目录，它们会自动出现在这里。
              </p>
              <div className="empty-state__actions">
                <button type="button" className="btn btn--primary" onClick={openAddSource}>
                  <Plus size={15} strokeWidth={2.2} aria-hidden="true" />
                  添加远端来源
                </button>
                <button
                  type="button"
                  className="btn btn--quiet"
                  onClick={() => void openPath({ kind: 'default-local' })}
                >
                  <FolderPlus size={15} strokeWidth={1.8} aria-hidden="true" />
                  打开本地目录
                </button>
                <button type="button" className="btn btn--quiet" onClick={openAddWorkspace}>
                  <FolderPlus size={15} strokeWidth={1.8} aria-hidden="true" />
                  添加工作区
                </button>
              </div>
              <p className="empty-state__hint">
                默认会扫描 <code>{app.defaultLocalDirDisplay}</code>，也会读取已注册工作区项目里的 Agent 技能目录；扫描只登记，不改写文件。
              </p>
            </section>
          ) : (
            <section className="empty-state empty-state--inventory" aria-labelledby="empty-workspace-title">
              <ShelfEmptyArt className="empty-state__art" />
              <h2 id="empty-workspace-title" className="empty-state__title">
                「{workspaceName}」还没有技能
              </h2>
              <p className="empty-state__text">
                把技能放进项目自己的 Agent 技能目录（例如 <code>.claude/skills/&lt;name&gt;/SKILL.md</code>），SkillShelf 会原地读取并显示在这里。
              </p>
              <div className="empty-state__actions">
                <button type="button" className="btn btn--primary" onClick={() => setPickerOpen(true)}>
                  <LibraryBig size={15} strokeWidth={2} aria-hidden="true" />
                  从全局书库启用…
                </button>
              </div>
              <p className="empty-state__hint">
                只读取项目目录，不会移动、复制或改写其中的文件。全局书库里的技能启用到这里后会和项目里的技能一起显示。
              </p>
            </section>
          )
        ) : (
          <section className="empty-state empty-state--inventory" aria-labelledby="empty-scope-title">
            <ShelfEmptyArt className="empty-state__art" />
            <h2 id="empty-scope-title" className="empty-state__title">
              {isGlobal ? '全局还没有启用任何技能' : `「${workspaceName}」还没有启用任何技能`}
            </h2>
            <p className="empty-state__text">
              技能库里已收录 {snapshot.skills.length} 个技能，在{isGlobal ? '全局' : `「${workspaceName}」`}启用之后才会出现在这里。
            </p>
            <div className="empty-state__actions">
              <button type="button" className="btn btn--primary" onClick={() => setScope(ALL_SCOPE)}>
                <Layers size={15} strokeWidth={2} aria-hidden="true" />
                查看全部技能
              </button>
              {!isGlobal ? (
                <button type="button" className="btn btn--soft" onClick={() => setPickerOpen(true)}>
                  <LibraryBig size={15} strokeWidth={2} aria-hidden="true" />
                  从全局书库启用…
                </button>
              ) : null}
            </div>
          </section>
        )
      ) : (
        <>
          {agents.length === 0 ? (
            <div className="notice notice--banner" role="status">
              <Info size={16} strokeWidth={1.8} aria-hidden="true" />
              <span className="notice__text">
                还没有探测到可用的 Agent，技能暂时不能启用。可以到设置里查看内置 Agent，或添加一个自定义 Agent。
              </span>
              <button type="button" className="btn btn--soft btn--sm" onClick={() => goToView('settings')}>
                去设置添加 Agent
              </button>
            </div>
          ) : null}

          <div className="inventory-tools">
            <div className="inventory-tools__top">
              <div className="search-field">
                <Search size={16} strokeWidth={1.8} aria-hidden="true" className="search-field__icon" />
                <input
                  ref={searchRef}
                  id="inventory-search"
                  type="search"
                  className="search-field__input"
                  placeholder="搜索技能名称或描述…"
                  aria-label="搜索技能"
                  autoComplete="off"
                  spellCheck={false}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                {query ? (
                  <button
                    type="button"
                    className="search-field__clear"
                    aria-label="清除搜索"
                    onClick={() => {
                      setQuery('');
                      searchRef.current?.focus();
                    }}
                  >
                    <X size={14} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                ) : (
                  <span className="search-field__hint" aria-hidden="true">
                    <Kbd>/</Kbd>
                  </span>
                )}
              </div>
              <button
                type="button"
                className="btn btn--quiet btn--sm"
                onClick={() => setAllExpanded(true)}
                title="展开全部分组"
              >
                全部展开
              </button>
              <button
                type="button"
                className="btn btn--quiet btn--sm"
                onClick={() => setAllExpanded(false)}
                title="折叠全部分组"
              >
                全部折叠
              </button>
              <button type="button" className="btn btn--quiet btn--sm" onClick={() => void runtime.recheck()}>
                重新检查
              </button>
            </div>

            <div className="inventory-tools__bottom">
              <div className="chip-row" role="group" aria-label="按状态筛选技能">
                {FILTERS.map((item) => {
                  const active = filter === item.key;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={cn('chip', active && 'is-active', item.key === 'attention' && counts.attention > 0 && 'has-attention')}
                      aria-pressed={active}
                      onClick={() => setFilter(item.key)}
                    >
                      {item.key === 'attention' && counts.attention > 0 ? (
                        <span className="chip__dot" aria-hidden="true" />
                      ) : null}
                      {item.label}
                      <span className="chip__count">{counts[item.key]}</span>
                    </button>
                  );
                })}
              </div>
              <p className="result-count" aria-live="polite">
                {filtered.length === total ? `共 ${total} 个技能` : `显示 ${filtered.length} / ${total} 个技能`}
              </p>
            </div>
          </div>

          {selectedSkills.length > 0 ? (
            <div className="batch-bar" role="region" aria-label="批量操作">
              <div className="batch-bar__head">
                <strong>已选 {selectedSkills.length} 个技能</strong>
                <button type="button" className="link-btn link-btn--small" onClick={() => setSelectedIds(new Set())}>
                  清除选择
                </button>
              </div>
              <div className="batch-bar__controls">
                <label className="batch-choice__field">
                  <span>作用域</span>
                  {isLibraryView ? (
                    <select
                      className="select-field__control select-field__control--compact"
                      aria-label="批量操作作用域"
                      value={batchScope}
                      onChange={(event) => setBatchScope(event.target.value)}
                    >
                      <option value="global">全局</option>
                      {snapshot.workspaces.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="batch-choice__fixed">{scopeName}</span>
                  )}
                </label>
                <div className="batch-choice__agents" role="group" aria-label="批量操作的 Agent">
                  {agents.length === 0 ? (
                    <span className="muted-text">没有可用的 Agent，只能批量移除。</span>
                  ) : (
                    agents.map((agent: AgentView) => {
                      const on = batchAgents.has(agent.id);
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          className={cn('chip chip--small', on && 'is-active')}
                          aria-pressed={on}
                          onClick={() => toggleAgentChoice(agent.id)}
                        >
                          {agent.name}
                        </button>
                      );
                    })
                  )}
                </div>
                <div className="batch-bar__actions">
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    disabled={batchBusy || agents.length === 0 || batchAgents.size === 0}
                    aria-busy={batchBusy || undefined}
                    onClick={() => void runBatchActivation(true)}
                  >
                    批量启用
                  </button>
                  <button
                    type="button"
                    className="btn btn--soft btn--sm"
                    disabled={batchBusy || agents.length === 0 || batchAgents.size === 0}
                    onClick={() => void runBatchActivation(false)}
                  >
                    <Square size={13} strokeWidth={1.9} aria-hidden="true" />
                    批量停用
                  </button>
                  <button
                    type="button"
                    className="btn btn--quiet btn--sm btn--danger-text"
                    disabled={batchBusy}
                    onClick={() => {
                      setRemoveError(null);
                      setRemoveLocalChanges(false);
                      setRemoveOpen(true);
                    }}
                  >
                    <Trash2 size={14} strokeWidth={1.8} aria-hidden="true" />
                    批量移除…
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {batchResult ? (
            <details className="batch-result" open={batchResult.summary.failed > 0 || batchResult.summary.skipped > 0}>
              <summary className="batch-result__summary">
                <span>{batchResult.title}</span>
                <span className="batch-result__counts">
                  成功 {batchResult.summary.ok} · 跳过 {batchResult.summary.skipped} · 失败 {batchResult.summary.failed}
                </span>
                <button
                  type="button"
                  className="link-btn link-btn--small"
                  onClick={(event) => {
                    event.preventDefault();
                    setBatchResult(null);
                  }}
                >
                  收起
                </button>
              </summary>
              <ul className="batch-result__list">
                {batchResult.items.map((item) => (
                  <li key={item.key} className={cn('batch-result__item', `is-${item.tone}`)}>
                    <span className="batch-result__label">{item.label}</span>
                    <span className="batch-result__message">{item.message}</span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}

          {filtered.length === 0 ? (
            <div className="empty-state empty-state--filtered">
              <span className="empty-state__sigil" aria-hidden="true">
                <Search size={19} strokeWidth={1.6} />
              </span>
              <p className="empty-state__small-title">没有符合条件的技能</p>
              <p className="empty-state__text">
                没有找到
                {query.trim() ? `匹配「${query.trim()}」的` : '符合当前筛选的'}技能。换个词，或放宽筛选试试。
              </p>
              <button type="button" className="btn btn--soft btn--sm" onClick={clearFilters}>
                清除搜索与筛选
              </button>
            </div>
          ) : (
            <ul
              ref={listRef}
              className={cn('skill-list', virtualize && 'skill-list--virtual')}
              style={
                virtualize
                  ? { height: `${Math.max(0, rowVirtualizer.getTotalSize() - scrollMargin)}px` }
                  : undefined
              }
              aria-label={isAll ? '技能目录（全部技能）' : `技能目录（${scopeName} 作用域）`}
            >
              {virtualize
                ? rowVirtualizer.getVirtualItems().map((virtualRow) => {
                    const row = rows[virtualRow.index];
                    return row ? renderRow(row, { index: virtualRow.index, start: virtualRow.start }) : null;
                  })
                : rows.map((row) => renderRow(row))}
            </ul>
          )}

          <div className="inventory-foot">
            <span>
              共 {total} 个技能 · {attentionCount > 0 ? `${attentionCount} 个需留意` : '一切安静'}
            </span>
            <span className="inventory-foot__sep" aria-hidden="true">
              ·
            </span>
            <span>最近扫描 {formatRelative(snapshot.scannedAt)}</span>
            {filter === 'all' && attentionCount > 0 ? (
              <>
                <span className="inventory-foot__sep" aria-hidden="true">
                  ·
                </span>
                <span className="inventory-foot__note">
                  <TriangleAlert size={11} strokeWidth={2} aria-hidden="true" />
                  需留意的技能排在组内前面
                </span>
              </>
            ) : null}
            {hasActiveFilters ? (
              <>
                <span className="inventory-foot__sep" aria-hidden="true">
                  ·
                </span>
                <button type="button" className="link-btn link-btn--small" onClick={clearFilters}>
                  清除筛选
                </button>
              </>
            ) : null}
            {isLibraryView ? (
              <>
                <span className="inventory-foot__sep" aria-hidden="true">
                  ·
                </span>
                <span>批量作用域：{batchScopeLabel}</span>
              </>
            ) : null}
          </div>
        </>
      )}

      <GlobalShelfPicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        workspaceId={isLibraryView ? null : scopeKey}
        workspaceName={workspaceName}
      />

      <ConfirmDialog
        open={singleRemoveTarget !== null}
        onOpenChange={(open) => {
          if (!open && !singleRemoving) setSingleRemoveTarget(null);
        }}
        kicker="移除技能"
        title={`从技能库移除「${singleRemoveTarget?.name ?? ''}」？`}
        tone="danger"
        confirmLabel={singleRemoving ? '正在移除…' : '移除'}
        cancelLabel="取消"
        pending={singleRemoving}
        error={singleRemoveError}
        onConfirm={() => void confirmSingleRemove()}
        description={
          <>
            移除会撤掉已启用的链接并把技能从技能库拿掉，以后不再自动收录。远端技能会删除受管副本；
            本地技能会保留文件（已纳入管理的会尽量放回原目录，否则留在库里并给出路径），不会删除你的文件。
          </>
        }
      />

      <ConfirmDialog
        open={removeOpen}
        onOpenChange={(open) => {
          if (!open && !removing) setRemoveOpen(false);
        }}
        kicker="批量移除"
        title={`从书架移除 ${removeLocalChanges ? selectedSkills.length : selectedSkills.length - dirtySelected.length} 个技能？`}
        tone="danger"
        confirmLabel={
          removeLocalChanges
            ? `移除并删除 ${dirtySelected.length} 个技能的本地改动`
            : `移除 ${selectedSkills.length - dirtySelected.length} 个技能`
        }
        cancelLabel="先保留"
        pending={removing}
        error={removeError}
        onConfirm={() => void handleConfirmRemove()}
        description={
          isLibraryView ? (
            <>
              远端技能会删除其受管副本与应用创建的链接，非应用创建的链接保留；本地技能只注销记录，
              <strong>磁盘上的本地文件保留，不会删除</strong>。被占用或有本地改动未确认的项会跳过并逐项说明。
            </>
          ) : (
            <>
              工作区技能会从书架隐藏，<strong>项目目录与其中的文件保留在原处</strong>，后续扫描不再自动纳入；本应用创建的启用链接会移除，被占用的项会跳过并逐项说明。
            </>
          )
        }
      >
        <div className="confirm-summary">
          <p>
            {isLibraryView
              ? `本次选中 ${selectedSkills.length} 个：远端 ${selectedSkills.filter((skill) => skill.origin === 'remote').length} 个，本地 ${selectedSkills.filter((skill) => skill.origin === 'local').length} 个。`
              : `本次选中 ${selectedSkills.length} 个工作区技能。`}
          </p>
          {dirtySelected.length > 0 ? (
            <div className="confirm-local-changes">
              <label className="batch-option">
                <input
                  type="checkbox"
                  checked={removeLocalChanges}
                  onChange={(event) => setRemoveLocalChanges(event.target.checked)}
                />
                <span>
                  同时删除 {dirtySelected.length} 个包含本地改动的远端技能
                  {removeLocalChanges ? '（无法恢复）' : '（默认保留，不移除）'}
                </span>
              </label>
              <ul className="confirm__list" aria-label="包含本地改动的技能">
                {dirtySelected.map((skill) => (
                  <li key={skill.id}>
                    <span className="confirm__list-name">{skill.name}</span>
                    <span className="confirm__list-meta">{skill.statusLabel}</span>
                    <code>{skill.homeDisplayPath}</code>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </ConfirmDialog>
    </div>
  );
}
