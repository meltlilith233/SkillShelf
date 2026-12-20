import { FolderGit2, LibraryBig, RefreshCw, Settings, Trash2 } from 'lucide-react';
import { formatExact, formatRefreshInterval, formatRelative } from '../lib/format';
import { useRuntime, type View } from '../hooks/useRuntime';
import { cn } from '../lib/cn';
import { Spinner } from './ui';

interface NavItem {
  view: View;
  label: string;
  icon: typeof LibraryBig;
}

const NAV_ITEMS: NavItem[] = [
  { view: 'inventory', label: '技能库', icon: LibraryBig },
  { view: 'sources', label: '来源', icon: FolderGit2 },
  { view: 'trash', label: '回收站', icon: Trash2 },
  { view: 'settings', label: '设置', icon: Settings },
];

export function Sidebar() {
  const runtime = useRuntime();
  const { snapshot, view, goToView, refreshingAll, refreshAll } = runtime;

  const lastRefreshAt = snapshot.lastRefreshAt;
  const interval = snapshot.settings.refreshIntervalMinutes;
  const autoRefreshEnabled = interval > 0;

  return (
    <aside className="sidebar" aria-label="主导航">
      <div className="sidebar__scroll">
        <nav className="side-section" aria-label="技能库">
          <h2 className="side-heading">书架</h2>
          <ul className="nav-list">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = view === item.view;
              return (
                <li key={item.view}>
                  <button
                    type="button"
                    className={cn('nav-item', active && 'is-active')}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => goToView(item.view)}
                  >
                    <span className="nav-item__icon" aria-hidden="true">
                      <Icon size={16} strokeWidth={1.8} />
                    </span>
                    <span className="nav-item__label">{item.label}</span>
                    {item.view === 'inventory' ? (
                      <span className="nav-item__count" aria-label={`${snapshot.skills.length} 个技能`}>
                        {snapshot.skills.length}
                      </span>
                    ) : null}
                    {item.view === 'sources' && snapshot.sources.length > 0 ? (
                      <span className="nav-item__count" aria-label={`${snapshot.sources.length} 个远端来源`}>
                        {snapshot.sources.length}
                      </span>
                    ) : null}
                    {item.view === 'trash' && snapshot.trash.length > 0 ? (
                      <span className="nav-item__count" aria-label={`回收站 ${snapshot.trash.length} 项`}>
                        {snapshot.trash.length}
                      </span>
                    ) : null}
                    {active ? <span className="nav-item__marker" aria-hidden="true" /> : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
      </div>

      <div className="sidebar__foot">
        <div className="refresh-status" aria-live="polite">
          <span className="refresh-status__dot" data-busy={refreshingAll || undefined} aria-hidden="true" />
          <div className="refresh-status__text">
            <p className="refresh-status__title">
              {refreshingAll ? '正在刷新来源…' : autoRefreshEnabled ? '后台自动刷新' : '自动刷新已关闭'}
            </p>
            <p className="refresh-status__meta">
              {lastRefreshAt ? (
                <time dateTime={lastRefreshAt} title={formatExact(lastRefreshAt)}>
                  最近刷新 {formatRelative(lastRefreshAt)}
                </time>
              ) : (
                <span>尚未刷新</span>
              )}
              {autoRefreshEnabled ? (
                <>
                  <span aria-hidden="true"> · </span>
                  <span>{formatRefreshInterval(interval)}</span>
                </>
              ) : null}
            </p>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-label="立即刷新全部来源"
            title="立即刷新全部来源"
            disabled={refreshingAll}
            onClick={() => void refreshAll()}
          >
            {refreshingAll ? <Spinner size={13} /> : <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />}
          </button>
        </div>
      </div>
    </aside>
  );
}
