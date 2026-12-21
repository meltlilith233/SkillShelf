import * as Checkbox from '@radix-ui/react-checkbox';
import {
  BookOpen,
  Check,
  GitBranch,
  GitCommitHorizontal,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import type { CSSProperties, RefCallback } from 'react';
import type { AgentView, ScopeKey, SkillView, Snapshot } from '@shared/contracts';
import { cn } from '../lib/cn';
import {
  activationKey,
  getBookmarkState,
  isInPlaceNative,
  skillStatusLabel,
  type BookmarkState,
  type SkillScopeSummary,
} from '../lib/derive';
import { ATTENTION_SKILL_STATUSES } from '../lib/labels';
import { AgentBookmark } from './AgentBookmark';

interface SkillRowProps {
  skill: SkillView;
  agents: AgentView[];
  snapshot: Snapshot;
  scopeKey: ScopeKey;
  scopeName: string;
  summary: SkillScopeSummary;
  selected: boolean;
  pendingKeys: ReadonlySet<string>;
  onOpen: () => void;
  onAgentClick?: (agent: AgentView, state: BookmarkState) => void;
  onRemove?: () => void;
  /** Batch selection checkbox rendered before the main button. */
  selectedForBatch?: boolean;
  onToggleSelect?: () => void;
  /** Agent bookmarks are hidden on views that have no scope of their own. */
  showBookmarks?: boolean;
  /** Scopes the skill is enabled in, shown when the row does not belong to one scope. */
  scopeText?: string;
  /** Set only on rows rendered by the virtualized large-shelf list. */
  rowRef?: RefCallback<HTMLLIElement>;
  virtualIndex?: number;
  style?: CSSProperties;
}

/**
 * One skill = one row. The main button opens details; Agent bookmarks stay in
 * a single line at the right and the remove action is a quiet icon button.
 */
export function SkillRow({
  skill,
  agents,
  snapshot,
  scopeKey,
  scopeName,
  summary,
  selected,
  pendingKeys,
  onOpen,
  onAgentClick,
  onRemove,
  selectedForBatch = false,
  onToggleSelect,
  showBookmarks = true,
  scopeText,
  rowRef,
  virtualIndex,
  style,
}: SkillRowProps) {
  const warningFlags: string[] = [];
  if (ATTENTION_SKILL_STATUSES.has(skill.status)) warningFlags.push(skillStatusLabel(skill));
  const extraReason = summary.attentionReasons[0];
  if (extraReason) {
    warningFlags.push(
      summary.attentionReasons.length > 1 ? `${extraReason}（共 ${summary.attentionReasons.length} 项）` : extraReason,
    );
  }
  const inPlace = skill.placement === 'in-place';
  const pendingAdopt = pendingKeys.has(`adopt:${skill.id}`);
  const placementTag = inPlace
    ? { label: '原位', className: 'origin-tag--workspace', title: '文件仍在原目录，SkillShelf 只读登记，未搬移。' }
    : skill.origin === 'remote'
      ? { label: '远端', className: 'origin-tag--remote', title: '来自远端仓库，保存在 SkillShelf 受管库。' }
      : { label: '受管', className: 'origin-tag--local', title: '保存在 SkillShelf 受管库。' };

  return (
    <li
      ref={rowRef}
      style={style}
      data-index={virtualIndex}
      data-skill-item={skill.id}
      className={cn('skill-row', selected && 'is-selected', selectedForBatch && 'is-batch-selected')}
    >
      {onToggleSelect ? (
        <Checkbox.Root
          className="checkbox skill-row__check"
          aria-label={`选择「${skill.name}」`}
          checked={selectedForBatch}
          onCheckedChange={() => onToggleSelect()}
        >
          <Checkbox.Indicator className="checkbox__indicator">
            <Check size={12} strokeWidth={2.8} aria-hidden="true" />
          </Checkbox.Indicator>
        </Checkbox.Root>
      ) : null}
      <button
        type="button"
        className="skill-row__main"
        data-skill-row={skill.id}
        aria-expanded={selected}
        aria-controls={selected ? 'skill-inspector' : undefined}
        onClick={onOpen}
      >
        <span className="skill-row__headline">
          <span className="skill-row__name">{skill.name}</span>
          <span className={cn('origin-tag', placementTag.className)} title={placementTag.title}>
            {placementTag.label}
          </span>
        </span>
        <span className={cn('skill-row__desc', !skill.description && 'is-empty')}>
          {skill.description?.trim() || '未填写描述。'}
        </span>
        <span className="skill-row__meta">
          {skill.origin === 'remote' && skill.remote ? (
            <>
              <span className="skill-row__meta-item skill-row__source" title={skill.remote.label}>
                <GitBranch size={12} strokeWidth={1.8} aria-hidden="true" />
                <span>{skill.remote.label}</span>
              </span>
              <span className="meta-dot" aria-hidden="true">
                ·
              </span>
              <span className="skill-row__meta-item skill-row__version" title={`commit ${skill.remote.commit}`}>
                <GitCommitHorizontal size={12} strokeWidth={1.8} aria-hidden="true" />
                <code>{skill.remote.commitShort}</code>
              </span>
            </>
          ) : (
            <span className="skill-row__meta-item skill-row__path" title={skill.homeDisplayPath}>
              <BookOpen size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>{skill.homeDisplayPath}</span>
            </span>
          )}
          {scopeText ? (
            <>
              <span className="meta-dot" aria-hidden="true">
                ·
              </span>
              <span className="skill-row__meta-item skill-row__scopes">启用范围：{scopeText}</span>
            </>
          ) : null}
          {warningFlags.length > 0 ? (
            <span className="skill-row__flags">
              {warningFlags.map((flag) => (
                <span key={flag} className="row-flag row-flag--warn">
                  <TriangleAlert size={11} strokeWidth={2} aria-hidden="true" />
                  {flag}
                </span>
              ))}
            </span>
          ) : null}
        </span>
      </button>

      <div className="skill-row__side">
        {showBookmarks ? (
          <div
            className="skill-row__bookmarks"
            role="group"
            aria-label={`「${skill.name}」的 Agent 开关`}
          >
            {agents.length === 0 ? (
              <span className="skill-row__noagents" aria-hidden="true">
                —
              </span>
            ) : (
              agents.map((agent) => {
                const state = getBookmarkState(snapshot, skill.id, agent.id, scopeKey);
                const key = activationKey(skill.id, agent.id, scopeKey);
                const pending = pendingKeys.has(key) || pendingAdopt;
                return (
                  <AgentBookmark
                    key={agent.id}
                    agent={agent}
                    skillName={skill.name}
                    scopeName={scopeName}
                    state={state}
                    pending={pending}
                    nativeOpensAdopt={scopeKey === skill.ownerScope && isInPlaceNative(skill, state.effective)}
                    onActivate={() => onAgentClick?.(agent, state)}
                  />
                );
              })
            )}
          </div>
        ) : null}
        {onRemove ? (
          <button
            type="button"
            className="icon-btn icon-btn--sm skill-row__remove"
            aria-label={`移除「${skill.name}」`}
            title="从技能库移除"
            onClick={onRemove}
          >
            <Trash2 size={15} strokeWidth={1.8} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </li>
  );
}
