import { useId, useState, type FormEvent, type ReactNode } from 'react';
import * as Switch from '@radix-ui/react-switch';
import {
  BookCopy,
  Check,
  ChevronDown,
  CircleAlert,
  FolderOpen,
  HardDrive,
  Monitor,
  Moon,
  Plus,
  ShieldCheck,
  Sun,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import type {
  AgentView,
  LocalDirView,
  RootInfo,
  ThemeSetting,
  UpdateSettingsRequest,
  Workspace,
} from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { cn } from '../lib/cn';
import { formatRefreshInterval } from '../lib/format';
import {
  DIAGNOSTIC_LABELS,
  MATERIALIZATION_LABELS,
  THEME_LABELS,
  VERIFICATION_HINTS,
  VERIFICATION_LABELS,
} from '../lib/labels';
import { useRuntime } from '../hooks/useRuntime';
import { AddCustomAgentDialog } from './AddCustomAgentDialog';
import { BrandLockup } from './BrandMark';
import { ConfirmDialog } from './ConfirmDialog';
import { AgentGlyph, Spinner } from './ui';

interface SectionProps {
  id: string;
  title: string;
  intro?: ReactNode;
  children: ReactNode;
}

function Section({ id, title, intro, children }: SectionProps) {
  return (
    <section className="settings-section" aria-labelledby={id}>
      <div className="settings-section__intro">
        <h2 id={id} className="settings-title">
          {title}
        </h2>
        {intro ? <div className="settings-intro">{intro}</div> : null}
      </div>
      <div className="settings-section__body">{children}</div>
    </section>
  );
}

function RootTemplates({ roots }: { roots: RootInfo[] }) {
  if (roots.length === 0) return <span className="muted-text">未声明</span>;
  return (
    <ul className="root-list">
      {roots.map((root, index) => (
        <li key={`${root.template}-${index}`}>
          <code>{root.template}</code>
          <span className="root-list__label">{root.label}</span>
        </li>
      ))}
    </ul>
  );
}

interface AgentRowProps {
  agent: AgentView;
  expanded: boolean;
  onToggle: () => void;
  onRemove?: () => void;
}

function AgentRow({ agent, expanded, onToggle, onRemove }: AgentRowProps) {
  const panelId = useId();
  const isCustom = !agent.builtin;
  const description = agent.description?.trim();
  const rootCount = isCustom
    ? Number(Boolean(agent.custom?.globalDir)) + Number(Boolean(agent.custom?.projectSubdir))
    : agent.globalRoots.length + agent.projectRoots.length;
  const verificationHint = VERIFICATION_HINTS[agent.verification];

  return (
    <li
      className={cn(
        'agent-row',
        !isCustom && !agent.detected && 'agent-row--undetected',
        expanded && 'is-open',
      )}
    >
      <div className="agent-row__bar">
        <button
          type="button"
          className="agent-row__toggle"
          aria-expanded={expanded}
          aria-controls={expanded ? panelId : undefined}
          onClick={onToggle}
        >
          <AgentGlyph agent={agent} size={28} />
          <span className="agent-row__name" title={agent.name}>
            {agent.name}
          </span>
          {!isCustom ? (
            <span
              className={cn('agent-state', agent.detected ? 'agent-state--on' : 'agent-state--off')}
            >
              <span className="agent-state__dot" aria-hidden="true" />
              {agent.detected ? '已探测' : '未探测'}
            </span>
          ) : null}
          <span className="agent-row__spacer" />
          <span className="agent-row__meta">
            {rootCount > 0 ? `${rootCount} 个目录` : '未声明目录'}
          </span>
          <span className="verify-tag" title={verificationHint}>
            {VERIFICATION_LABELS[agent.verification]}
          </span>
          <ChevronDown className="agent-row__chevron" size={15} strokeWidth={1.9} aria-hidden="true" />
        </button>
        {onRemove ? (
          <button
            type="button"
            className="btn btn--quiet btn--sm btn--danger-text agent-row__remove"
            aria-label={`移除自定义 Agent ${agent.name}`}
            onClick={onRemove}
          >
            <Trash2 size={14} strokeWidth={1.8} aria-hidden="true" />
            移除…
          </button>
        ) : null}
      </div>
      {expanded ? (
        <div className="agent-row__details" id={panelId}>
          {description ? <p className="agent-row__desc">{description}</p> : null}
          <p className="agent-row__verify">
            {VERIFICATION_LABELS[agent.verification]}：{verificationHint}。
          </p>
          <dl className="agent-facts">
            {isCustom ? (
              <>
                <div className="agent-facts__wide">
                  <dt>全局目录</dt>
                  <dd>
                    {agent.custom?.globalDir ? (
                      <code>{agent.custom.globalDir}</code>
                    ) : (
                      <span className="muted-text">未声明</span>
                    )}
                  </dd>
                </div>
                <div className="agent-facts__wide">
                  <dt>项目目录</dt>
                  <dd>
                    {agent.custom?.projectSubdir ? (
                      <code>&lt;工作区&gt;/{agent.custom.projectSubdir}</code>
                    ) : (
                      <span className="muted-text">未声明</span>
                    )}
                  </dd>
                </div>
              </>
            ) : (
              <>
                <div className="agent-facts__wide">
                  <dt>全局根目录</dt>
                  <dd>
                    <RootTemplates roots={agent.globalRoots} />
                  </dd>
                </div>
                <div className="agent-facts__wide">
                  <dt>项目根目录</dt>
                  <dd>
                    <RootTemplates roots={agent.projectRoots} />
                  </dd>
                </div>
              </>
            )}
            <div className="agent-facts__wide">
              <dt>生效时机</dt>
              <dd>{agent.effectiveWhen?.trim() || '由 Agent 决定'}</dd>
            </div>
          </dl>
          {!isCustom && !agent.detected ? (
            <p className="agent-row__note">
              没有在本机探测到这个 Agent 的目录，暂不可启用。初始化对应 Agent 后重新扫描，它就会出现。
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

const THEME_OPTIONS: { value: ThemeSetting; icon: typeof Sun }[] = [
  { value: 'system', icon: Monitor },
  { value: 'light', icon: Sun },
  { value: 'dark', icon: Moon },
];

const INTERVAL_PRESETS = [15, 30, 60, 120];

function intervalOptionLabel(minutes: number): string {
  if (minutes === 0) return '关闭（仅手动刷新）';
  if (minutes === 15) return '每 15 分钟';
  if (minutes === 30) return '每 30 分钟';
  if (minutes === 60) return '每 1 小时';
  if (minutes === 120) return '每 2 小时';
  return formatRefreshInterval(minutes);
}

export function Settings() {
  const runtime = useRuntime();
  const { snapshot, app, adopt, openPath, themeSetting, setTheme, themePending, scopeKey, setScope } = runtime;

  const [savingKey, setSavingKey] = useState<string | null>(null);

  const [newDir, setNewDir] = useState('');
  const [dirError, setDirError] = useState<string | null>(null);
  const [dirBusy, setDirBusy] = useState<'browse' | 'add' | null>(null);
  const [removeDirTarget, setRemoveDirTarget] = useState<LocalDirView | null>(null);
  const [removingDir, setRemovingDir] = useState(false);
  const [removeDirError, setRemoveDirError] = useState<string | null>(null);

  const [addAgentOpen, setAddAgentOpen] = useState(false);
  const [removeAgentTarget, setRemoveAgentTarget] = useState<AgentView | null>(null);
  const [removingAgent, setRemovingAgent] = useState(false);
  const [removeAgentError, setRemoveAgentError] = useState<string | null>(null);

  const [removeWorkspaceTarget, setRemoveWorkspaceTarget] = useState<Workspace | null>(null);
  const [removingWorkspace, setRemovingWorkspace] = useState(false);
  const [removeWorkspaceError, setRemoveWorkspaceError] = useState<string | null>(null);

  const [expandedAgents, setExpandedAgents] = useState<ReadonlySet<string>>(() => new Set());

  const toggleAgent = (id: string): void => {
    setExpandedAgents((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const builtinAgents = snapshot.agents.filter((agent) => agent.builtin);
  const customAgents = snapshot.agents.filter((agent) => !agent.builtin);
  const detectedBuiltinCount = builtinAgents.filter((agent) => agent.detected).length;
  const materialization = snapshot.agents[0]?.materialization;
  const defaultDirView: LocalDirView =
    snapshot.localDirs.find((dir) => dir.isDefault) ?? {
      path: app.defaultLocalDir,
      displayPath: app.defaultLocalDirDisplay,
      isDefault: true,
      exists: false,
    };
  const customDirs = snapshot.localDirs.filter((dir) => !dir.isDefault);

  const intervalOptions = Array.from(
    new Set([0, ...INTERVAL_PRESETS, snapshot.settings.refreshIntervalMinutes]),
  )
    .filter((value) => Number.isFinite(value) && (value === 0 || value >= 5))
    .sort((a, b) => a - b);
  const diagnostics = snapshot.diagnostics.slice(0, 6);

  const saveSetting = async (key: string, patch: UpdateSettingsRequest, message?: string): Promise<void> => {
    setSavingKey(key);
    try {
      const result = await api.updateSettings(patch);
      adopt(result.snapshot);
      if (message) toast.success(message);
    } catch (error) {
      toast.error('设置没有保存', { description: errorMessage(error) });
    } finally {
      setSavingKey(null);
    }
  };

  const changeInterval = (value: number): void => {
    if (!Number.isFinite(value) || value === snapshot.settings.refreshIntervalMinutes) return;
    const message = value === 0 ? '自动刷新已关闭' : `自动刷新间隔已改为${formatRefreshInterval(value)}`;
    void saveSetting('interval', { refreshIntervalMinutes: value }, message);
  };

  const browseDir = async (): Promise<void> => {
    setDirBusy('browse');
    setDirError(null);
    try {
      const picked = await api.pickDirectory({ title: '选择本地技能目录' });
      if (picked) {
        setNewDir(picked);
        setDirError(null);
      }
    } catch (error) {
      setDirError(errorMessage(error));
    } finally {
      setDirBusy(null);
    }
  };

  const addDir = async (event?: FormEvent<HTMLFormElement>): Promise<void> => {
    event?.preventDefault();
    if (dirBusy) return;
    const trimmed = newDir.trim();
    if (!trimmed) {
      setDirError('请填写或选择一个本地技能目录。');
      return;
    }
    setDirBusy('add');
    setDirError(null);
    try {
      const result = await api.addLocalDir({ path: trimmed });
      adopt(result.snapshot);
      setNewDir('');
      toast.success(result.message || '已添加本地目录');
    } catch (error) {
      setDirError(errorMessage(error));
    } finally {
      setDirBusy(null);
    }
  };

  const removeDir = async (): Promise<void> => {
    if (!removeDirTarget) return;
    setRemovingDir(true);
    setRemoveDirError(null);
    try {
      const result = await api.removeLocalDir({ path: removeDirTarget.path });
      adopt(result.snapshot);
      toast.success(result.message || '已移除本地目录');
      setRemoveDirTarget(null);
    } catch (error) {
      setRemoveDirError(errorMessage(error));
    } finally {
      setRemovingDir(false);
    }
  };

  const removeWorkspace = async (): Promise<void> => {
    if (!removeWorkspaceTarget) return;
    setRemovingWorkspace(true);
    setRemoveWorkspaceError(null);
    try {
      const result = await api.removeWorkspace({ workspaceId: removeWorkspaceTarget.id });
      adopt(result.snapshot);
      if (scopeKey === removeWorkspaceTarget.id) setScope('global');
      toast.success(result.message || `已移除工作区「${removeWorkspaceTarget.name}」`, {
        description: result.leftExistingLinks.length > 0 ? `${result.leftExistingLinks.length} 个既有链接保持原样。` : '相关启用链接已清理。',
      });
      setRemoveWorkspaceTarget(null);
    } catch (error) {
      setRemoveWorkspaceError(errorMessage(error));
    } finally {
      setRemovingWorkspace(false);
    }
  };

  const removeCustomAgent = async (): Promise<void> => {
    if (!removeAgentTarget) return;
    setRemovingAgent(true);
    setRemoveAgentError(null);
    try {
      const result = await api.removeCustomAgent({ agentId: removeAgentTarget.id });
      adopt(result.snapshot);
      setExpandedAgents((current) => {
        if (!current.has(removeAgentTarget.id)) return current;
        const next = new Set(current);
        next.delete(removeAgentTarget.id);
        return next;
      });
      const left = result.leftExistingLinks.length;
      toast.success(result.message || `已移除自定义 Agent「${removeAgentTarget.name}」`, {
        description: left > 0 ? `${left} 个既有链接保持原样，未被触碰。` : '相关投影与激活记录已清理。',
      });
      setRemoveAgentTarget(null);
    } catch (error) {
      setRemoveAgentError(errorMessage(error));
    } finally {
      setRemovingAgent(false);
    }
  };

  return (
    <div className="view settings">
      <header className="page-head">
        <div className="page-head__text">
          <p className="overline">
            <span className="overline__rule" aria-hidden="true" />
            偏好与注册表
          </p>
          <h1 className="display-title">设置</h1>
          <p className="page-lede">让 SkillShelf 按照你的习惯，安静地工作。</p>
        </div>
      </header>

      <div className="settings-sheet">
        <Section
          id="settings-appearance"
          title="外观"
          intro={<p>暖纸与墨色，浅色和深色是同一间书库的两盏灯。</p>}
        >
          <div className="segmented" role="radiogroup" aria-label="外观主题">
            {THEME_OPTIONS.map((option) => {
              const Icon = option.icon;
              const active = themeSetting === option.value;
              return (
                <label
                  key={option.value}
                  className={cn('segmented__item', active && 'is-active')}
                >
                  <input
                    type="radio"
                    name="settings-theme"
                    value={option.value}
                    className="sr-only"
                    checked={active}
                    disabled={themePending}
                    onChange={() => {
                      if (!active) void setTheme(option.value);
                    }}
                  />
                  <Icon size={15} strokeWidth={1.8} aria-hidden="true" />
                  <span>{THEME_LABELS[option.value]}</span>
                </label>
              );
            })}
          </div>
          <p className="setting-hint">
            切换后立即生效并保存。选择「跟随系统」时，会跟随操作系统的浅色 / 深色变化；动效始终尊重系统的「减少动态效果」设置。
            {themePending ? ' 正在应用…' : ''}
          </p>
        </Section>

        <Section
          id="settings-background"
          title="后台运行"
          intro={<p>远端刷新默认由你手动触发；需要定时检查时，再打开自动刷新。</p>}
        >
          <div className="setting-list">
            <div className="setting-row">
              <div className="setting-row__text">
                <label htmlFor="setting-tray" className="setting-label">
                  关闭窗口后驻留系统托盘
                </label>
                <p id="setting-tray-desc" className="setting-desc">
                  关闭窗口只是隐藏到托盘，后台扫描与已开启的自动刷新继续运行。完全退出后停止。
                </p>
              </div>
              <Switch.Root
                id="setting-tray"
                className="switch"
                checked={snapshot.settings.closeToTray}
                onCheckedChange={(checked) => {
                  void saveSetting(
                    'tray',
                    { closeToTray: checked },
                    checked ? '关闭窗口后会驻留系统托盘' : '关闭窗口后不再驻留托盘',
                  );
                }}
                disabled={savingKey === 'tray'}
                aria-describedby="setting-tray-desc"
              >
                <Switch.Thumb className="switch__thumb" />
              </Switch.Root>
            </div>

            <div className="setting-row">
              <div className="setting-row__text">
                <label htmlFor="setting-interval" className="setting-label">
                  自动刷新间隔
                </label>
                <p id="setting-interval-desc" className="setting-desc">
                  默认关闭。选择间隔后，会按此间隔检查远端来源并更新本体；有本地改动时不会静默覆盖，会留下待处理项。
                </p>
              </div>
              <label className="select-field select-field--setting">
                <span className="sr-only">自动刷新间隔</span>
                <select
                  id="setting-interval"
                  className="select-field__control"
                  value={snapshot.settings.refreshIntervalMinutes}
                  onChange={(event) => changeInterval(Number(event.target.value))}
                  disabled={savingKey === 'interval'}
                  aria-describedby="setting-interval-desc"
                >
                  {intervalOptions.map((minutes) => (
                    <option key={minutes} value={minutes}>
                      {intervalOptionLabel(minutes)}
                    </option>
                  ))}
                </select>
                <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" className="select-field__chevron" />
              </label>
            </div>
          </div>

          <div className="path-list">
            <div className="path-row">
              <div className="path-row__text">
                <span className="path-row__label">数据目录</span>
                <code title={app.dataDir}>{app.dataDirDisplay}</code>
              </div>
              <button
                type="button"
                className="btn btn--quiet btn--sm"
                onClick={() => void openPath({ kind: 'data' })}
              >
                <FolderOpen size={14} strokeWidth={1.8} aria-hidden="true" />
                打开数据目录
              </button>
            </div>
            <div className="path-row">
              <div className="path-row__text">
                <span className="path-row__label">默认本地发现目录</span>
                <code title={app.defaultLocalDir}>{app.defaultLocalDirDisplay}</code>
              </div>
              <button
                type="button"
                className="btn btn--quiet btn--sm"
                onClick={() => void openPath({ kind: 'default-local' })}
              >
                <FolderOpen size={14} strokeWidth={1.8} aria-hidden="true" />
                打开文件夹
              </button>
            </div>
          </div>
        </Section>

        <Section
          id="settings-local"
          title="本地发现"
          intro={
            <p>
              本地技能自动发现，内容只读托管、不被改写，也不参与自动刷新。把自写技能放进默认目录或 Agent
              的技能目录，它就会出现在库存里。
            </p>
          }
        >
          <ul className="dir-list">
            <li className="dir-row">
              <div className="dir-row__main">
                <div className="dir-row__title">
                  <code title={defaultDirView.path}>{defaultDirView.displayPath}</code>
                  <span className="stamp stamp--quiet">默认</span>
                  <span className={cn('stamp', defaultDirView.exists ? 'stamp--ok' : 'stamp--muted')}>
                    {defaultDirView.exists ? '目录存在' : '尚未创建'}
                  </span>
                </div>
                <p className="dir-row__hint">默认发现目录，不可移除。放入 &lt;name&gt;/SKILL.md 即会被自动发现。</p>
              </div>
              <div className="dir-row__actions">
                <button
                  type="button"
                  className="btn btn--quiet btn--sm"
                  onClick={() => void openPath({ kind: 'default-local' })}
                >
                  <FolderOpen size={14} strokeWidth={1.8} aria-hidden="true" />
                  打开文件夹
                </button>
              </div>
            </li>
            {customDirs.map((dir) => (
              <li className="dir-row" key={dir.path}>
                <div className="dir-row__main">
                  <div className="dir-row__title">
                    <code title={dir.path}>{dir.displayPath}</code>
                    <span className={cn('stamp', dir.exists ? 'stamp--ok' : 'stamp--warn')}>
                      {dir.exists ? '目录存在' : '目录不存在'}
                    </span>
                  </div>
                  <p className="dir-row__hint">自定义发现目录；移除只是不再扫描，不会删除文件。</p>
                </div>
                <div className="dir-row__actions">
                  <button
                    type="button"
                    className="btn btn--quiet btn--sm"
                    onClick={() => void openPath({ kind: 'local-dir', path: dir.path })}
                  >
                    <FolderOpen size={14} strokeWidth={1.8} aria-hidden="true" />
                    打开
                  </button>
                  <button
                    type="button"
                    className="btn btn--quiet btn--sm btn--danger-text"
                    aria-label={`移除本地目录 ${dir.displayPath}`}
                    onClick={() => {
                      setRemoveDirError(null);
                      setRemoveDirTarget(dir);
                    }}
                  >
                    <Trash2 size={14} strokeWidth={1.8} aria-hidden="true" />
                    移除…
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {customDirs.length === 0 ? (
            <p className="settings-empty">还没有自定义目录。默认目录之外的本地技能，可以在这里添加发现位置。</p>
          ) : null}

          <form className="dir-add" onSubmit={(event) => void addDir(event)} noValidate>
            <label htmlFor="new-local-dir" className="field__label">
              添加自定义目录
            </label>
            <div className="input-row">
              <input
                id="new-local-dir"
                type="text"
                className="input"
                placeholder="例如 D:\\my-skills 或 ~/notes/skills"
                value={newDir}
                onChange={(event) => {
                  setNewDir(event.target.value);
                  if (dirError) setDirError(null);
                }}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={dirError ? true : undefined}
                aria-describedby={dirError ? 'new-local-dir-error' : 'new-local-dir-hint'}
              />
              <button
                type="button"
                className="btn btn--soft"
                onClick={() => void browseDir()}
                disabled={dirBusy !== null}
              >
                {dirBusy === 'browse' ? (
                  <Spinner size={14} />
                ) : (
                  <FolderOpen size={15} strokeWidth={1.8} aria-hidden="true" />
                )}
                浏览…
              </button>
              <button type="submit" className="btn btn--primary" disabled={dirBusy !== null}>
                {dirBusy === 'add' ? <Spinner size={14} /> : <Plus size={15} strokeWidth={2} aria-hidden="true" />}
                添加目录
              </button>
            </div>
            {dirError ? (
              <p id="new-local-dir-error" className="field__error" role="alert">
                <CircleAlert size={13} aria-hidden="true" />
                {dirError}
              </p>
            ) : (
              <p id="new-local-dir-hint" className="field__hint">
                目录需要已经存在；不能与默认目录或 Agent 根目录重叠。
              </p>
            )}
          </form>

          <div className="local-explainer">
            <p>
              可以把自写技能放在{' '}
              <code>
                {app.defaultLocalDirDisplay}/&lt;name&gt;/SKILL.md
              </code>
              ，或放进 Agent 的技能目录。扫描只登记、不改写文件：原位发现的技能不会自动搬移，只有你点「停用」或要把它用到原位置以外的范围时才会纳入管理。
            </p>
          </div>
        </Section>

        <Section
          id="settings-workspaces"
          title="工作区"
          intro={<p>工作区是项目目录。技能库会读取其中的 Agent 技能目录，扫描只读登记，不改动项目文件。</p>}
        >
          {snapshot.workspaces.length === 0 ? (
            <p className="settings-empty">还没有工作区。添加一个项目目录后，技能库会显示它自己的技能，并可以按需把它们启用到全局或其他工作区。</p>
          ) : (
            <ul className="registry-list">
              {snapshot.workspaces.map((workspace) => (
                <li key={workspace.id} className="registry-item">
                  <div className="registry-item__main">
                    <strong>{workspace.name}</strong>
                    <code title={workspace.path}>{workspace.displayPath}</code>
                  </div>
                  <div className="registry-item__actions">
                    <button
                      type="button"
                      className="btn btn--quiet btn--sm"
                      onClick={() => void openPath({ kind: 'workspace', workspaceId: workspace.id })}
                    >
                      <FolderOpen size={14} strokeWidth={1.8} aria-hidden="true" />
                      打开
                    </button>
                    <button
                      type="button"
                      className="btn btn--quiet btn--sm btn--danger-text"
                      onClick={() => {
                        setRemoveWorkspaceError(null);
                        setRemoveWorkspaceTarget(workspace);
                      }}
                    >
                      <Trash2 size={14} strokeWidth={1.8} aria-hidden="true" />
                      移除…
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div className="settings-actions">
            <button type="button" className="btn btn--soft btn--sm" onClick={() => runtime.openAddWorkspace()}>
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              添加工作区
            </button>
          </div>
        </Section>

        <Section
          id="settings-diagnostics"
          title="扫描诊断"
          intro={<p>本地扫描时遇到的情况，仅作提示，不会修改任何文件。</p>}
        >
          {diagnostics.length === 0 ? (
            <p className="settings-empty settings-empty--calm">
              <Check size={14} strokeWidth={2.2} aria-hidden="true" />
              扫描没有发现需要留意的问题。
            </p>
          ) : (
            <>
              <ul className="diag-list">
                {diagnostics.map((diag) => (
                  <li key={`${diag.code}:${diag.path}`}>
                    <span className="diag-code">{DIAGNOSTIC_LABELS[diag.code] ?? diag.code}</span>
                    <div className="diag-body">
                      <p>{diag.message}</p>
                      <code title={diag.path}>{diag.displayPath}</code>
                    </div>
                  </li>
                ))}
              </ul>
              {snapshot.diagnostics.length > diagnostics.length ? (
                <p className="setting-hint">
                  还有 {snapshot.diagnostics.length - diagnostics.length} 条诊断未显示；本次仅列出前 {diagnostics.length} 条。
                </p>
              ) : null}
            </>
          )}
        </Section>

        <Section
          id="settings-agents"
          title="Agent 注册表"
          intro={
            <p>
              内置 Agent 依据本机目录自动探测，未探测到的不参与启用。验证级别说明 SkillShelf
              对其解析约定的确信程度。
            </p>
          }
        >
          <div className="registry-head">
            <h3 className="registry-subtitle">内置 Agent</h3>
            <span className="registry-count">
              已探测 {detectedBuiltinCount} / {builtinAgents.length}
            </span>
          </div>
          {builtinAgents.length === 0 ? (
            <p className="settings-empty">没有内置 Agent 信息。</p>
          ) : (
            <ul className="agent-list">
              {builtinAgents.map((agent) => (
                <AgentRow
                  key={agent.id}
                  agent={agent}
                  expanded={expandedAgents.has(agent.id)}
                  onToggle={() => toggleAgent(agent.id)}
                />
              ))}
            </ul>
          )}

          <div className="registry-head registry-head--custom">
            <div className="registry-head__left">
              <h3 className="registry-subtitle">自定义 Agent</h3>
              <span className="registry-count">{customAgents.length}</span>
            </div>
            <button type="button" className="btn btn--soft btn--sm" onClick={() => setAddAgentOpen(true)}>
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              添加自定义 Agent
            </button>
          </div>
          {customAgents.length === 0 ? (
            <p className="settings-empty">
              还没有自定义 Agent。若你在用一个尚未内置的 Agent，可以在这里声明它的全局目录与工作区相对目录。
            </p>
          ) : (
            <ul className="agent-list">
              {customAgents.map((agent) => (
                <AgentRow
                  key={agent.id}
                  agent={agent}
                  expanded={expandedAgents.has(agent.id)}
                  onToggle={() => toggleAgent(agent.id)}
                  onRemove={() => {
                    setRemoveAgentError(null);
                    setRemoveAgentTarget(agent);
                  }}
                />
              ))}
            </ul>
          )}
          {materialization ? (
            <p className="agent-footnote">
              启用时，SkillShelf 用{MATERIALIZATION_LABELS[materialization]}把 Agent 目录里的技能指向技能库中对应的一份副本。
            </p>
          ) : null}
        </Section>

        <Section
          id="settings-about"
          title="关于"
          intro={<p>一个安静、本地优先的多 Agent 技能控制面。</p>}
        >
          <div className="about-card">
            <div className="about-card__brand">
              <BrandLockup size="lg" />
              <span className="about-version">版本 {app.version}</span>
            </div>
            <p className="about-tagline">一个书架，安放你交给多个 Agent 的技能。</p>
            <ul className="about-principles">
              <li>
                <HardDrive size={16} strokeWidth={1.7} aria-hidden="true" />
                <span>
                  <strong>本地优先</strong> 库存、来源、激活记录与缓存都保存在本机，除访问 GitHub 外不发起网络请求。
                </span>
              </li>
              <li>
                <BookCopy size={16} strokeWidth={1.7} aria-hidden="true" />
                <span>
                  <strong>多份副本</strong> 同名技能目录放在多个 Agent 位置时各自保留内容，不合并、不覆盖；Agent 看到的是指向对应副本的链接投影。
                </span>
              </li>
              <li>
                <ShieldCheck size={16} strokeWidth={1.7} aria-hidden="true" />
                <span>
                  <strong>不保存凭据</strong> 私有仓库复用本机 Git 凭据，SkillShelf 不保存 Token 或账号信息。
                </span>
              </li>
            </ul>
            <div className="about-data">
              <span className="path-row__label">数据位置</span>
              <code title={app.dataDir}>{app.dataDirDisplay}</code>
              <button
                type="button"
                className="btn btn--quiet btn--sm"
                onClick={() => void openPath({ kind: 'data' })}
              >
                <FolderOpen size={14} strokeWidth={1.8} aria-hidden="true" />
                打开数据目录
              </button>
            </div>
            <p className="about-foot">SkillShelf {app.version} · 本地优先 / 多份副本 / 不保存凭据</p>
          </div>
        </Section>
      </div>

      <AddCustomAgentDialog open={addAgentOpen} onOpenChange={setAddAgentOpen} />

      <ConfirmDialog
        open={removeDirTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveDirTarget(null);
        }}
        kicker="本地发现"
        title="不再扫描这个目录？"
        tone="danger"
        confirmLabel="移除目录"
        cancelLabel="保留"
        pending={removingDir}
        error={removeDirError}
        onConfirm={() => void removeDir()}
        description={
          <>
            只是把「{removeDirTarget?.displayPath ?? ''}」从自动发现列表中移除，之后不再扫描它。
            <strong>不会删除目录，也不会删除其中任何文件。</strong>
          </>
        }
      />

      <ConfirmDialog
        open={removeWorkspaceTarget !== null}
        onOpenChange={(open) => {
          if (!open && !removingWorkspace) setRemoveWorkspaceTarget(null);
        }}
        kicker="移除工作区"
        title={`移除工作区「${removeWorkspaceTarget?.name ?? ''}」？`}
        tone="danger"
        confirmLabel={removingWorkspace ? '正在移除…' : '移除工作区'}
        cancelLabel="先保留"
        pending={removingWorkspace}
        error={removeWorkspaceError}
        onConfirm={() => void removeWorkspace()}
        description={
          <>
            会清理本应用为这个工作区创建的<strong>工作区级启用链接与记录</strong>并取消注册；其他范围与全局书库里的启用不受影响。
            项目里的技能目录与文件原样保留在原处。
          </>
        }
      >
        {removeWorkspaceTarget ? <p className="confirm__context"><code>{removeWorkspaceTarget.displayPath}</code></p> : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={removeAgentTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveAgentTarget(null);
        }}
        kicker="Agent 注册表"
        title={`移除自定义 Agent「${removeAgentTarget?.name ?? ''}」？`}
        tone="danger"
        confirmLabel="移除 Agent"
        cancelLabel="先保留"
        pending={removingAgent}
        error={removeAgentError}
        onConfirm={() => void removeCustomAgent()}
        description={
          <>
            将移除本应用为它创建的<strong>投影与激活记录</strong>，并取消注册。不会删除技能本体，也不会触碰未纳管文件。
            其他 Agent 与全局作用域不受影响。
          </>
        }
      >
        {removeAgentTarget ? (
          <p className="confirm__context">
            全局目录 <code>{removeAgentTarget.custom?.globalDir ?? '—'}</code>
          </p>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
