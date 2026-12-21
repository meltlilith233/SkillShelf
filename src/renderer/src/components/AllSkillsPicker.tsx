import { useEffect, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import type { ScopeKey } from '@shared/contracts';
import {
  activationKey,
  ALL_SCOPE,
  compareSkillNames,
  getBookmarkState,
  GLOBAL_SCOPE,
  isInPlaceNative,
  scopeLabel,
  targetableAgents,
} from '../lib/derive';
import { useRuntime } from '../hooks/useRuntime';
import { AgentBookmark } from './AgentBookmark';
import { Modal } from './Modal';

interface AllSkillsPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scopeKey: ScopeKey;
  scopeName: string;
}

/**
 * Lets a real scope enable any collected skill. The skill keeps living at its
 * owner's Home; enabling here only writes projections for the target scope.
 */
export function AllSkillsPicker({ open, onOpenChange, scopeKey, scopeName }: AllSkillsPickerProps) {
  const runtime = useRuntime();
  const { snapshot, pendingActivations, toggleBookmarkActivation } = runtime;
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (open) setQuery('');
  }, [open]);

  const allSkills = useMemo(() => [...snapshot.skills].sort(compareSkillNames), [snapshot]);
  const agents = useMemo(() => targetableAgents(snapshot), [snapshot]);
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? allSkills.filter((skill) => `${skill.name}\n${skill.description}`.toLowerCase().includes(needle))
    : allSkills;

  if (scopeKey === ALL_SCOPE) return null;

  const isGlobalTarget = scopeKey === GLOBAL_SCOPE;
  const targetLabel = isGlobalTarget ? '全局' : `「${scopeName}」`;

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      kicker={isGlobalTarget ? '全局作用域' : '工作区'}
      title="从全部技能启用"
      description={
        <>
          从技能库的全部技能里为{targetLabel}挑选。点击 Agent 书签即可只在{isGlobalTarget ? '全局' : '本项目'}启用；技能本体保留在原归属，停用只移除该范围的链接。原位技能首次启用到原位置以外的范围时会先确认并纳入受管库。
        </>
      }
      size="lg"
      className="shelf-picker"
    >
      <div className="shelf-picker__tools">
        <div className="search-field">
          <Search size={16} strokeWidth={1.8} aria-hidden="true" className="search-field__icon" />
          <input
            id="all-skills-picker-search"
            type="search"
            className="search-field__input"
            placeholder="搜索全部技能…"
            aria-label="搜索技能"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </div>

      {agents.length === 0 ? (
        <p className="insp-note">还没有可用的 Agent，暂时不能启用技能。</p>
      ) : allSkills.length === 0 ? (
        <p className="insp-note">技能库还没有收录任何技能。可以先添加远端来源或把技能放进本地目录。</p>
      ) : filtered.length === 0 ? (
        <p className="insp-note">没有找到匹配「{query.trim()}」的技能。</p>
      ) : (
        <ul className="shelf-picker__list" aria-label="全部技能">
          {filtered.map((skill) => {
            const ownedByWorkspace = skill.ownerScope !== GLOBAL_SCOPE;
            return (
              <li key={skill.id} className="shelf-picker__item">
                <div className="shelf-picker__main">
                  <span className="shelf-picker__headline">
                    <span className="shelf-picker__name">{skill.name}</span>
                    <span
                      className={`origin-tag ${ownedByWorkspace ? 'origin-tag--workspace' : 'origin-tag--local'}`}
                    >
                      {ownedByWorkspace ? `工作区 · ${scopeLabel(snapshot, skill.ownerScope)}` : '全局书库'}
                    </span>
                  </span>
                  <p className="shelf-picker__desc">{skill.description?.trim() || '未填写描述。'}</p>
                </div>
                <div className="skill-row__bookmarks" role="group" aria-label={`「${skill.name}」的 Agent 开关`}>
                  {agents.map((agent) => {
                    const state = getBookmarkState(snapshot, skill.id, agent.id, scopeKey);
                    const key = activationKey(skill.id, agent.id, scopeKey);
                    return (
                      <AgentBookmark
                        key={agent.id}
                        agent={agent}
                        skillName={skill.name}
                        scopeName={scopeName}
                        state={state}
                        pending={pendingActivations.has(key) || pendingActivations.has(`adopt:${skill.id}`)}
                        nativeOpensAdopt={scopeKey === skill.ownerScope && isInPlaceNative(skill, state.effective)}
                        onActivate={() => toggleBookmarkActivation(skill, agent, scopeKey)}
                      />
                    );
                  })}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Modal>
  );
}
