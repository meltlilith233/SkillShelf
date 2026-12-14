import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowRight,
  BookOpen,
  Bot,
  Check,
  CircleAlert,
  CircleCheck,
  Folder,
  GitBranch,
  Globe,
  Info,
  Plus,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react';
import { toast } from 'sonner';
import type { InboxIssue, IssueActionId, RefreshReceipt, RefreshOutcome, Snapshot } from '@shared/contracts';
import { cn } from '../lib/cn';
import {
  groupIssues,
  issueActionKey,
  issueActionLabel,
  openIssues,
  scopeLabel,
  sortedReceipts,
} from '../lib/derive';
import {
  ISSUE_KIND_LABELS,
  RECEIPT_CHANGE_LABELS,
  RECEIPT_OUTCOME_LABELS,
  RECEIPT_TRIGGER_LABELS,
  SEVERITY_LABELS,
} from '../lib/labels';
import { formatDateTime, formatDuration, formatExact, formatRelative } from '../lib/format';
import { useRuntime, type InboxTab } from '../hooks/useRuntime';
import { AdoptUpstreamDialog } from './AdoptUpstreamDialog';
import { InboxQuietArt } from './EmptyArt';
import { Spinner } from './ui';

function SeverityGlyph({ severity }: { severity: InboxIssue['severity'] }) {
  if (severity === 'error') return <CircleAlert size={14} strokeWidth={2} aria-hidden="true" />;
  if (severity === 'warning') return <TriangleAlert size={14} strokeWidth={2} aria-hidden="true" />;
  return <Info size={14} strokeWidth={2} aria-hidden="true" />;
}

function OutcomeGlyph({ outcome }: { outcome: RefreshOutcome }) {
  if (outcome === 'updated') return <CircleCheck size={15} strokeWidth={1.9} aria-hidden="true" />;
  if (outcome === 'failed') return <CircleAlert size={15} strokeWidth={1.9} aria-hidden="true" />;
  if (outcome === 'attention') return <TriangleAlert size={15} strokeWidth={1.9} aria-hidden="true" />;
  return <Check size={15} strokeWidth={2} aria-hidden="true" />;
}

function actionToneClass(tone: InboxIssue['actions'][number]['tone']): string {
  if (tone === 'primary') return 'btn--primary';
  if (tone === 'danger') return 'btn--danger-outline';
  return 'btn--quiet';
}

interface IssueCardProps {
  issue: InboxIssue;
  snapshot: Snapshot;
  pendingActions: ReadonlySet<string>;
  error?: string;
  focused: boolean;
  onAction: (issue: InboxIssue, action: IssueActionId) => void;
  onAdopt: (issue: InboxIssue) => void;
  onOpenSkill: (skillId: string) => void;
}

function IssueCard({ issue, snapshot, pendingActions, error, focused, onAction, onAdopt, onOpenSkill }: IssueCardProps) {
  const pending = issue.actions.some((action) => pendingActions.has(issueActionKey(issue.id, action.id)));
  const skill = issue.skillId ? snapshot.skills.find((item) => item.id === issue.skillId) : undefined;
  const agent = issue.agentId ? snapshot.agents.find((item) => item.id === issue.agentId) : undefined;
  const workspace = issue.scopeKey && issue.scopeKey !== 'global'
    ? snapshot.workspaces.find((item) => item.id === issue.scopeKey)
    : undefined;
  const hasContext = Boolean(issue.sourceLabel || issue.skillName || issue.agentId || issue.scopeKey);
  const titleId = `issue-title-${issue.id}`;

  return (
    <article
      id={`issue-${issue.id}`}
      tabIndex={-1}
      className={cn('issue-card', `issue-card--${issue.severity}`, focused && 'is-focused')}
      aria-labelledby={titleId}
    >
      <div className="issue-card__top">
        <span className={cn('severity-badge', `severity-badge--${issue.severity}`)}>
          <SeverityGlyph severity={issue.severity} />
          {SEVERITY_LABELS[issue.severity]}
        </span>
        <span className="issue-kind">{ISSUE_KIND_LABELS[issue.kind]}</span>
        <time
          className="issue-time"
          dateTime={issue.updatedAt}
          title={formatExact(issue.updatedAt)}
        >
          {formatRelative(issue.updatedAt)}
        </time>
      </div>

      <h3 id={titleId} className="issue-title">
        {issue.title}
      </h3>
      {issue.body ? <p className="issue-body">{issue.body}</p> : null}

      {hasContext ? (
        <div className="issue-context" role="group" aria-label="相关上下文">
          {issue.sourceLabel ? (
            <span className="context-chip">
              <GitBranch size={12} strokeWidth={1.8} aria-hidden="true" />
              {issue.sourceLabel}
            </span>
          ) : null}
          {issue.skillName ? (
            skill ? (
              <button
                type="button"
                className="context-chip context-chip--link"
                onClick={() => onOpenSkill(skill.id)}
                title="打开技能检查器"
              >
                <BookOpen size={12} strokeWidth={1.8} aria-hidden="true" />
                {issue.skillName}
              </button>
            ) : (
              <span className="context-chip">
                <BookOpen size={12} strokeWidth={1.8} aria-hidden="true" />
                {issue.skillName}
              </span>
            )
          ) : null}
          {agent ? (
            <span className="context-chip">
              <Bot size={12} strokeWidth={1.8} aria-hidden="true" />
              {agent.name}
            </span>
          ) : null}
          {issue.scopeKey ? (
            <span className="context-chip">
              {workspace ? (
                <Folder size={12} strokeWidth={1.8} aria-hidden="true" />
              ) : (
                <Globe size={12} strokeWidth={1.8} aria-hidden="true" />
              )}
              {workspace ? workspace.name : scopeLabel(snapshot, issue.scopeKey)}
            </span>
          ) : null}
        </div>
      ) : null}

      {issue.actions.length > 0 ? (
        <div className="issue-actions">
          {issue.actions.map((action) => {
            const busy = pendingActions.has(issueActionKey(issue.id, action.id));
            return (
              <button
                key={action.id}
                type="button"
                className={cn('btn btn--sm', actionToneClass(action.tone))}
                disabled={pending}
                aria-busy={busy || undefined}
                onClick={() => {
                  if (action.id === 'adopt-upstream') onAdopt(issue);
                  else onAction(issue, action.id);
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
    </article>
  );
}

interface ReceiptCardProps {
  receipt: RefreshReceipt;
}

function ReceiptCard({ receipt }: ReceiptCardProps) {
  const quiet =
    receipt.outcome === 'up-to-date' &&
    (receipt.changes.length === 0 || receipt.changes.every((change) => change.kind === 'no-change' || change.kind === 'skipped'));
  const duration = formatDuration(receipt.startedAt, receipt.finishedAt);

  return (
    <li className={cn('receipt', `receipt--${receipt.outcome}`, quiet && 'receipt--quiet')}>
      <div className="receipt__top">
        <span className={cn('receipt-outcome', `receipt-outcome--${receipt.outcome}`)}>
          <OutcomeGlyph outcome={receipt.outcome} />
          {RECEIPT_OUTCOME_LABELS[receipt.outcome]}
        </span>
        <span className="receipt__source">{receipt.sourceLabel}</span>
        <span className="receipt__trigger">{RECEIPT_TRIGGER_LABELS[receipt.trigger]}</span>
        <time className="receipt__time" dateTime={receipt.finishedAt} title={formatExact(receipt.finishedAt)}>
          {formatRelative(receipt.finishedAt)}
        </time>
      </div>
      {receipt.title ? <h3 className="receipt__title">{receipt.title}</h3> : null}
      {receipt.summary ? <p className="receipt__summary">{receipt.summary}</p> : null}
      {receipt.changes.length > 0 ? (
        <ul className="receipt__changes">
          {receipt.changes.map((change, index) => (
            <li key={`${change.kind}-${change.skillName ?? 'source'}-${index}`}>
              <span className={cn('change-kind', `change-kind--${change.kind}`)}>
                {RECEIPT_CHANGE_LABELS[change.kind] ?? change.kind}
              </span>
              {change.skillName ? <span className="change-skill">{change.skillName}</span> : null}
              <span className="change-detail">{change.detail}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="receipt__foot">
        {duration ? <span>用时 {duration}</span> : null}
        <span>完成于 {formatDateTime(receipt.finishedAt)}</span>
      </div>
    </li>
  );
}

export function Inbox() {
  const runtime = useRuntime();
  const {
    snapshot,
    inboxTab,
    setInboxTab,
    focusIssueId,
    openSkill,
    openAddSource,
    refreshingAll,
    refreshAll,
    resolveIssue,
    pendingIssueActions,
  } = runtime;

  const [adoptIssue, setAdoptIssue] = useState<InboxIssue | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const tabRefs = useRef<Record<InboxTab, HTMLButtonElement | null>>({ issues: null, receipts: null });

  const issues = useMemo(() => openIssues(snapshot), [snapshot]);
  const groups = useMemo(() => groupIssues(issues), [issues]);
  const receipts = useMemo(() => sortedReceipts(snapshot), [snapshot]);
  const shownReceipts = receipts.slice(0, 30);
  const hasSources = snapshot.sources.length > 0;

  useEffect(() => {
    if (inboxTab !== 'issues' || !focusIssueId) return;
    const frame = requestAnimationFrame(() => {
      const node = document.getElementById(`issue-${focusIssueId}`);
      if (node) {
        node.scrollIntoView({ block: 'center' });
        node.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [inboxTab, focusIssueId, issues]);

  const runAction = async (issue: InboxIssue, action: IssueActionId): Promise<void> => {
    setErrors((prev) => {
      if (!(issue.id in prev)) return prev;
      const next = { ...prev };
      delete next[issue.id];
      return next;
    });
    const result = await resolveIssue(issue.id, action);
    if (result.ok) {
      toast.success(result.message || '已处理');
    } else {
      setErrors((prev) => ({ ...prev, [issue.id]: result.error }));
      toast.error('这一步没有完成', { description: result.error });
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const order: InboxTab[] = ['issues', 'receipts'];
    const index = order.indexOf(inboxTab);
    const next = order[(index + (event.key === 'ArrowRight' ? 1 : order.length - 1)) % order.length];
    setInboxTab(next);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="view inbox">
      <header className="page-head">
        <div className="page-head__text">
          <p className="overline">
            <span className="overline__rule" aria-hidden="true" />
            刷新与回执
          </p>
          <h1 className="display-title">收件箱</h1>
          <p className="page-lede">冲突与失败会来到这里；干净的刷新只留一封回执，不打扰你。</p>
        </div>
        <div className="page-head__actions">
          <button
            type="button"
            className="btn btn--soft"
            disabled={refreshingAll}
            aria-busy={refreshingAll || undefined}
            onClick={() => void refreshAll()}
          >
            {refreshingAll ? <Spinner size={14} /> : <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />}
            {refreshingAll ? '正在刷新…' : '立即刷新全部'}
          </button>
        </div>
      </header>

      <div className="tabs" role="tablist" aria-label="收件箱分组" onKeyDown={handleTabKeyDown}>
        <button
          ref={(node) => {
            tabRefs.current.issues = node;
          }}
          id="inbox-tab-issues"
          type="button"
          role="tab"
          aria-selected={inboxTab === 'issues'}
          aria-controls="inbox-panel-issues"
          tabIndex={inboxTab === 'issues' ? 0 : -1}
          className={cn('tab', inboxTab === 'issues' && 'is-active')}
          onClick={() => setInboxTab('issues')}
        >
          需要处理
          <span className={cn('tab__count', issues.length > 0 && 'tab__count--attention')}>{issues.length}</span>
        </button>
        <button
          ref={(node) => {
            tabRefs.current.receipts = node;
          }}
          id="inbox-tab-receipts"
          type="button"
          role="tab"
          aria-selected={inboxTab === 'receipts'}
          aria-controls="inbox-panel-receipts"
          tabIndex={inboxTab === 'receipts' ? 0 : -1}
          className={cn('tab', inboxTab === 'receipts' && 'is-active')}
          onClick={() => setInboxTab('receipts')}
        >
          刷新回执
          <span className="tab__count">{receipts.length}</span>
        </button>
      </div>

      {inboxTab === 'issues' ? (
        <div
          id="inbox-panel-issues"
          role="tabpanel"
          aria-labelledby="inbox-tab-issues"
          className="inbox-panel"
        >
          {groups.length === 0 ? (
            <section className="empty-state empty-state--inbox" aria-labelledby="inbox-quiet-title">
              <InboxQuietArt className="empty-state__art" />
              <h2 id="inbox-quiet-title" className="empty-state__title">
                一切安静。
              </h2>
              <p className="empty-state__text">干净的刷新记录都在回执里。</p>
              <div className="empty-state__actions">
                {hasSources ? (
                  <button
                    type="button"
                    className="btn btn--soft"
                    disabled={refreshingAll}
                    aria-busy={refreshingAll || undefined}
                    onClick={() => void refreshAll()}
                  >
                    {refreshingAll ? <Spinner size={14} /> : <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />}
                    {refreshingAll ? '正在刷新…' : '立即刷新全部'}
                  </button>
                ) : (
                  <button type="button" className="btn btn--primary" onClick={openAddSource}>
                    <Plus size={15} strokeWidth={2.2} aria-hidden="true" />
                    添加远端来源
                  </button>
                )}
                {receipts.length > 0 ? (
                  <button type="button" className="btn btn--quiet" onClick={() => setInboxTab('receipts')}>
                    翻看刷新回执
                    <ArrowRight size={14} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              {!hasSources ? (
                <p className="empty-state__hint">
                  添加一个远端来源后，刷新结果、本地改动与冲突会安静地出现在这里。
                </p>
              ) : null}
            </section>
          ) : (
            <>
              <p className="inbox-summary">
                共 {issues.length} 项需要处理，按严重程度排列。处理后会立即回读真实状态。
              </p>
              {groups.map((group) => (
                <section
                  key={group.severity}
                  className="issue-group"
                  aria-labelledby={`issue-group-${group.severity}`}
                >
                  <div className="issue-group__head">
                    <h2 id={`issue-group-${group.severity}`} className="issue-group__title">
                      {group.label}
                    </h2>
                    <span className="issue-group__meta">
                      {SEVERITY_LABELS[group.severity]} · {group.issues.length} 项
                    </span>
                  </div>
                  <ul className="issue-list">
                    {group.issues.map((issue) => (
                      <li key={issue.id}>
                        <IssueCard
                          issue={issue}
                          snapshot={snapshot}
                          pendingActions={pendingIssueActions}
                          error={errors[issue.id]}
                          focused={focusIssueId === issue.id}
                          onAction={(target, action) => void runAction(target, action)}
                          onAdopt={setAdoptIssue}
                          onOpenSkill={openSkill}
                        />
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </>
          )}
        </div>
      ) : (
        <div
          id="inbox-panel-receipts"
          role="tabpanel"
          aria-labelledby="inbox-tab-receipts"
          className="inbox-panel"
        >
          {shownReceipts.length === 0 ? (
            <section className="empty-state empty-state--receipts" aria-labelledby="receipts-empty-title">
              <InboxQuietArt className="empty-state__art" />
              <h2 id="receipts-empty-title" className="empty-state__title">
                还没有回执
              </h2>
              <p className="empty-state__text">第一次刷新后，这里会留下一封简短、可读的回执。</p>
              <div className="empty-state__actions">
                {hasSources ? (
                  <button
                    type="button"
                    className="btn btn--soft"
                    disabled={refreshingAll}
                    onClick={() => void refreshAll()}
                  >
                    {refreshingAll ? <Spinner size={14} /> : <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />}
                    {refreshingAll ? '正在刷新…' : '立即刷新全部'}
                  </button>
                ) : (
                  <button type="button" className="btn btn--primary" onClick={openAddSource}>
                    <Plus size={15} strokeWidth={2.2} aria-hidden="true" />
                    添加远端来源
                  </button>
                )}
              </div>
            </section>
          ) : (
            <>
              <p className="inbox-summary">
                按时间倒序，最多显示最近 30 条{receipts.length > 30 ? `（共 ${receipts.length} 条）` : ''}。干净的刷新只有平静的一句“已是最新”。
              </p>
              <ol className="receipt-list">
                {shownReceipts.map((receipt) => (
                  <ReceiptCard key={receipt.id} receipt={receipt} />
                ))}
              </ol>
            </>
          )}
        </div>
      )}

      <AdoptUpstreamDialog
        issue={adoptIssue}
        onClose={() => setAdoptIssue(null)}
        onConfirm={(issue) => {
          setAdoptIssue(null);
          void runAction(issue, 'adopt-upstream');
        }}
      />
    </div>
  );
}
