import { useMemo, useState } from 'react';
import {
  Ban,
  Bookmark,
  Check,
  ChevronRight,
  CircleDashed,
  Copy,
  CornerUpLeft,
  EyeOff,
  FolderOpen,
  Info,
  Plus,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type { AgentView, Issue, ScopeKey, SkillView } from '@shared/contracts';
import { cn } from '../lib/cn';
import { copyText } from '../lib/clipboard';
import {
  activationKey,
  ALL_SCOPE,
  getMatrixCellState,
  readersForCopy,
  scopeLabel,
  scopesOf,
  targetableAgents,
  type MatrixCellState,
} from '../lib/derive';
import { ATTENTION_SKILL_STATUSES, SKILL_STATUS_FALLBACK } from '../lib/labels';
import { useRuntime } from '../hooks/useRuntime';
import { AdoptUpstreamDialog } from './AdoptUpstreamDialog';
import { ConfirmDialog } from './ConfirmDialog';
import { Tip } from './Tooltip';
import { AgentGlyph, Spinner } from './ui';

interface InspectorProps {
  skill: SkillView;
  onClose: () => void;
  variant: 'dock' | 'drawer';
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
      return (
        <span className="cell__dash" aria-hidden="true">
          —
        </span>
      );
    default:
      return <Plus size={12} strokeWidth={1.9} aria-hidden="true" />;
  }
}

const PROBLEM_VISUALS = new Set(['partial', 'warning', 'anomaly', 'blocked', 'inherited-warning']);

export function Inspector({ skill, onClose, variant }: InspectorProps) {
  const runtime = useRuntime();
  const {
    snapshot,
    scopeKey,
    openPath,
    removeSkill,
    resolveIssue,
    pendingActivations,
    pendingIssueActions,
    activateMatrixCell,
  } = runtime;
  const agents = useMemo(() => targetableAgents(snapshot), [snapshot]);
  const scopes = useMemo(() => scopesOf(snapshot), [snapshot]);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [locationOpen, setLocationOpen] = useState(false);
  const [adoptIssue, setAdoptIssue] = useState<Issue | null>(null);

  const inPlace = skill.placement === 'in-place';
  const ownerLabel = skill.ownerScope === 'global' ? null : scopeLabel(snapshot, skill.ownerScope);
  const statusLabel = skill.statusLabel?.trim() || SKILL_STATUS_FALLBACK[skill.status] || skill.status;
  const warningStatus = ATTENTION_SKILL_STATUSES.has(skill.status);
  const issues = snapshot.issues.filter((issue) => issue.status === 'open' && issue.skillId === skill.id);

  const matrixSummary = useMemo(() => {
    let usable = 0;
    let problems = 0;
    for (const agent of agents) {
      for (const scope of scopes) {
        const cell = getMatrixCellState(snapshot, skill.id, agent, scope.key);
        if (cell.visual === 'active' || cell.visual === 'inherited' || cell.visual === 'native') usable += 1;
        else if (PROBLEM_VISUALS.has(cell.visual)) problems += 1;
      }
    }
    return { usable, problems };
  }, [snapshot, skill.id, agents, scopes]);

  const placementTag = inPlace
    ? { label: '原位', className: 'origin-tag--workspace' }
    : skill.origin === 'remote'
      ? { label: '远端', className: 'origin-tag--remote' }
      : { label: '受管', className: 'origin-tag--local' };

  const statusNotes: string[] = [];
  if (matrixSummary.problems > 0) {
    statusNotes.push(`有 ${matrixSummary.problems} 个范围格需要处理，见下方矩阵标记与「需要留意」。`);
  } else if (matrixSummary.usable === 0) {
    statusNotes.push('还没有在任何范围为 Agent 启用。在下方矩阵里点击范围与 Agent 的交点即可启用。');
  }
  if (inPlace) {
    statusNotes.push(
      '原位登记：文件留在原目录，能直接读取它的 Agent 标为「原生可见」；停用原位可见或加入其他范围时会先确认并纳入受管库。',
    );
  }

  const handleIssueAction = async (issueId: string, action: Parameters<typeof resolveIssue>[1]): Promise<void> => {
    const result = await resolveIssue(issueId, action);
    if (result.ok) toast.success(result.message);
    else toast.error(result.error);
  };

  const handleRemove = async (): Promise<void> => {
    setRemoving(true);
    setRemoveError(null);
    const result = await removeSkill(skill.id);
    setRemoving(false);
    if (result) {
      setRemoveOpen(false);
      onClose();
    } else {
      setRemoveError('移除没有完成，请重试。');
    }
  };

  const handleCellClick = (agent: AgentView, columnScope: ScopeKey, cell: MatrixCellState): void => {
    activateMatrixCell(skill, agent, columnScope, cell);
  };

  return (
    <div id="skill-inspector" className={cn('inspector', variant === 'drawer' && 'inspector--drawer')}>
      <div className="insp-head">
        <div className="insp-head__bar">
          <p className="overline">
            <span className="overline__rule" aria-hidden="true" />
            技能详情
          </p>
          <button type="button" className="icon-btn icon-btn--sm insp-head__close" aria-label="关闭详情" onClick={onClose}>
            <X size={15} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
        <h2 className="insp-name">{skill.name}</h2>
        <div className="insp-meta">
          <span className={cn('origin-tag', placementTag.className)}>{placementTag.label}</span>
          {ownerLabel ? <span className="origin-tag origin-tag--workspace">工作区 · {ownerLabel}</span> : null}
        </div>
        <p className="insp-desc">{skill.description?.trim() || '未填写描述。'}</p>
      </div>

      <section className="insp-section" aria-label="当前状态">
        <div className="insp-section__head">
          <h3 className="insp-heading">当前状态</h3>
        </div>
        {warningStatus ? (
          <div className="calm-note calm-note--warn">
            <TriangleAlert size={16} strokeWidth={1.8} aria-hidden="true" className="calm-note__icon" />
            <div className="calm-note__text">
              <p className="calm-note__title">{statusLabel}</p>
              {skill.statusDetail ? <p>{skill.statusDetail}</p> : null}
            </div>
          </div>
        ) : null}
        {statusNotes.map((note) => (
          <p key={note} className="insp-status-note">
            <Info size={14} strokeWidth={1.8} aria-hidden="true" />
            <span>{note}</span>
          </p>
        ))}
      </section>

      {issues.length > 0 ? (
        <section className="insp-section" aria-label="需要留意">
          <div className="insp-section__head">
            <h3 className="insp-heading">需要留意</h3>
          </div>
          <ul className="attention-list">
            {issues.map((issue) => (
              <li key={issue.id} className="attention">
                <div className="attention__head">
                  <TriangleAlert size={14} strokeWidth={1.8} aria-hidden="true" className="attention__icon" />
                  <span className="attention__title">{issue.title}</span>
                </div>
                <p className="attention__detail">{issue.body}</p>
                {issue.actions.length > 0 ? (
                  <div className="attention__actions">
                    {issue.actions.map((action) => (
                      <button
                        key={action.id}
                        type="button"
                        className={cn(
                          'btn btn--sm',
                          action.tone === 'primary' ? 'btn--primary' : action.tone === 'danger' ? 'btn--soft btn--danger-text' : 'btn--quiet',
                        )}
                        disabled={pendingIssueActions.has(`${issue.id}::${action.id}`)}
                        onClick={() => {
                          if (action.id === 'adopt-upstream') setAdoptIssue(issue);
                          else void handleIssueAction(issue.id, action.id);
                        }}
                      >
                        {action.label}
                      </button>
                    ))}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="insp-section" aria-labelledby="insp-matrix-heading">
        <div className="insp-section__head matrix-head">
          <h3 id="insp-matrix-heading" className="insp-heading">
            生效范围
          </h3>
          <div className="matrix-head__meta">
            <span className={cn('matrix-summary', matrixSummary.problems > 0 && 'is-warn')}>
              {matrixSummary.usable > 0 && matrixSummary.problems > 0
                ? `${matrixSummary.usable} 个可用 · ${matrixSummary.problems} 个需留意`
                : matrixSummary.problems > 0
                  ? `${matrixSummary.problems} 个需留意`
                  : matrixSummary.usable > 0
                    ? `${matrixSummary.usable} 个可用`
                    : '尚未启用'}
            </span>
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
            <div className="matrix-scroll" role="region" aria-label="生效范围，可横向滚动" tabIndex={0}>
              <table className="matrix">
                <caption className="sr-only">
                  生效范围：每一行是一个 Agent，每一列是一个作用域。单元格显示该技能在对应作用域内的启用与生效状态。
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
                          <span className="matrix__current-dot" title="当前视图范围" aria-label="当前视图范围" />
                        ) : null}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {agents.map((agent) => (
                    <tr key={agent.id}>
                      <th scope="row" className="matrix__agent" title={agent.name}>
                        <AgentGlyph agent={agent} size={22} />
                        <span className="matrix__agent-name">{agent.name}</span>
                      </th>
                      {scopes.map((scope) => {
                        const cell = getMatrixCellState(snapshot, skill.id, agent, scope.key);
                        const pending =
                          pendingActivations.has(activationKey(skill.id, agent.id, scope.key)) ||
                          pendingActivations.has(`adopt:${skill.id}`);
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
                                disabled={pending || cell.click === 'unavailable'}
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
                    原生可见（直接读取该目录）
                  </li>
                  <li>
                    <span className="legend__swatch legend__swatch--off" aria-hidden="true" />
                    未启用
                  </li>
                </ul>
                <p className="legend-note">
                  点击空格为对应 Agent 在该范围启用，点击已生效的格子停用，每个范围各自管理自己的 Agent。同一个 Agent 不能同时在全局和工作区启用：在继承格上点击会先确认，然后停用全局的该 Agent 并改为在工作区启用。原位技能加入原位置以外的范围前，会先确认并纳入受管库。
                </p>
                <ul className="matrix-help__agents">
                  {agents.map((agent) => (
                    <li key={agent.id}>
                      <span className="matrix-help__name">{agent.name}</span>
                      <span className="matrix-help__when">{agent.effectiveWhen?.trim() || '由 Agent 决定'}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </>
        )}
      </section>

      <section className="insp-section" aria-label="位置与来源">
        <button
          type="button"
          className="disclosure"
          aria-expanded={locationOpen}
          aria-controls="insp-location"
          onClick={() => setLocationOpen((previous) => !previous)}
        >
          <ChevronRight
            size={15}
            strokeWidth={1.8}
            aria-hidden="true"
            className={cn('disclosure__chevron', locationOpen && 'is-open')}
          />
          <span>位置与来源</span>
          <span className="disclosure__hint">路径与版本</span>
        </button>
        <div id="insp-location" className="insp-location" hidden={!locationOpen}>
          <ul className="insp-facts">
            {skill.copies.map((copy, index) => {
              const readers = readersForCopy(snapshot, skill, copy);
              return (
                <li className="insp-fact" key={copy.path}>
                  <span className="insp-fact__label">
                    {skill.copies.length > 1 ? `目录 ${index + 1}` : '本体目录'}
                  </span>
                  <code className="insp-fact__value">{copy.displayPath}</code>
                  <button
                    type="button"
                    className="icon-btn icon-btn--xs insp-fact__copy"
                    aria-label={`复制目录 ${index + 1} 路径`}
                    title="复制路径"
                    onClick={() => {
                      void copyText(copy.path);
                      toast.success('已复制路径');
                    }}
                  >
                    <Copy size={12} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                  <span className="insp-copy-meta">
                    <span className={cn('origin-tag', copy.managed ? 'origin-tag--local' : 'origin-tag--workspace')}>
                      {copy.managed ? '受管' : '原位'}
                    </span>
                    {readers.length > 0 ? <span>由 {readers.join('、')} 直接读取</span> : null}
                    {copy.originPath ? <span>原位置 {copy.originDisplayPath}</span> : null}
                  </span>
                </li>
              );
            })}
            {skill.copies.length > 1 ? (
              <li>
                <p className="insp-note">
                  同名技能有多份目录，各自内容由项目自行维护，SkillShelf 不合并也不覆盖；每个 Agent 标签只管理它直接读取的那份。
                </p>
              </li>
            ) : null}
            {skill.origin === 'remote' && skill.remote ? (
              <>
                <li className="insp-fact">
                  <span className="insp-fact__label">来源</span>
                  <span className="insp-fact__value">{skill.remote.label}</span>
                </li>
                <li className="insp-fact">
                  <span className="insp-fact__label">版本</span>
                  <code className="insp-fact__value">{skill.remote.commitShort}</code>
                </li>
              </>
            ) : null}
          </ul>
          <div className="insp-location__actions">
            <button
              type="button"
              className="btn btn--quiet btn--sm"
              onClick={() => void openPath({ kind: 'skill', skillId: skill.id })}
            >
              <FolderOpen size={13} strokeWidth={1.8} aria-hidden="true" />
              打开所在文件夹
            </button>
          </div>
        </div>
      </section>

      {skill.ownerScope === scopeKey || scopeKey === ALL_SCOPE ? (
        <div className="insp-foot">
          <button
            type="button"
            className="btn btn--quiet btn--sm btn--danger-text"
            onClick={() => {
              setRemoveError(null);
              setRemoveOpen(true);
            }}
          >
            <Trash2 size={13} strokeWidth={1.8} aria-hidden="true" />
            移除技能…
          </button>
        </div>
      ) : null}

      <ConfirmDialog
        open={removeOpen}
        onOpenChange={(open) => {
          if (!open && !removing) setRemoveOpen(false);
        }}
        kicker="移除技能"
        title={`从技能库移除「${skill.name}」？`}
        tone="danger"
        confirmLabel={removing ? '正在移除…' : '移除'}
        cancelLabel="取消"
        pending={removing}
        error={removeError}
        onConfirm={() => void handleRemove()}
        description={
          <>
            移除会撤掉已启用的链接并把技能从技能库拿掉。远端技能会删除受管副本，之后可从来源重新收录；
            本地技能会把磁盘目录移入左侧「回收站」，可在那里恢复到原位置或彻底删除。
          </>
        }
      />

      <AdoptUpstreamDialog
        issue={adoptIssue}
        onClose={() => setAdoptIssue(null)}
        onConfirm={(issue) => {
          setAdoptIssue(null);
          const action = issue.actions.find((item) => item.id === 'adopt-upstream');
          if (action) void handleIssueAction(issue.id, action.id);
        }}
      />
    </div>
  );
}
