import { useEffect, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { toast } from 'sonner';
import type { AgentView, SkillView } from '@shared/contracts';
import { activationKey, compareSkillNames, getBookmarkState, ownedSkillsForScope, targetableAgents, type BookmarkState } from '../lib/derive';
import { useRuntime } from '../hooks/useRuntime';
import { AgentBookmark } from './AgentBookmark';
import { Modal } from './Modal';

interface GlobalShelfPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string | null;
  workspaceName: string;
}

/**
 * Lets a workspace borrow skills from the global shelf. The global skill keeps
 * living in the global shelf; enabling here only writes project-level links.
 */
export function GlobalShelfPicker({ open, onOpenChange, workspaceId, workspaceName }: GlobalShelfPickerProps) {
  const runtime = useRuntime();
  const { snapshot, setActivation, pendingActivations, setScope, openSkill } = runtime;
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (open) setQuery('');
  }, [open]);

  const globalSkills = useMemo(
    () => ownedSkillsForScope(snapshot, 'global').sort(compareSkillNames),
    [snapshot],
  );
  const agents = useMemo(() => targetableAgents(snapshot), [snapshot]);
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? globalSkills.filter((skill) => `${skill.name}\n${skill.description}`.toLowerCase().includes(needle))
    : globalSkills;

  if (!workspaceId) return null;

  const handleBookmark = (skill: SkillView, agent: AgentView, state: BookmarkState): void => {
    if (state.kind === 'off') {
      void setActivation({ skillId: skill.id, agentId: agent.id, scopeKey: workspaceId, enabled: true });
      return;
    }
    if (state.kind === 'on') {
      void setActivation({ skillId: skill.id, agentId: agent.id, scopeKey: workspaceId, enabled: false });
      return;
    }
    if (state.kind === 'inherited') {
      onOpenChange(false);
      setScope('global');
      toast('已切到全局作用域', {
        description: `「${skill.name}」已为 ${agent.name} 全局启用，覆盖所有工作区。`,
      });
      return;
    }
    onOpenChange(false);
    openSkill(skill.id);
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      kicker="工作区"
      title="从全局书库启用"
      description={
        <>
          为「{workspaceName}」选择全局书库里的技能。点击 Agent 书签即可只为本项目启用；技能本体仍保存在全局书库，停用只移除项目里的链接。
        </>
      }
      size="lg"
      className="shelf-picker"
    >
      <div className="shelf-picker__tools">
        <div className="search-field">
          <Search size={16} strokeWidth={1.8} aria-hidden="true" className="search-field__icon" />
          <input
            id="global-shelf-picker-search"
            type="search"
            className="search-field__input"
            placeholder="搜索全局书库里的技能…"
            aria-label="搜索全局书库技能"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </div>

      {agents.length === 0 ? (
        <p className="insp-note">还没有可用的 Agent，暂时不能启用技能。</p>
      ) : globalSkills.length === 0 ? (
        <p className="insp-note">全局书库还没有技能。可以先在全局作用域添加远端来源或本地技能。</p>
      ) : filtered.length === 0 ? (
        <p className="insp-note">没有找到匹配「{query.trim()}」的全局技能。</p>
      ) : (
        <ul className="shelf-picker__list" aria-label="全局书库技能">
          {filtered.map((skill) => (
            <li key={skill.id} className="shelf-picker__item">
              <div className="shelf-picker__main">
                <span className="shelf-picker__headline">
                  <span className="shelf-picker__name">{skill.name}</span>
                  <span className="origin-tag origin-tag--local">全局书库</span>
                </span>
                <p className="shelf-picker__desc">{skill.description?.trim() || '未填写描述。'}</p>
              </div>
              <div className="skill-row__bookmarks" role="group" aria-label={`「${skill.name}」的 Agent 启用开关`}>
                {agents.map((agent) => {
                  const state = getBookmarkState(snapshot, skill.id, agent.id, workspaceId);
                  const key = activationKey(skill.id, agent.id, workspaceId);
                  return (
                    <AgentBookmark
                      key={agent.id}
                      agent={agent}
                      skillName={skill.name}
                      scopeName={workspaceName}
                      state={state}
                      pending={pendingActivations.has(key)}
                      onActivate={() => handleBookmark(skill, agent, state)}
                    />
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
