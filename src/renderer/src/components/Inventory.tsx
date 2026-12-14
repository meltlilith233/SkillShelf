import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ChevronDown, FolderOpen, Info, Plus, Search, TriangleAlert, X } from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { toast } from 'sonner';
import type { AgentView, SkillView } from '@shared/contracts';
import { cn } from '../lib/cn';
import {
  activationKey,
  scopeLabel,
  sortSkills,
  summarizeSkillScope,
  targetableAgents,
  type BookmarkState,
  type SkillScopeSummary,
} from '../lib/derive';
import { formatRelative } from '../lib/format';
import { useRuntime, type InventoryFilter } from '../hooks/useRuntime';
import { Kbd } from './ui';
import { SkillRow } from './SkillRow';
import { ShelfEmptyArt } from './EmptyArt';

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
    setActivation,
    pendingActivations,
    openSkill,
    goToView,
  } = runtime;

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<InventoryFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<string>('all');

  // A new scope is a fresh reading of the shelf: start from a clean view.
  useEffect(() => {
    setQuery('');
    setFilter('all');
    setSourceFilter('all');
  }, [scopeKey]);

  const agents = useMemo(() => targetableAgents(snapshot), [snapshot]);
  const workspace = snapshot.workspaces.find((item) => item.id === scopeKey);
  const isGlobal = scopeKey === 'global';
  const scopeName = isGlobal ? '全局' : (workspace?.name ?? '未知工作区');
  const total = snapshot.skills.length;

  const summaries = useMemo(() => {
    const map = new Map<string, SkillScopeSummary>();
    for (const skill of snapshot.skills) {
      map.set(skill.id, summarizeSkillScope(snapshot, skill, scopeKey, agents));
    }
    return map;
  }, [snapshot, scopeKey, agents]);

  const attentionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, summary] of summaries) {
      if (summary.attention) ids.add(id);
    }
    return ids;
  }, [summaries]);

  const enabledCount = useMemo(
    () => snapshot.skills.filter((skill) => summaries.get(skill.id)?.enabled).length,
    [snapshot.skills, summaries],
  );
  const attentionCount = attentionIds.size;

  const counts: Record<InventoryFilter, number> = {
    all: total,
    enabled: enabledCount,
    attention: attentionCount,
  };

  const sourceOptions = useMemo(() => {
    const options: { value: string; label: string }[] = [{ value: 'all', label: '全部来源' }];
    if (snapshot.skills.some((skill) => skill.origin === 'local')) {
      options.push({ value: 'local', label: '本地技能' });
    }
    for (const source of snapshot.sources) {
      options.push({ value: `source:${source.id}`, label: source.label });
    }
    return options;
  }, [snapshot.skills, snapshot.sources]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = snapshot.skills.filter((skill) => {
      const summary = summaries.get(skill.id);
      if (filter === 'enabled' && !summary?.enabled) return false;
      if (filter === 'attention' && !summary?.attention) return false;
      if (sourceFilter === 'local' && skill.origin !== 'local') return false;
      if (sourceFilter.startsWith('source:') && skill.remote?.sourceId !== sourceFilter.slice('source:'.length)) {
        return false;
      }
      if (needle && !`${skill.name}\n${skill.description}`.toLowerCase().includes(needle)) return false;
      return true;
    });
    return sortSkills(list, attentionIds);
  }, [snapshot.skills, summaries, filter, sourceFilter, query, attentionIds]);

  const hasActiveFilters = query.trim() !== '' || filter !== 'all' || sourceFilter !== 'all';

  const clearFilters = (): void => {
    setQuery('');
    setFilter('all');
    setSourceFilter('all');
    searchRef.current?.focus();
  };

  const listRef = useRef<HTMLUListElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const virtualize = filtered.length > VIRTUALIZE_AFTER;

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
  }, [virtualize, filtered.length, scopeKey, snapshot.revision, runtime.isWide, runtime.selectedSkillId]);

  const rowVirtualizer = useVirtualizer<HTMLElement, HTMLLIElement>({
    count: filtered.length,
    getScrollElement: () => document.getElementById('main'),
    estimateSize: () => ROW_ESTIMATE,
    overscan: 6,
    scrollMargin,
    getItemKey: (index) => filtered[index]?.id ?? index,
    enabled: virtualize,
  });

  const handleBookmark = (skill: SkillView, agent: AgentView, state: BookmarkState): void => {
    if (state.kind === 'off') {
      void setActivation({ skillId: skill.id, agentId: agent.id, scopeKey, enabled: true });
      return;
    }
    if (state.kind === 'on') {
      void setActivation({ skillId: skill.id, agentId: agent.id, scopeKey, enabled: false });
      return;
    }
    if (state.kind === 'inherited') {
      setScope('global');
      toast('已切到全局作用域', {
        description: `「${skill.name}」已为 ${agent.name} 全局启用。全局启用覆盖所有工作区，可以在这里停用或查看。`,
      });
      return;
    }
    // anomaly / native / blocked: open the inspector and explain; never fake a toggle.
    openSkill(skill.id);
  };

  const renderRow = (skill: SkillView, virtualRow?: { index: number; start: number }) => {
    const summary = summaries.get(skill.id);
    if (!summary) return null;
    return (
      <SkillRow
        key={skill.id}
        skill={skill}
        agents={agents}
        snapshot={snapshot}
        scopeKey={scopeKey}
        scopeName={scopeLabel(snapshot, scopeKey)}
        summary={summary}
        selected={runtime.selectedSkillId === skill.id}
        pendingKeys={pendingActivations}
        onOpen={() => openSkill(skill.id)}
        onBookmark={(agent, state) => handleBookmark(skill, agent, state)}
        activationKeyFor={activationKey}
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

  const workspaceName = workspace?.name ?? scopeName;

  return (
    <div className="view inventory">
      <header className="page-head">
        <div className="page-head__text">
          <p className="overline">
            <span className="overline__rule" aria-hidden="true" />
            技能库存 · {isGlobal ? '全局作用域' : '工作区作用域'}
          </p>
          <h1 className="display-title">{isGlobal ? '技能库存' : workspaceName}</h1>
          <p className="page-lede">
            {isGlobal
              ? `当前为全局作用域，${agents.length} 个 Agent 可接收技能；这里的启用对所有工作区生效。`
              : `当前为工作区作用域，${agents.length} 个 Agent 可接收技能；这里的启用只对「${workspaceName}」生效。`}
          </p>
        </div>
        <div className="page-head__actions">
          <button type="button" className="btn btn--primary" onClick={openAddSource}>
            <Plus size={15} strokeWidth={2.2} aria-hidden="true" />
            添加远端来源
          </button>
        </div>
      </header>

      {total === 0 ? (
        <section className="empty-state empty-state--inventory" aria-labelledby="empty-shelf-title">
          <ShelfEmptyArt className="empty-state__art" />
          <h2 id="empty-shelf-title" className="empty-state__title">
            书架还空着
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
              <FolderOpen size={15} strokeWidth={1.8} aria-hidden="true" />
              打开本地目录
            </button>
          </div>
          <p className="empty-state__hint">
            默认会扫描 <code>{app.defaultLocalDirDisplay}</code>：把自写技能放进{' '}
            <code>&lt;name&gt;/SKILL.md</code> 就会被自动发现。内容只读托管，不会被改写。
            {snapshot.workspaces.length === 0 ? (
              <>
                {' '}
                还没有工作区？也可以
                <button type="button" className="link-btn" onClick={openAddWorkspace}>
                  添加工作区
                </button>
                ，为某个项目单独启用技能。
              </>
            ) : null}
          </p>
        </section>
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
              {sourceOptions.length > 1 ? (
                <label className="select-field">
                  <span className="sr-only">按来源筛选</span>
                  <select
                    className="select-field__control"
                    aria-label="按来源筛选"
                    value={sourceFilter}
                    onChange={(event) => setSourceFilter(event.target.value)}
                  >
                    {sourceOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" className="select-field__chevron" />
                </label>
              ) : null}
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

          {filtered.length === 0 ? (
            <div className="empty-state empty-state--filtered">
              <span className="empty-state__sigil" aria-hidden="true">
                <Search size={19} strokeWidth={1.6} />
              </span>
              <p className="empty-state__small-title">这一格暂时没有书</p>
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
              aria-label={`技能列表（${scopeName} 作用域）`}
            >
              {virtualize
                ? rowVirtualizer.getVirtualItems().map((virtualRow) => {
                    const skill = filtered[virtualRow.index];
                    return skill ? renderRow(skill, { index: virtualRow.index, start: virtualRow.start }) : null;
                  })
                : filtered.map((skill) => renderRow(skill))}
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
                  需留意的技能排在前面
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
          </div>
        </>
      )}
    </div>
  );
}
