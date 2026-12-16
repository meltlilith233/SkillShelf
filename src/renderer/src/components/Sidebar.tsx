import { useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  Ellipsis,
  Folder,
  FolderGit2,
  FolderOpen,
  Globe,
  LibraryBig,
  Plus,
  RefreshCw,
  Settings,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import type { Workspace } from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { cn } from '../lib/cn';
import { formatExact, formatRefreshInterval, formatRelative } from '../lib/format';
import { ownedSkillsForScope } from '../lib/derive';
import { useRuntime, type View } from '../hooks/useRuntime';
import { ConfirmDialog } from './ConfirmDialog';
import { Spinner } from './ui';

interface NavItem {
  view: View;
  label: string;
  icon: typeof LibraryBig;
}

const NAV_ITEMS: NavItem[] = [
  { view: 'inventory', label: '库存', icon: LibraryBig },
  { view: 'sources', label: '来源', icon: FolderGit2 },
  { view: 'settings', label: '设置', icon: Settings },
];

export function Sidebar() {
  const runtime = useRuntime();
  const {
    snapshot,
    view,
    scopeKey,
    setScope,
    goToView,
    openAddWorkspace,
    refreshingAll,
    refreshAll,
    openPath,
  } = runtime;

  const [removeTarget, setRemoveTarget] = useState<Workspace | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const lastRefreshAt = snapshot.lastRefreshAt;
  const interval = snapshot.settings.refreshIntervalMinutes;
  const globalCount = ownedSkillsForScope(snapshot, 'global').length;
  const currentScopeCount = ownedSkillsForScope(snapshot, scopeKey).length;
  const autoRefreshEnabled = interval > 0;

  const beginRemove = (workspace: Workspace): void => {
    setRemoveError(null);
    setRemoveTarget(workspace);
  };

  const handleRemoveWorkspace = async (): Promise<void> => {
    if (!removeTarget) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      const result = await api.removeWorkspace({ workspaceId: removeTarget.id });
      runtime.adopt(result.snapshot);
      setRemoveTarget(null);
      setScope('global');
      const left = result.leftExistingLinks.length;
      toast.success(result.message || `已移除工作区「${removeTarget.name}」`, {
        description: left > 0 ? `${left} 个既有链接保持原样，未被触碰。` : '相关的工作区级投影与记录已清理。',
      });
    } catch (error) {
      setRemoveError(errorMessage(error));
    } finally {
      setRemoving(false);
    }
  };

  return (
    <aside className="sidebar" aria-label="作用域与控制台导航">
      <div className="sidebar__scroll">
        <nav className="side-section" aria-label="作用域">
          <h2 className="side-heading">作用域</h2>
          <ul className="scope-list">
            <li>
              <button
                type="button"
                className={cn('scope-item', scopeKey === 'global' && 'is-active')}
                aria-pressed={scopeKey === 'global'}
                onClick={() => setScope('global')}
              >
                <span className="scope-item__icon" aria-hidden="true">
                  <Globe size={15} strokeWidth={1.8} />
                </span>
                <span className="scope-item__name">全局</span>
                <span className="scope-item__count" aria-label={`${globalCount} 个全局技能`}>
                  {globalCount}
                </span>
                {scopeKey === 'global' ? <span className="scope-item__marker" aria-hidden="true" /> : null}
              </button>
            </li>
            {snapshot.workspaces.map((workspace) => {
              const active = scopeKey === workspace.id;
              const workspaceCount = ownedSkillsForScope(snapshot, workspace.id).length;
              return (
                <li key={workspace.id} className={cn('scope-row', active && 'is-active')}>
                  <button
                    type="button"
                    className={cn('scope-item', active && 'is-active')}
                    aria-pressed={active}
                    title={workspace.displayPath}
                    onClick={() => setScope(workspace.id)}
                  >
                    <span className="scope-item__icon" aria-hidden="true">
                      <Folder size={15} strokeWidth={1.8} />
                    </span>
                    <span className="scope-item__name">{workspace.name}</span>
                    <span className="scope-item__count" aria-label={`${workspaceCount} 个工作区技能`}>
                      {workspaceCount}
                    </span>
                    {active ? <span className="scope-item__marker" aria-hidden="true" /> : null}
                  </button>
                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                      <button
                        type="button"
                        className="scope-more"
                        aria-label={`「${workspace.name}」的更多操作`}
                        title="更多操作"
                      >
                        <Ellipsis size={15} strokeWidth={1.9} aria-hidden="true" />
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content className="menu" side="right" align="start" sideOffset={8} collisionPadding={10}>
                        <DropdownMenu.Item
                          className="menu__item"
                          onSelect={() => {
                            void openPath({ kind: 'workspace', workspaceId: workspace.id });
                          }}
                        >
                          <FolderOpen size={15} strokeWidth={1.8} aria-hidden="true" />
                          在文件夹中显示
                        </DropdownMenu.Item>
                        <DropdownMenu.Separator className="menu__sep" />
                        <DropdownMenu.Item
                          className="menu__item menu__item--danger"
                          onSelect={() => beginRemove(workspace)}
                        >
                          <Trash2 size={15} strokeWidth={1.8} aria-hidden="true" />
                          移除工作区…
                        </DropdownMenu.Item>
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                </li>
              );
            })}
          </ul>
          <button type="button" className="scope-add" onClick={openAddWorkspace}>
            <Plus size={14} strokeWidth={2} aria-hidden="true" />
            添加工作区
          </button>
        </nav>

        <nav className="side-section" aria-label="控制台">
          <h2 className="side-heading">控制台</h2>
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
                      <span className="nav-item__count" aria-label={`${currentScopeCount} 个技能`}>
                        {currentScopeCount}
                      </span>
                    ) : null}
                    {item.view === 'sources' && snapshot.sources.length > 0 ? (
                      <span className="nav-item__count" aria-label={`${snapshot.sources.length} 个远端来源`}>
                        {snapshot.sources.length}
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

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
        kicker="移除工作区"
        title={`移除工作区「${removeTarget?.name ?? ''}」？`}
        tone="danger"
        confirmLabel="移除工作区"
        cancelLabel="先保留"
        pending={removing}
        error={removeError}
        onConfirm={() => void handleRemoveWorkspace()}
        description={
          <>
            会移除本应用为这个工作区创建的<strong>工作区级投影与激活记录</strong>，并取消注册。
            <strong>项目里的技能目录与文件原样保留在原处</strong>，全局书库不受影响；其他工作区与全局作用域保持原样。
          </>
        }
      >
        {removeTarget ? <p className="confirm__context"><code>{removeTarget.displayPath}</code></p> : null}
      </ConfirmDialog>
    </aside>
  );
}
