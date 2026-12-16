import { useMemo, useState } from 'react';
import {
  Ban,
  Bookmark,
  Check,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  Copy,
  CornerUpLeft,
  EyeOff,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  Info,
  Plus,
  TriangleAlert,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type {
  ActivationHealth,
  AgentView,
  Issue,
  IssueAction,
  ScopeKey,
  SkillView,
} from '@shared/contracts';
import { cn } from '../lib/cn';
import { copyText } from '../lib/clipboard';
import {
  GLOBAL_SCOPE,
  activationKey,
  collectAttentions,
  getMatrixCellState,
  issueActionKey,
  issueActionLabel,
  scopeLabel,
  scopesOf,
  sourceForSkill,
  sourceIssuesForSkill,
  targetableAgents,
  type AttentionAction,
  type AttentionItem,
  type MatrixCellState,
} from '../lib/derive';
import {
  ATTENTION_SKILL_STATUSES,
  DIAGNOSTIC_LABELS,
  ISSUE_KIND_LABELS,
  MATERIALIZATION_LABELS,
  SKILL_STATUS_FALLBACK,
  VERIFICATION_HINTS,
  VERIFICATION_LABELS,
} from '../lib/labels';
import { formatDateTime, formatExact, formatRelative } from '../lib/format';
import { useRuntime } from '../hooks/useRuntime';
import { AdoptUpstreamDialog } from './AdoptUpstreamDialog';
import { Tip } from './Tooltip';
import { AgentGlyph, Spinner } from './ui';

interface InspectorProps {
  skill: SkillView;
  onClose: () => void;
  variant: 'dock' | 'drawer';
}

const HEALTH_LABELS: Record<ActivationHealth, string> = {
  active: '生效中',
  partial: '部分生效',
  broken: '投影损坏',
  blocked: '被阻塞',
};

function toneButtonClass(tone: IssueAction['tone']): string {
  if (tone === 'primary') return 'btn--primary';
  if (tone === 'danger') return 'btn--danger-outline';
  return 'btn--quiet';
}

function attentionToneClass(action: AttentionAction): string {
  if (action.tone === 'primary') return 'btn--primary';
  if (action.tone === 'secondary') return 'btn--soft';
  return 'btn--quiet';
}

function attentionActionTitle(action: AttentionAction): string | undefined {
  switch (action.id) {
    case 'retry':
      return '重新建立投影并回读验证，不会删除技能本体。';
    case 'remove':
      return '移除本应用创建的投影和记录，不会删除技能本体。';
    case 'open-conflict':
      return '在文件管理器中定位要改名或移走的文件夹。';
    case 'open-copy':
      return '在文件管理器中打开 SkillShelf 管理的技能本体。';
    case 'recheck':
      return '重新读取当前文件夹，更新这里的提示。';
    default:
      return undefined;
  }
}

function severityIcon(severity: Issue['severity']) {
  if (severity === 'error') return <CircleAlert size={14} strokeWidth={1.9} aria-hidden="true" />;
  if (severity === 'warning') return <TriangleAlert size={14} strokeWidth={1.9} aria-hidden="true" />;
  return <Info size={14} strokeWidth={1.9} aria-hidden="true" />;
}

function CellGlyph({ cell }: { cell: MatrixCellState }) {
  switch (cell.visual) {
    case 'active':
      return <Check size={15} strokeWidth={2.5} aria-hidden="true" />;
    case 'partial':
    case 'anomaly':
    case 'inherited-warning':
      return cell.visual === 'anomaly' && cell.health === 'blocked' ? (
        <Ban size={14} strokeWidth={2} aria-hidden="true" />
      ) : (
        <TriangleAlert size={14} strokeWidth={2} aria-hidden="true" />
      );
    case 'inherited':
      return <CornerUpLeft size={14} strokeWidth={2} aria-hidden="true" />;
    case 'warning':
      if (cell.effective?.status === 'shadowed') return <EyeOff size={14} strokeWidth={2} aria-hidden="true" />;
      if (cell.effective?.status === 'not-visible') return <CircleDashed size={14} strokeWidth={2} aria-hidden="true" />;
      return <TriangleAlert size={14} strokeWidth={2} aria-hidden="true" />;
    case 'blocked':
      return <Ban size={14} strokeWidth={2} aria-hidden="true" />;
    case 'native':
      return <Bookmark size={13} strokeWidth={1.9} aria-hidden="true" />;
    case 'unavailable':
      return <span className="cell__dash" aria-hidden="true">—</span>;
    default:
      return <Plus size={12} strokeWidth={1.9} aria-hidden="true" />;
  }
}

const PROBLEM_VISUALS = new Set(['partial', 'warning', 'anomaly', 'blocked', 'inherited-warning']);

export function Inspector({ skill, onClose, variant }: InspectorProps) {
  const runtime = useRuntime();
  const {
    snapshot,
    app,
    scopeKey,
    setScope,
    setActivation,
    pendingActivations,
    pendingIssueActions,
    resolveIssue,
    recheck,
    openPath,
  } = runtime;

  const agents = useMemo(() => targetableAgents(snapshot), [snapshot]);
  const scopes = useMemo(() => scopesOf(snapshot), [snapshot]);
  const attentions = useMemo(() => collectAttentions(snapshot, skill.id), [snapshot, skill.id]);
  const sourceIssues = useMemo(() => sourceIssuesForSkill(snapshot, skill), [snapshot, skill]);
  const source = sourceForSkill(snapshot, skill);
  const activationTargets = useMemo(
    () => snapshot.activations.filter((rel) => rel.skillId === skill.id),
    [snapshot.activations, skill.id],
  );
  const relatedDiagnostics = useMemo(
    () =>
      snapshot.diagnostics.filter(
        (diag) => diag.path === skill.homePath || skill.duplicates.some((dup) => dup.path === diag.path),
      ),
    [snapshot.diagnostics, skill],
  );

  const [helpOpen, setHelpOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [adoptIssue, setAdoptIssue] = useState<Issue | null>(null);
  const [actionError, setActionError] = useState<{ issueId: string; message: string } | null>(null);
  const [focusedAttention, setFocusedAttention] = useState<string | null>(null);
  const [pendingAttention, setPendingAttention] = useState<{
    itemId: string;
    actionId: AttentionAction['id'];
  } | null>(null);

  const statusLabel = skill.statusLabel?.trim() || SKILL_STATUS_FALLBACK[skill.status] || skill.status;
  const needsAttention = ATTENTION_SKILL_STATUSES.has(skill.status);
  const isLocalRetained = skill.status === 'local-retained';
  const reviewCount = attentions.length + sourceIssues.length;
  const showReview = reviewCount > 0 || needsAttention;
  const invocation = skill.invocation;

  const scopeSummary = useMemo(() => {
    let usable = 0;
    let problems = 0;
    for (const agent of agents) {
      const cell = getMatrixCellState(snapshot, skill.id, agent, scopeKey);
      if (cell.visual === 'active' || cell.visual === 'inherited' || cell.visual === 'native') usable += 1;
      else if (PROBLEM_VISUALS.has(cell.visual)) problems += 1;
    }
    return { usable, problems };
  }, [snapshot, skill.id, agents, scopeKey]);

  const summaryText =
    scopeSummary.usable > 0 && scopeSummary.problems > 0
      ? `${scopeSummary.usable} 个可用 · ${scopeSummary.problems} 个需留意`
      : scopeSummary.problems > 0
        ? `${scopeSummary.problems} 个需留意`
        : scopeSummary.usable > 0
          ? `${scopeSummary.usable} 个可用`
          : '尚未启用';

  const modelLabel = invocation.modelInvocable === false ? '不允许' : invocation.modelInvocable === true ? '允许' : '未声明';
  const userLabel = invocation.userInvocable === false ? '不允许' : invocation.userInvocable === true ? '允许' : '未声明';
  const modelSentence =
    invocation.modelInvocable === false
      ? '该技能声明不允许模型自动调用。'
      : invocation.modelInvocable === true
        ? '该技能声明允许模型自动调用，实际是否触发由 Agent 决定。'
        : '该技能没有声明模型调用策略。';

  const jumpToGlobal = (): void => {
    setScope(GLOBAL_SCOPE);
    toast('已切到全局作用域', {
      description: '全局启用覆盖所有工作区，不能在单个工作区停用。',
    });
  };

  const focusAttention = (id: string): void => {
    setFocusedAttention(id);
    const node = document.getElementById(id);
    if (node) {
      node.scrollIntoView({ block: 'nearest' });
      node.focus({ preventScroll: true });
    }
  };

  const handleCellClick = (agent: AgentView, columnScope: ScopeKey, cell: MatrixCellState): void => {
    if (cell.click === 'unavailable') return;
    if (cell.click === 'enable') {
      void setActivation({ skillId: skill.id, agentId: agent.id, scopeKey: columnScope, enabled: true });
      return;
    }
    if (cell.click === 'disable') {
      void setActivation({ skillId: skill.id, agentId: agent.id, scopeKey: columnScope, enabled: false });
      return;
    }
    if (cell.click === 'jump-global') {
      jumpToGlobal();
      return;
    }
    if (cell.click === 'native-info') {
      const path = cell.effective?.winner?.displayPath ?? cell.effective?.shadowedBy?.displayPath;
      if (cell.effective?.via === 'agent-copy') {
        toast('读取项目自带副本', {
          description:
            cell.effective.note?.trim() ||
            `${agent.name} 直接读取项目里的同名技能${path ? `（${path}）` : ''}，无需启用。`,
        });
        return;
      }
      toast('原生可见，尚无激活记录', {
        description: `${agent.name} 在「${scopeLabel(snapshot, columnScope)}」的 Agent 目录中原本就可见${
          path ? `（${path}）` : ''
        }。SkillShelf 只维护自己创建的投影，因此这里不提供直接停用。`,
      });
      return;
    }
    if (cell.attentionId) focusAttention(cell.attentionId);
  };

  const runAttentionAction = async (item: AttentionItem, action: AttentionAction): Promise<void> => {
    if (action.id === 'goto-global') {
      jumpToGlobal();
      return;
    }
    if (action.id === 'open-conflict') {
      if (action.path) await openPath({ kind: 'conflict', skillId: skill.id, path: action.path });
      return;
    }
    if (action.id === 'open-copy') {
      await openPath({ kind: 'skill', skillId: skill.id });
      return;
    }
    if (action.id === 'recheck') {
      setPendingAttention({ itemId: item.id, actionId: action.id });
      try {
        await recheck(skill.id);
      } finally {
        setPendingAttention(null);
      }
      return;
    }
    setPendingAttention({ itemId: item.id, actionId: action.id });
    try {
      await setActivation({
        skillId: skill.id,
        agentId: item.agentId,
        scopeKey: item.relationScopeKey,
        enabled: action.id === 'retry',
      });
    } finally {
      setPendingAttention(null);
    }
  };

  const runSourceIssueAction = async (issue: Issue, action: IssueAction): Promise<void> => {
    setActionError(null);
    const result = await resolveIssue(issue.id, action.id);
    if (result.ok) {
      toast.success(result.message || '已处理');
    } else {
      setActionError({ issueId: issue.id, message: result.error });
      toast.error('这一步没有完成', { description: result.error });
    }
  };

  const copyHomePath = async (): Promise<void> => {
    const ok = await copyText(skill.homePath);
    if (ok) toast.success('已复制本体路径');
    else toast.error('复制失败', { description: '请手动选择路径文本复制。' });
  };

  const copyCommit = async (): Promise<void> => {
    if (!skill.remote) return;
    const ok = await copyText(skill.remote.commit);
    if (ok) toast.success('已复制完整 commit');
    else toast.error('复制失败', { description: '请手动选择 commit 文本复制。' });
  };

  return (
    <section
      id="skill-inspector"
      className={cn('inspector', `inspector--${variant}`)}
      aria-label={`「${skill.name}」的检查器`}
    >
      <header className="insp-head">
        <div className="insp-head__bar">
          <p className="overline">
            <span className="overline__rule" aria-hidden="true" />
            检查器
          </p>
          <button
            type="button"
            className="icon-btn insp-head__close"
            aria-label="关闭检查器"
            title="关闭检查器（Esc）"
            onClick={onClose}
          >
            <X size={18} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
        <h2 id="inspector-heading" className="insp-name">
          {skill.name}
        </h2>
        <div className="insp-tags">
          {skill.ownerScope !== 'global' ? (
            <span className="origin-tag origin-tag--workspace">
              工作区 · {scopeLabel(snapshot, skill.ownerScope)}
            </span>
          ) : (
            <span className={cn('origin-tag', `origin-tag--${skill.origin}`)}>
              {skill.origin === 'remote' ? '远端' : '本地'}
            </span>
          )}
          {needsAttention ? (
            <span className="stamp stamp--warn">
              <TriangleAlert size={12} strokeWidth={2} aria-hidden="true" />
              {statusLabel}
            </span>
          ) : null}
          {isLocalRetained ? (
            <span className="stamp stamp--quiet">
              <Bookmark size={12} strokeWidth={1.9} aria-hidden="true" />
              {statusLabel}
            </span>
          ) : null}
        </div>
        <p className="insp-desc">{skill.description?.trim() || '这个技能没有填写描述。'}</p>
        {isLocalRetained ? (
          <div className="calm-note">
            <span className="calm-note__icon" aria-hidden="true">
              <Check size={13} strokeWidth={2.4} />
            </span>
            <div>
              <p className="calm-note__title">本地改动已保留</p>
              <p className="calm-note__text">
                {skill.statusDetail?.trim() || '自动更新已暂停，本地内容之后不会被上游覆盖。'}
              </p>
            </div>
          </div>
        ) : null}
      </header>

      <section className="insp-section" aria-labelledby="insp-matrix-heading">
        <div className="insp-section__head matrix-head">
          <h3 id="insp-matrix-heading" className="insp-heading">
            激活矩阵
          </h3>
          <div className="matrix-head__meta">
            <span className={cn('matrix-summary', scopeSummary.problems > 0 && 'is-warn')}>{summaryText}</span>
            <button
              type="button"
              className={cn('btn btn--quiet btn--xs matrix-help-toggle', helpOpen && 'is-open')}
              aria-expanded={helpOpen}
              aria-controls="insp-matrix-help"
              onClick={() => setHelpOpen((open) => !open)}
            >
              <Info size={13} strokeWidth={1.9} aria-hidden="true" />
              图例与说明
            </button>
          </div>
        </div>
        {agents.length === 0 ? (
          <p className="insp-note">还没有可用的 Agent。到设置里查看内置 Agent，或添加一个自定义 Agent 后，才能启用技能。</p>
        ) : (
          <>
            <div className="matrix-scroll" role="region" aria-label="激活矩阵，可横向滚动" tabIndex={0}>
              <table className="matrix">
                <caption className="sr-only">
                  激活矩阵：每一行是一个 Agent，每一列是一个作用域。单元格显示该技能在对应作用域内的启用与生效状态。
                </caption>
                <thead>
                  <tr>
                    <th scope="col" className="matrix__corner">
                      Agent
                    </th>
                    {scopes.map((scope) => (
                      <th
                        key={scope.key}
                        scope="col"
                        title={scope.label}
                        className={cn('matrix__scope', scope.key === scopeKey && 'is-current')}
                      >
                        <span className="matrix__scope-name">{scope.isGlobal ? '全局' : scope.label}</span>
                        {scope.key === scopeKey ? (
                          <span className="matrix__current-dot" title="当前作用域" aria-label="当前作用域" />
                        ) : null}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {agents.map((agent) => (
                    <tr key={agent.id}>
                      <th
                        scope="row"
                        className="matrix__agent"
                        title={`${VERIFICATION_LABELS[agent.verification]} — ${VERIFICATION_HINTS[agent.verification]}\n生效时机：${agent.effectiveWhen || '由 Agent 决定'}`}
                      >
                        <AgentGlyph agent={agent} size={22} />
                        <span className="matrix__agent-name">{agent.name}</span>
                      </th>
                      {scopes.map((scope) => {
                        const cell = getMatrixCellState(snapshot, skill.id, agent, scope.key);
                        const pending = pendingActivations.has(activationKey(skill.id, agent.id, scope.key));
                        return (
                          <td
                            key={scope.key}
                            className={cn('matrix__cell', scope.key === scopeKey && 'is-current-col')}
                          >
                            <Tip content={cell.tooltip}>
                              <button
                                type="button"
                                className={cn('cell', `cell--${cell.visual}`, cell.visual === 'off' && 'cell--off')}
                                aria-label={cell.ariaLabel}
                                aria-busy={pending || undefined}
                                disabled={pending}
                                onClick={() => handleCellClick(agent, scope.key, cell)}
                              >
                                {pending ? <Spinner size={12} /> : <CellGlyph cell={cell} />}
                              </button>
                            </Tip>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {helpOpen ? (
              <div id="insp-matrix-help" className="matrix-help">
                <ul className="legend" aria-label="矩阵图例">
                  <li>
                    <span className="legend__swatch legend__swatch--active" aria-hidden="true" />
                    已生效
                  </li>
                  <li>
                    <span className="legend__swatch legend__swatch--warn" aria-hidden="true" />
                    部分生效 / 需留意
                  </li>
                  <li>
                    <span className="legend__swatch legend__swatch--inherit" aria-hidden="true" />
                    继承全局
                  </li>
                  <li>
                    <span className="legend__swatch legend__swatch--native" aria-hidden="true" />
                    原生可见 / 自带副本
                  </li>
                  <li>
                    <span className="legend__swatch legend__swatch--off" aria-hidden="true" />
                    未启用
                  </li>
                </ul>
                <p className="legend-note">
                  点击空格为对应 Agent 启用，点击已生效的格子停用。继承格会切到全局作用域；全局启用覆盖所有工作区，不能在单个工作区停用。
                </p>
                <ul className="matrix-help__agents">
                  {agents.map((agent) => (
                    <li key={agent.id}>
                      <span className="matrix-help__name">{agent.name}</span>
                      <span
                        className={cn('verify-tag', `verify-tag--${agent.verification}`)}
                        title={VERIFICATION_HINTS[agent.verification]}
                      >
                        {VERIFICATION_LABELS[agent.verification]}
                      </span>
                      <span className="matrix-help__when">{agent.effectiveWhen?.trim() || '由 Agent 决定'}</span>
                    </li>
                  ))}
                </ul>
                <p className="legend-note">
                  验证级别：已验证 = 真实读取确认；按约定 = 遵循 Agent 公开的目录约定；未验证 = 仅依据填写的路径。生效时机与验证级别来自 Agent 适配器；SkillShelf 只呈报这些约定，不会让 Agent 重新加载。
                </p>
              </div>
            ) : null}
          </>
        )}
      </section>

      {showReview ? (
        <section className="insp-section" aria-labelledby="insp-attention-heading">
          <div className="insp-section__head">
            <h3 id="insp-attention-heading" className="insp-heading">
              需要留意
            </h3>
            {reviewCount > 0 ? <span className="insp-section__hint">{reviewCount} 项</span> : null}
          </div>
          {attentions.length > 0 ? (
            <ul className="attention-list">
              {attentions.map((item) => {
                const busy =
                  pendingAttention?.itemId === item.id ||
                  pendingActivations.has(activationKey(skill.id, item.agentId, item.relationScopeKey));
                return (
                  <li
                    key={item.id}
                    id={item.id}
                    tabIndex={-1}
                    className={cn('attention', `attention--${item.tone}`, focusedAttention === item.id && 'is-focused')}
                    aria-labelledby={`${item.id}-title`}
                  >
                    <div className="attention__head">
                      <span className="attention__icon" aria-hidden="true">
                        {item.tone === 'danger' ? (
                          <CircleAlert size={14} strokeWidth={2} />
                        ) : (
                          <TriangleAlert size={14} strokeWidth={2} />
                        )}
                      </span>
                      <h4 id={`${item.id}-title`} className="attention__title">
                        {item.title}
                      </h4>
                    </div>
                    <p className="attention__detail">{item.detail}</p>
                    {item.actions.length > 0 ? (
                      <div className="attention__actions">
                        {item.actions.map((action) => {
                          const thisBusy =
                            pendingAttention?.itemId === item.id && pendingAttention.actionId === action.id;
                          const waits =
                            busy && (action.id === 'retry' || action.id === 'remove' || action.id === 'recheck');
                          return (
                            <button
                              key={action.id}
                              type="button"
                              className={cn('btn btn--sm', attentionToneClass(action))}
                              disabled={waits}
                              aria-busy={thisBusy || undefined}
                              title={attentionActionTitle(action)}
                              onClick={() => void runAttentionAction(item, action)}
                            >
                              {thisBusy ? <Spinner size={13} /> : null}
                              {action.label}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}

          {sourceIssues.map((issue) => {
            const pendingForIssue = issue.actions.some((action) =>
              pendingIssueActions.has(issueActionKey(issue.id, action.id)),
            );
            const error = actionError?.issueId === issue.id ? actionError.message : null;
            return (
              <div key={issue.id} className="source-issue">
                <p className="source-issue__title">
                  <span className={cn('issue-sev-icon', `issue-sev-icon--${issue.severity}`)}>
                    {severityIcon(issue.severity)}
                  </span>
                  <span>{issue.title?.trim() || ISSUE_KIND_LABELS[issue.kind]}</span>
                </p>
                {issue.body?.trim() ? <p className="attention__detail">{issue.body}</p> : null}
                {issue.actions.length > 0 ? (
                  <div className="source-issue__actions">
                    {issue.actions.map((action) => {
                      const busy = pendingIssueActions.has(issueActionKey(issue.id, action.id));
                      return (
                        <button
                          key={action.id}
                          type="button"
                          className={cn('btn btn--sm', toneButtonClass(action.tone))}
                          disabled={pendingForIssue}
                          aria-busy={busy || undefined}
                          onClick={() => {
                            if (action.id === 'adopt-upstream') setAdoptIssue(issue);
                            else void runSourceIssueAction(issue, action);
                          }}
                        >
                          {busy ? <Spinner size={13} /> : null}
                          {action.id === 'adopt-upstream' ? `${issueActionLabel(action)}…` : issueActionLabel(action)}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
                {error ? (
                  <p className="inline-error" role="alert">
                    <CircleAlert size={14} aria-hidden="true" />
                    <span>{error}</span>
                  </p>
                ) : null}
              </div>
            );
          })}

          {needsAttention && reviewCount === 0 ? (
            <p className="insp-note insp-note--gap">
              <Info size={13} aria-hidden="true" />
              <span>暂时没有可执行的处理项；可以在文件夹里确认后重新检查，或稍后刷新。</span>
            </p>
          ) : null}
        </section>
      ) : null}

      <section className="insp-section insp-fold">
        <button
          type="button"
          className="disclosure"
          aria-expanded={detailsOpen}
          aria-controls="insp-details"
          onClick={() => setDetailsOpen((open) => !open)}
        >
          <ChevronRight
            size={15}
            strokeWidth={2}
            aria-hidden="true"
            className={cn('disclosure__chevron', detailsOpen && 'is-open')}
          />
          <span>技能详情</span>
          <span className="disclosure__hint">调用策略、来源与版本、重复副本</span>
        </button>
        {detailsOpen ? (
          <div id="insp-details" className="advanced insp-details">
            <div className="advanced__group">
              <div className="insp-heading-row">
                <h4 className="mini-heading">调用策略</h4>
                <span className="readonly-tag">只读元数据 · 不代表激活</span>
              </div>
              <p className="invocation__note">{invocation.note?.trim() || '技能没有提供额外的调用策略说明。'}</p>
              <dl className="invocation__policies">
                <div>
                  <dt>模型自动调用</dt>
                  <dd className={cn(invocation.modelInvocable === false && 'is-negative')}>{modelLabel}</dd>
                </div>
                <div>
                  <dt>手动调用</dt>
                  <dd>{userLabel}</dd>
                </div>
              </dl>
              <p className="invocation__foot">
                {modelSentence} 这是技能声明的只读元数据，与是否已启用无关，SkillShelf 不会修改它。
              </p>
            </div>

            <div className="advanced__group">
              <h4 className="mini-heading">来源与版本</h4>
              {skill.origin === 'remote' && skill.remote ? (
                <>
                  <dl className="fact-list">
                    <div className="fact">
                      <dt>来源</dt>
                      <dd>
                        <span className="fact__strong">{skill.remote.label}</span>
                      </dd>
                    </div>
                    <div className="fact">
                      <dt>引用</dt>
                      <dd>
                        <code>{skill.remote.refLabel || '默认分支'}</code>
                      </dd>
                    </div>
                    {skill.remote.subPath ? (
                      <div className="fact">
                        <dt>子目录</dt>
                        <dd>
                          <code>{skill.remote.subPath}</code>
                        </dd>
                      </div>
                    ) : null}
                    <div className="fact">
                      <dt>版本</dt>
                      <dd>
                        <code title={`commit ${skill.remote.commit}`}>{skill.remote.commitShort}</code>
                        <button
                          type="button"
                          className="icon-btn icon-btn--xs fact__copy"
                          aria-label="复制完整 commit"
                          title={`复制完整 commit（${skill.remote.commit}）`}
                          onClick={() => void copyCommit()}
                        >
                          <Copy size={12.5} strokeWidth={1.8} aria-hidden="true" />
                        </button>
                      </dd>
                    </div>
                    <div className="fact">
                      <dt>最近更新</dt>
                      <dd title={formatExact(skill.updatedAt)}>{formatDateTime(skill.updatedAt)}</dd>
                    </div>
                  </dl>
                  {skill.statusDetail && !isLocalRetained ? (
                    <p className="insp-note insp-note--status">{skill.statusDetail}</p>
                  ) : null}
                </>
              ) : skill.ownerScope !== 'global' ? (
                <dl className="fact-list">
                  <div className="fact">
                    <dt>归属</dt>
                    <dd>工作区「{scopeLabel(snapshot, skill.ownerScope)}」· 项目自己的技能</dd>
                  </div>
                  <div className="fact">
                    <dt>托管</dt>
                    <dd>目录原地读取；不搬移、不复制、不改写文件</dd>
                  </div>
                  <div className="fact">
                    <dt>刷新</dt>
                    <dd>不参与自动刷新</dd>
                  </div>
                  <div className="fact">
                    <dt>最近发现</dt>
                    <dd title={formatExact(skill.updatedAt)}>{formatDateTime(skill.updatedAt)}</dd>
                  </div>
                </dl>
              ) : (
                <dl className="fact-list">
                  <div className="fact">
                    <dt>托管</dt>
                    <dd>本地托管 · 内容只读，不被改写</dd>
                  </div>
                  <div className="fact">
                    <dt>刷新</dt>
                    <dd>不参与自动刷新</dd>
                  </div>
                  <div className="fact">
                    <dt>最近发现</dt>
                    <dd title={formatExact(skill.updatedAt)}>{formatDateTime(skill.updatedAt)}</dd>
                  </div>
                </dl>
              )}
            </div>

            {skill.duplicates.length > 0 ? (
              <div className="advanced__group">
                <div className="insp-heading-row">
                  <h4 className="mini-heading">重复副本</h4>
                  <span className="insp-section__hint">{skill.duplicates.length} 处 · 未纳管</span>
                </div>
                <p className="advanced__text">以下位置还有同名技能，未纳入管理，SkillShelf 不会修改或删除它们。</p>
                <ul className="duplicate-list">
                  {skill.duplicates.map((duplicate) => (
                    <li key={duplicate.path}>
                      <code title={duplicate.path}>{duplicate.displayPath}</code>
                      <span className="stamp stamp--muted">未纳管</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <p className="insp-foot insp-foot--inline">
              <span>最后核对 {formatRelative(snapshot.scannedAt)}</span>
              <span aria-hidden="true">·</span>
              <span>{app.name} {app.version}</span>
            </p>
          </div>
        ) : null}
      </section>

      <section className="insp-section insp-fold">
        <button
          type="button"
          className="disclosure"
          aria-expanded={diagnosticsOpen}
          aria-controls="insp-diagnostics"
          onClick={() => setDiagnosticsOpen((open) => !open)}
        >
          <ChevronRight
            size={15}
            strokeWidth={2}
            aria-hidden="true"
            className={cn('disclosure__chevron', diagnosticsOpen && 'is-open')}
          />
          <span>路径与诊断</span>
          <span className="disclosure__hint">本体、激活目标、验证级别</span>
        </button>
        {diagnosticsOpen ? (
          <div id="insp-diagnostics" className="advanced">
            <div className="advanced__group">
              <h4 className="mini-heading">本体</h4>
              <div className="path-row">
                <code title={skill.homePath}>{skill.homeDisplayPath}</code>
                <div className="path-row__actions">
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    aria-label="复制本体路径"
                    title="复制本体路径"
                    onClick={() => void copyHomePath()}
                  >
                    <Copy size={14} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="btn btn--quiet btn--xs"
                    onClick={() => void openPath({ kind: 'skill', skillId: skill.id })}
                  >
                    <FolderOpen size={13} strokeWidth={1.8} aria-hidden="true" />
                    在文件夹中显示
                  </button>
                </div>
              </div>
            </div>

            <div className="advanced__group">
              <h4 className="mini-heading">来源</h4>
              {skill.origin === 'remote' && skill.remote ? (
                <p className="advanced__text">
                  <GitBranch size={13} strokeWidth={1.8} aria-hidden="true" />
                  <code>{source?.repoUrl ?? skill.remote.label}</code>
                  {skill.remote.subPath ? (
                    <>
                      <br />
                      <span className="advanced__sub">
                        <GitCommitHorizontal size={13} strokeWidth={1.8} aria-hidden="true" />
                        子目录 <code>{skill.remote.subPath}</code>
                      </span>
                    </>
                  ) : null}
                </p>
              ) : skill.ownerScope !== 'global' ? (
                <p className="advanced__text">
                  工作区「{scopeLabel(snapshot, skill.ownerScope)}」项目目录中的技能，本体保留在原位置，不进入受管书库。
                </p>
              ) : (
                <p className="advanced__text">本地目录即本体，没有额外的远端来源路径。</p>
              )}
            </div>

            <div className="advanced__group">
              <h4 className="mini-heading">激活目标</h4>
              {activationTargets.length === 0 ? (
                <p className="advanced__text">尚无激活目标。启用后，这里会列出每个 Agent 根目录中的链接位置与创建方式。</p>
              ) : (
                <div className="target-groups">
                  {activationTargets.map((rel) => {
                    const agent = snapshot.agents.find((item) => item.id === rel.agentId);
                    return (
                      <div key={rel.id} className="target-group">
                        <div className="target-group__head">
                          {agent ? <AgentGlyph agent={agent} size={20} /> : null}
                          <span className="target-group__agent">{agent?.name ?? rel.agentId}</span>
                          <span className="target-group__scope">{scopeLabel(snapshot, rel.scopeKey)}</span>
                          <span className={cn('health-badge', `health-badge--${rel.status}`)}>
                            {HEALTH_LABELS[rel.status] ?? rel.status}
                          </span>
                        </div>
                        {rel.targets.map((target, index) => (
                          <div key={`${target.path}-${index}`} className="target">
                            <code className="target__path" title={target.path}>
                              {target.displayPath}
                            </code>
                            <p className="target__meta">
                              {target.rootLabel} · {target.createdBy === 'app' ? '由本应用创建' : '既有链接'}
                              {agent ? ` · ${MATERIALIZATION_LABELS[agent.materialization]}` : ''} ·{' '}
                              {target.status === 'active' ? '已就位' : target.status === 'missing' ? '缺失' : '受阻'}
                            </p>
                            {target.message ? <p className="target__message">{target.message}</p> : null}
                          </div>
                        ))}
                        {rel.status !== 'active' && rel.message ? (
                          <p className="target__message">{rel.message}</p>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="advanced__group">
              <h4 className="mini-heading">验证级别与权限</h4>
              {agents.length === 0 ? (
                <p className="advanced__text">没有可用的 Agent。</p>
              ) : (
                <ul className="verify-list">
                  {agents.map((agent) => (
                    <li key={agent.id}>
                      <span className="verify-list__name">{agent.name}</span>
                      <span
                        className={cn('verify-tag', `verify-tag--${agent.verification}`)}
                        title={VERIFICATION_HINTS[agent.verification]}
                      >
                        {VERIFICATION_LABELS[agent.verification]}
                      </span>
                      <span className="verify-list__meta">
                        {agent.detected ? '已探测' : agent.builtin ? '未探测' : '自定义'}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="advanced__text advanced__text--block">
                内容权限：只读托管。SkillShelf 不会编辑、预览或删除技能本体，只维护本应用创建的投影与记录。
              </p>
            </div>

            {relatedDiagnostics.length > 0 ? (
              <div className="advanced__group">
                <h4 className="mini-heading">扫描诊断</h4>
                <ul className="advanced__diags">
                  {relatedDiagnostics.map((diag) => (
                    <li key={`${diag.code}:${diag.path}`}>
                      <span className="diag-code">{DIAGNOSTIC_LABELS[diag.code]}</span>
                      <span className="advanced__sub">{diag.message}</span>
                      <code>{diag.displayPath}</code>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      <AdoptUpstreamDialog
        issue={adoptIssue}
        onClose={() => setAdoptIssue(null)}
        onConfirm={(issue) => {
          setAdoptIssue(null);
          const action = issue.actions.find((item) => item.id === 'adopt-upstream');
          if (action) void runSourceIssueAction(issue, action);
        }}
      />
    </section>
  );
}
