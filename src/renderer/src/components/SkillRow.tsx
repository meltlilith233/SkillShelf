import * as Checkbox from '@radix-ui/react-checkbox';
import { BookOpen, Check, GitBranch, GitCommitHorizontal, TriangleAlert } from 'lucide-react';
import type { CSSProperties, RefCallback } from 'react';
import type { AgentView, ScopeKey, SkillView, Snapshot } from '@shared/contracts';
import { cn } from '../lib/cn';
import { getBookmarkState, skillStatusLabel, type BookmarkState, type SkillScopeSummary } from '../lib/derive';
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
  onBookmark: (agent: AgentView, state: BookmarkState) => void;
  activationKeyFor: (skillId: string, agentId: string, scopeKey: ScopeKey) => string;
  /** Batch selection checkbox rendered before the main button. */
  selectedForBatch?: boolean;
  onToggleSelect?: () => void;
  /** Set only on rows rendered by the virtualized large-shelf list. */
  rowRef?: RefCallback<HTMLLIElement>;
  virtualIndex?: number;
  style?: CSSProperties;
}

const originLabel = { remote: '远端', local: '本地' } as const;

function tagLabel(skill: SkillView): string {
  if (skill.ownerScope !== 'global') return '工作区';
  return originLabel[skill.origin];
}

/**
 * One object-centred row: the main area is a real button that opens the
 * inspector; each Agent bookmark is its own sibling button (no nested
 * interactive elements, so Enter/Space never leak between the two).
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
  onBookmark,
  activationKeyFor,
  selectedForBatch = false,
  onToggleSelect,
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
  const quietFlag = skill.status === 'local-retained' ? skillStatusLabel(skill) : null;
  const hasFlags = warningFlags.length > 0 || quietFlag !== null;

  return (
    <li
      ref={rowRef}
      style={style}
      data-index={virtualIndex}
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
          <span
            className={cn(
              'origin-tag',
              skill.ownerScope !== 'global' ? 'origin-tag--workspace' : `origin-tag--${skill.origin}`,
            )}
          >
            {tagLabel(skill)}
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
          ) : skill.ownerScope !== 'global' ? (
            <>
              <span className="skill-row__meta-item">
                <BookOpen size={12} strokeWidth={1.8} aria-hidden="true" />
                项目目录
              </span>
              <span className="meta-dot" aria-hidden="true">
                ·
              </span>
              <span className="skill-row__meta-item">原位只读，不改写</span>
            </>
          ) : (
            <>
              <span className="skill-row__meta-item">
                <BookOpen size={12} strokeWidth={1.8} aria-hidden="true" />
                本地托管
              </span>
              <span className="meta-dot" aria-hidden="true">
                ·
              </span>
              <span className="skill-row__meta-item">只读，不改写</span>
            </>
          )}
          {hasFlags ? (
            <span className="skill-row__flags">
              {warningFlags.map((flag) => (
                <span key={flag} className="row-flag row-flag--warn">
                  <TriangleAlert size={11} strokeWidth={2} aria-hidden="true" />
                  {flag}
                </span>
              ))}
              {quietFlag ? (
                <span className="row-flag row-flag--quiet">
                  <Check size={11} strokeWidth={2.2} aria-hidden="true" />
                  {quietFlag}
                </span>
              ) : null}
            </span>
          ) : null}
        </span>
      </button>

      <div className="skill-row__bookmarks" role="group" aria-label={`「${skill.name}」的 Agent 启用开关`}>
        {agents.length === 0 ? (
          <span className="skill-row__noagents" aria-hidden="true">
            —
          </span>
        ) : (
          agents.map((agent) => {
            const state = getBookmarkState(snapshot, skill.id, agent.id, scopeKey);
            const key = activationKeyFor(skill.id, agent.id, scopeKey);
            return (
              <AgentBookmark
                key={agent.id}
                agent={agent}
                skillName={skill.name}
                scopeName={scopeName}
                state={state}
                pending={pendingKeys.has(key)}
                onActivate={() => onBookmark(agent, state)}
              />
            );
          })
        )}
      </div>
    </li>
  );
}
