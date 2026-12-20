import { useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Command } from 'cmdk';
import {
  BookOpen,
  Check,
  FolderGit2,
  FolderPlus,
  Globe,
  LibraryBig,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
  Sun,
  Trash2,
} from 'lucide-react';
import type { ThemeSetting } from '@shared/contracts';
import { cn } from '../lib/cn';
import {
  compareSkillNames,
  skillsForView,
  skillScopeText,
} from '../lib/derive';
import { THEME_LABELS } from '../lib/labels';
import { useRuntime, type View } from '../hooks/useRuntime';
import { Kbd } from './ui';

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const THEME_COMMANDS: { value: ThemeSetting; icon: typeof Sun; hint: string }[] = [
  { value: 'system', icon: Monitor, hint: '跟随操作系统的浅色 / 深色' },
  { value: 'light', icon: Sun, hint: '暖纸与墨色' },
  { value: 'dark', icon: Moon, hint: '夜间阅读的深色纸面' },
];

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const runtime = useRuntime();
  const { snapshot, scopeKey, themeSetting } = runtime;
  const [search, setSearch] = useState('');

  useEffect(() => {
    if (open) setSearch('');
  }, [open]);

  const skills = useMemo(() => [...skillsForView(snapshot, scopeKey)].sort(compareSkillNames), [snapshot, scopeKey]);

  const closeThen = (action: () => void): void => {
    onOpenChange(false);
    window.setTimeout(action, 0);
  };

  const go = (view: View): void => {
    closeThen(() => runtime.goToView(view));
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay command-overlay" />
        <Dialog.Content className="command-dialog" aria-describedby="command-desc">
          <Dialog.Title className="sr-only">命令面板</Dialog.Title>
          <Dialog.Description id="command-desc" className="sr-only">
            搜索并执行 SkillShelf 的命令，或按名称搜索技能并打开详情。使用上下方向键选择，回车执行，Esc 关闭。
          </Dialog.Description>
          <Command label="命令面板" loop className="command">
            <div className="command__input-row">
              <Search size={17} strokeWidth={1.8} aria-hidden="true" className="command__search-icon" />
              <Command.Input
                className="command__input"
                value={search}
                onValueChange={setSearch}
                placeholder="搜索技能，或输入命令…"
                aria-label="搜索命令或技能"
              />
              <Kbd>Esc</Kbd>
            </div>

            <Command.List className="command__list">
              <Command.Empty className="command__empty">
                <p>没有找到匹配的命令或技能。</p>
                <span>试试技能名称，或者“来源”“工作区”“深色”“设置”。</span>
              </Command.Empty>

              <Command.Group heading="前往">
                <Command.Item
                  className="command-item"
                  value="前往 技能库 库存 书架 inventory"
                  keywords={['技能库', '库存', '技能', 'inventory']}
                  onSelect={() => go('inventory')}
                >
                  <span className="command-item__icon" aria-hidden="true">
                    <LibraryBig size={16} strokeWidth={1.8} />
                  </span>
                  <span className="command-item__label">技能库</span>
                  <span className="command-item__meta">浏览全部技能</span>
                </Command.Item>
                <Command.Item
                  className="command-item"
                  value="前往 来源 远端 sources"
                  keywords={['来源', '远端', 'github', 'sources']}
                  onSelect={() => go('sources')}
                >
                  <span className="command-item__icon" aria-hidden="true">
                    <FolderGit2 size={16} strokeWidth={1.8} />
                  </span>
                  <span className="command-item__label">远端来源</span>
                  <span className="command-item__meta">{snapshot.sources.length} 个来源</span>
                </Command.Item>
                <Command.Item
                  className="command-item"
                  value="前往 回收站 已移除 本地技能 trash recycle bin"
                  keywords={['回收站', '移除', '删除', '恢复', 'trash', 'recycle']}
                  onSelect={() => go('trash')}
                >
                  <span className="command-item__icon" aria-hidden="true">
                    <Trash2 size={16} strokeWidth={1.8} />
                  </span>
                  <span className="command-item__label">回收站</span>
                  <span className="command-item__meta">
                    {snapshot.trash.length > 0 ? `${snapshot.trash.length} 项已移除的本地技能` : '暂存已移除的本地技能'}
                  </span>
                </Command.Item>
                <Command.Item
                  className="command-item"
                  value="前往 打开 设置 preferences settings"
                  keywords={['设置', '偏好', '外观', '工作区', 'agents', 'settings']}
                  onSelect={() => go('settings')}
                >
                  <span className="command-item__icon" aria-hidden="true">
                    <SettingsIcon size={16} strokeWidth={1.8} />
                  </span>
                  <span className="command-item__label">设置</span>
                  <span className="command-item__meta">外观、后台、工作区与 Agent 注册表</span>
                </Command.Item>
              </Command.Group>

              <Command.Group heading="切换范围视图">
                <Command.Item
                  className="command-item"
                  value="作用域 范围视图 切换 全局 scope global"
                  keywords={['作用域', '范围', '全局', 'scope', 'global']}
                  onSelect={() => closeThen(() => runtime.setScope('global'))}
                >
                  <span className="command-item__icon" aria-hidden="true">
                    <Globe size={16} strokeWidth={1.8} />
                  </span>
                  <span className="command-item__label">切换到全局视图</span>
                  <span className="command-item__meta">浏览全局作用域</span>
                  {scopeKey === 'global' ? (
                    <span className="command-item__current">
                      <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                      当前
                    </span>
                  ) : null}
                </Command.Item>
                {snapshot.workspaces.map((workspace) => (
                  <Command.Item
                    key={workspace.id}
                    className="command-item"
                    value={`作用域 范围视图 切换 工作区 ${workspace.name} scope workspace ${workspace.id}`}
                    keywords={['作用域', '范围', '工作区', 'workspace', workspace.name, workspace.id]}
                    onSelect={() => closeThen(() => runtime.setScope(workspace.id))}
                  >
                    <span className="command-item__icon" aria-hidden="true">
                      <LibraryBig size={16} strokeWidth={1.8} />
                    </span>
                    <span className="command-item__label">{workspace.name}</span>
                    <span className="command-item__meta">{workspace.displayPath}</span>
                    {scopeKey === workspace.id ? (
                      <span className="command-item__current">
                        <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                        当前
                      </span>
                    ) : null}
                  </Command.Item>
                ))}
              </Command.Group>

              <Command.Group heading="操作">
                <Command.Item
                  className="command-item"
                  value="添加远端来源 安装 add source"
                  keywords={['添加', '远端来源', '安装', 'github', 'source']}
                  onSelect={() => closeThen(() => runtime.openAddSource())}
                >
                  <span className="command-item__icon" aria-hidden="true">
                    <Plus size={16} strokeWidth={2} />
                  </span>
                  <span className="command-item__label">添加远端来源</span>
                  <span className="command-item__meta">扫描 GitHub 仓库并收录技能</span>
                </Command.Item>
                <Command.Item
                  className="command-item"
                  value="添加工作区 项目 add workspace"
                  keywords={['添加', '工作区', '项目', 'workspace']}
                  onSelect={() => closeThen(() => runtime.openAddWorkspace())}
                >
                  <span className="command-item__icon" aria-hidden="true">
                    <FolderPlus size={16} strokeWidth={1.8} />
                  </span>
                  <span className="command-item__label">添加工作区</span>
                  <span className="command-item__meta">注册一个项目目录</span>
                </Command.Item>
                <Command.Item
                  className="command-item"
                  value="立即刷新全部 来源 refresh all"
                  keywords={['立即刷新', '刷新', '全部', '来源', 'refresh']}
                  onSelect={() => closeThen(() => void runtime.refreshAll())}
                >
                  <span className="command-item__icon" aria-hidden="true">
                    <RefreshCw size={16} strokeWidth={1.8} />
                  </span>
                  <span className="command-item__label">立即刷新全部来源</span>
                  <span className="command-item__meta">只更新本体，不覆盖本地改动</span>
                </Command.Item>
              </Command.Group>

              <Command.Group heading="外观">
                {THEME_COMMANDS.map((theme) => {
                  const Icon = theme.icon;
                  return (
                    <Command.Item
                      key={theme.value}
                      className="command-item"
                      value={`切换 外观 主题 ${THEME_LABELS[theme.value]} theme ${theme.value}`}
                      keywords={['切换', '外观', '主题', '浅色', '深色', '跟随系统', theme.value, THEME_LABELS[theme.value]]}
                      onSelect={() => closeThen(() => void runtime.setTheme(theme.value))}
                    >
                      <span className="command-item__icon" aria-hidden="true">
                        <Icon size={16} strokeWidth={1.8} />
                      </span>
                      <span className="command-item__label">{theme.value === 'system' ? '跟随系统' : `切换为${THEME_LABELS[theme.value]}`}</span>
                      <span className="command-item__meta">{theme.hint}</span>
                      {themeSetting === theme.value ? (
                        <span className="command-item__current">
                          <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                          当前
                        </span>
                      ) : null}
                    </Command.Item>
                  );
                })}
              </Command.Group>

              <Command.Group heading="技能 · 打开详情">
                {skills.map((skill) => (
                  <Command.Item
                    key={skill.id}
                    className="command-item command-item--skill"
                    value={`技能 ${skill.name}`}
                    keywords={['技能', '详情', '打开', skill.name, skill.description, skill.origin]}
                    onSelect={() => closeThen(() => runtime.openSkill(skill.id))}
                  >
                    <span className="command-item__icon" aria-hidden="true">
                      <BookOpen size={16} strokeWidth={1.8} />
                    </span>
                    <span className="command-item__label">{skill.name}</span>
                    <span className="command-item__meta command-item__meta--desc">{skill.description?.trim() || '未填写描述'}</span>
                    <span
                      className={cn(
                        'origin-tag',
                        skill.placement === 'in-place' ? 'origin-tag--workspace' : `origin-tag--${skill.origin}`,
                      )}
                    >
                      {skill.placement === 'in-place' ? '原位' : skill.origin === 'remote' ? '远端' : '受管'}
                    </span>
                    <span className="command-item__meta">{skillScopeText(snapshot, skill)}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            </Command.List>

            <div className="command__footer" aria-hidden="true">
              <span className="command__hint">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd> 选择
              </span>
              <span className="command__hint">
                <Kbd>↵</Kbd> 打开
              </span>
              <span className="command__hint">
                <Kbd>Esc</Kbd> 关闭
              </span>
              <span className="command__footer-note">按名称选中技能，会在右侧打开详情</span>
            </div>
          </Command>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
