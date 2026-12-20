import { Bookmark, TriangleAlert } from 'lucide-react';
import type { AgentView } from '@shared/contracts';
import { cn } from '../lib/cn';
import type { BookmarkState } from '../lib/derive';
import { agentShortName } from '../lib/derive';
import { Tip } from './Tooltip';
import { Spinner } from './ui';

interface AgentBookmarkProps {
  agent: AgentView;
  skillName: string;
  scopeName: string;
  state: BookmarkState;
  pending: boolean;
  /** Clicking opens the adopt-stop confirmation instead of the inspector. */
  nativeOpensAdopt: boolean;
  onActivate: () => void;
}

/**
 * Bookmark-shaped Agent switch. Its look is derived only from the recorded
 * relation + effective state: on (ink green), partial (amber), inherited
 * ("全局" tag), anomaly (amber warning), native-visible, or off (dashed).
 */
export function AgentBookmark({
  agent,
  skillName,
  scopeName,
  state,
  pending,
  nativeOpensAdopt,
  onActivate,
}: AgentBookmarkProps) {
  const short = agentShortName(agent);
  const toggleable = state.kind === 'on' || state.kind === 'off';
  const warning = state.kind === 'anomaly' || state.kind === 'blocked' || Boolean(state.warning);

  let variant: string;
  switch (state.kind) {
    case 'on':
      variant = state.health === 'partial' || state.warning ? 'partial' : 'on';
      break;
    case 'inherited':
      variant = state.warning || state.health === 'partial' ? 'inherited-warning' : 'inherited';
      break;
    default:
      variant = state.kind;
  }

  let actionLabel: string;
  let tooltip: string;
  switch (state.kind) {
    case 'on':
      actionLabel = state.warning ? '已启用，但未完全生效。点击停用' : '已启用并验证生效。点击停用';
      tooltip = state.warning
        ? `${short}：已在「${scopeName}」启用，但未完全生效。${state.warning} 点击停用并移除记录。`
        : `${short}：已在「${scopeName}」启用，并已验证生效。点击停用。`;
      break;
    case 'inherited':
      actionLabel = state.warning
        ? '继承全局启用，但在此作用域未完全生效。点击改为在此作用域启用'
        : '继承全局启用。点击改为在此作用域启用';
      tooltip = state.warning
        ? `继承自全局启用，但未完全生效：${state.warning} 点击会先确认，然后停用全局的该 Agent 并改为在「${scopeName}」启用。`
        : `继承自全局启用。同一 Agent 不能同时在全局和工作区启用；点击会先确认，然后停用全局的该 Agent 并改为在「${scopeName}」启用。`;
      break;
    case 'anomaly':
      actionLabel = `激活异常（${state.health === 'blocked' ? '被阻塞' : '投影损坏'}）。打开详情查看`;
      tooltip = `${short}：${state.health === 'blocked' ? '激活被阻塞' : '投影损坏'}${
        state.relation?.message ? ` — ${state.relation.message}` : ''
      }。点击打开详情，查看处理方式。`;
      break;
    case 'native': {
      const path = state.effective?.winner?.displayPath ?? state.effective?.shadowedBy?.displayPath;
      if (state.effective?.via === 'agent-copy') {
        actionLabel = `${short} 自带同名技能，可直接使用。打开详情查看`;
        tooltip = `${short}：项目里已有同名技能，${short} 会直接读取它${path ? `（${path}）` : ''}，无需启用。点击打开详情查看说明。`;
      } else if (nativeOpensAdopt) {
        actionLabel = '原位可见，点击停用并纳入管理';
        tooltip = `${short}：在 Agent 目录中原本就可见，尚无 SkillShelf 激活记录。点击会先确认，把本体纳入受管库并停用 ${short} 对此技能的原位可见。`;
      } else {
        actionLabel = '原位可见，尚无激活记录。打开详情查看';
        tooltip = `${short}：在 Agent 目录中原已可见，尚无 SkillShelf 激活记录。点击打开详情查看。`;
      }
      break;
    }
    case 'blocked': {
      const status = state.effective?.status;
      const path = state.effective?.winner?.displayPath ?? state.effective?.shadowedBy?.displayPath;
      if (status === 'shadowed') {
        actionLabel = '同名技能优先，书库副本未生效。打开详情查看';
        tooltip = `${short}：${short} 会先读取自己的同名技能${path ? `（${path}）` : ''}，SkillShelf 里的 ${skillName} 在 ${short} 不生效。点击打开详情查看说明。`;
      } else if (status === 'inconsistent') {
        actionLabel = '启用链接失效。打开详情查看';
        tooltip = `${short}：已记录的启用链接缺失或被替换。点击打开详情查看说明。`;
      } else {
        actionLabel = '目标位置被占用。打开详情查看';
        tooltip = `${short}：目标位置被占用，投影无法就位。点击打开详情查看说明。`;
      }
      break;
    }
    default:
      actionLabel = `未启用。点击在「${scopeName}」启用`;
      tooltip = `${short}：未在「${scopeName}」启用。点击直接启用，操作可撤销。`;
  }

  const ariaLabel = `${short} · ${skillName}：${actionLabel}`;
  const showGlobalTag = state.kind === 'inherited' || ((state.kind === 'anomaly' || state.kind === 'blocked') && state.via === 'global');
  const showNativeTag = state.kind === 'native';
  const fillIcon = state.kind === 'on' || state.kind === 'inherited';

  return (
    <Tip
      content={
        <span>
          {tooltip}
          {state.kind === 'native' &&
          state.effective?.via !== 'agent-copy' &&
          state.effective?.winner?.displayPath ? (
            <>
              <br />
              <span className="tip__muted">{state.effective.winner.displayPath}</span>
            </>
          ) : null}
        </span>
      }
    >
      <button
        type="button"
        className={cn('bookmark', `bookmark--${variant}`, pending && 'is-pending')}
        aria-label={ariaLabel}
        aria-pressed={toggleable ? state.kind === 'on' : undefined}
        aria-busy={pending || undefined}
        disabled={pending}
        onClick={onActivate}
      >
        {pending ? (
          <Spinner size={11} className="bookmark__spinner" />
        ) : (
          <Bookmark
            size={12.5}
            strokeWidth={1.7}
            fill={fillIcon ? 'currentColor' : 'none'}
            aria-hidden="true"
            className="bookmark__glyph"
          />
        )}
        <span className="bookmark__label">{short}</span>
        {showGlobalTag ? <span className="bookmark__scope">全局</span> : null}
        {showNativeTag ? (
          <span
            className={cn(
              'bookmark__scope',
              state.effective?.via === 'agent-copy' ? 'bookmark__scope--copy' : 'bookmark__scope--native',
            )}
          >
            {state.effective?.via === 'agent-copy' ? '自带' : '原生'}
          </span>
        ) : null}
        {warning ? <TriangleAlert size={11} strokeWidth={2} aria-hidden="true" className="bookmark__warn" /> : null}
      </button>
    </Tip>
  );
}
