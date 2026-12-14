import type {
  ActivationHealth,
  ActivationView,
  AgentView,
  EffectiveCell,
  InboxIssue,
  IssueAction,
  IssueActionId,
  IssueSeverity,
  RefreshReceipt,
  ScopeKey,
  SkillView,
  Snapshot,
  SourceView,
  Workspace,
} from '@shared/contracts';
import {
  ATTENTION_SKILL_STATUSES,
  ISSUE_ACTION_FALLBACK,
  SEVERITY_GROUP_LABELS,
  SKILL_STATUS_FALLBACK,
} from './labels';

export const GLOBAL_SCOPE: ScopeKey = 'global';

/** Stable key for an in-flight (skill × agent × scope) activation request. */
export function activationKey(skillId: string, agentId: string, scopeKey: ScopeKey): string {
  return `${skillId}::${agentId}::${scopeKey}`;
}

/** Stable key for an in-flight inbox issue action. */
export function issueActionKey(issueId: string, action: IssueActionId): string {
  return `${issueId}::${action}`;
}

/* -------------------------------------------------------------------------- */
/* Agents & scopes                                                            */
/* -------------------------------------------------------------------------- */

/** Built-in agents are targetable only when detected; custom agents always are. */
export function isTargetable(agent: AgentView): boolean {
  return agent.detected || !agent.builtin;
}

export function targetableAgents(snapshot: Snapshot): AgentView[] {
  return snapshot.agents.filter(isTargetable);
}

/** Compact label for a bookmark tab. "Claude Code" → "Claude", "DSH" → "DSH". */
export function agentShortName(agent: AgentView): string {
  let short = agent.name.trim();
  if (agent.builtin) {
    const stripped = short.replace(/\s+(code|cli|ide|agent)$/i, '').trim();
    if (stripped) short = stripped;
  }
  return short.length > 12 ? `${short.slice(0, 11)}…` : short;
}

export function scopeLabel(snapshot: Pick<Snapshot, 'workspaces'>, scopeKey: ScopeKey): string {
  if (scopeKey === GLOBAL_SCOPE) return '全局';
  return snapshot.workspaces.find((workspace) => workspace.id === scopeKey)?.name ?? '未知工作区';
}

export interface ScopeOption {
  key: ScopeKey;
  label: string;
  isGlobal: boolean;
  workspace?: Workspace;
}

export function scopesOf(snapshot: Pick<Snapshot, 'workspaces'>): ScopeOption[] {
  return [
    { key: GLOBAL_SCOPE, label: '全局', isGlobal: true },
    ...snapshot.workspaces.map((workspace) => ({
      key: workspace.id,
      label: workspace.name,
      isGlobal: false,
      workspace,
    })),
  ];
}

/* -------------------------------------------------------------------------- */
/* Effective state & activation relations                                     */
/* -------------------------------------------------------------------------- */

export function getEffective(
  snapshot: Snapshot,
  skillId: string,
  agentId: string,
  scopeKey: ScopeKey,
): EffectiveCell | undefined {
  return snapshot.effective[skillId]?.[agentId]?.[scopeKey];
}

export function relationsFor(snapshot: Snapshot, skillId: string, agentId: string): ActivationView[] {
  return snapshot.activations.filter((rel) => rel.skillId === skillId && rel.agentId === agentId);
}

export function relationFor(
  snapshot: Snapshot,
  skillId: string,
  agentId: string,
  scopeKey: ScopeKey,
): ActivationView | undefined {
  return snapshot.activations.find(
    (rel) => rel.skillId === skillId && rel.agentId === agentId && rel.scopeKey === scopeKey,
  );
}

function effectiveOk(eff: EffectiveCell | undefined): boolean {
  return Boolean(eff && eff.visible && eff.status === 'available');
}

/** Readable explanation of what the filesystem actually says for one cell. */
export function describeEffective(eff: EffectiveCell | undefined): string {
  if (!eff) return '尚未计算这个作用域的有效状态。';
  const note = eff.note?.trim();

  switch (eff.status) {
    case 'available':
      if (note) return note;
      if (eff.via === 'global') return '由全局激活提供，已验证可见。';
      if (eff.via === 'workspace') return '由工作区激活提供，已验证可见。';
      if (eff.via === 'native') return 'Agent 目录中原已可见。';
      return '已验证可见。';
    case 'shadowed': {
      const by = eff.shadowedBy;
      if (note) {
        if (by?.displayPath && !note.includes(by.displayPath)) return `${note}（${by.displayPath}）`;
        return note;
      }
      if (by) {
        return `被更高优先级的同名目录覆盖：${by.displayPath}${by.occupantName ? `（占用者：${by.occupantName}）` : ''}。`;
      }
      return '被更高优先级的同名目录覆盖。';
    }
    case 'blocked': {
      if (note) {
        const winner = eff.winner;
        if (winner?.displayPath && !note.includes(winner.displayPath)) return `${note}（${winner.displayPath}）`;
        return note;
      }
      if (eff.winner) {
        return `目标位置被占用：${eff.winner.displayPath}${eff.winner.occupantName ? `（占用者：${eff.winner.occupantName}）` : ''}。`;
      }
      return '目标位置被占用，投影无法就位。';
    }
    case 'inconsistent':
      return note || '实际目录与激活记录不一致。';
    case 'not-visible':
      return note || '没有在 Agent 根目录中找到该技能的投影。';
    default:
      return note || '有效状态未知。';
  }
}

/** Short phrase for buttons and aria labels. */
function shortEffectiveProblem(eff: EffectiveCell | undefined): string {
  switch (eff?.status) {
    case 'shadowed':
      return '被更高优先级的同名目录遮蔽';
    case 'blocked':
      return '目标位置被占用';
    case 'inconsistent':
      return '实际目录与记录不一致';
    case 'not-visible':
      return '投影没有出现在 Agent 目录中';
    default:
      return '未按预期生效';
  }
}

function relationTargetsSummary(relation: ActivationView): string {
  const notReady = relation.targets.filter((target) => target.status !== 'active');
  if (notReady.length === 0) return '';
  return notReady
    .map((target) => `${target.displayPath}（${target.status === 'missing' ? '缺失' : '受阻'}）`)
    .join('；');
}

function relationDetail(relation: ActivationView): string {
  const message = relation.message?.trim();
  const targets = relationTargetsSummary(relation);
  if (message && targets && !message.includes(targets)) return `${message} ${targets}`;
  if (message) return message;
  if (targets) return `目标没有全部就位：${targets}`;
  if (relation.status === 'broken') return '激活记录还在，但 Agent 目录中的投影已经损坏或缺失。';
  if (relation.status === 'blocked') return '投影目标位置被其他文件占用，无法就位。';
  if (relation.status === 'partial') return '部分激活目标没有就位。';
  return '激活关系正常。';
}

/* -------------------------------------------------------------------------- */
/* Bookmark state (inventory)                                                 */
/* -------------------------------------------------------------------------- */

export type BookmarkKind = 'on' | 'inherited' | 'anomaly' | 'native' | 'blocked' | 'off';

export interface BookmarkState {
  kind: BookmarkKind;
  health?: ActivationHealth;
  relation?: ActivationView;
  effective?: EffectiveCell;
  /** `own` = relation in the current scope, `global` = inherited from global. */
  via?: 'own' | 'global';
  warning?: string;
}

/**
 * Bookmark state is never optimistic: it is derived from recorded relations
 * plus the filesystem-derived effective cell. A recorded active relation that
 * is not actually visible keeps its "on" relation state, but carries a warning.
 */
export function getBookmarkState(
  snapshot: Snapshot,
  skillId: string,
  agentId: string,
  scopeKey: ScopeKey,
): BookmarkState {
  const scopeRel = relationFor(snapshot, skillId, agentId, scopeKey);
  const eff = getEffective(snapshot, skillId, agentId, scopeKey);
  const ok = effectiveOk(eff);

  if (scopeRel) {
    if (scopeRel.status === 'broken' || scopeRel.status === 'blocked') {
      return { kind: 'anomaly', health: scopeRel.status, relation: scopeRel, effective: eff, via: 'own' };
    }
    if (scopeRel.status === 'partial') {
      return {
        kind: 'on',
        health: 'partial',
        relation: scopeRel,
        effective: eff,
        via: 'own',
        warning: ok ? relationDetail(scopeRel) : describeEffective(eff),
      };
    }
    return {
      kind: 'on',
      health: 'active',
      relation: scopeRel,
      effective: eff,
      via: 'own',
      warning: ok ? undefined : describeEffective(eff),
    };
  }

  if (scopeKey !== GLOBAL_SCOPE) {
    const globalRel = relationFor(snapshot, skillId, agentId, GLOBAL_SCOPE);
    if (globalRel) {
      if (globalRel.status === 'broken' || globalRel.status === 'blocked') {
        return {
          kind: 'anomaly',
          health: globalRel.status,
          relation: globalRel,
          effective: eff,
          via: 'global',
        };
      }
      if (globalRel.status === 'partial') {
        return {
          kind: 'inherited',
          health: 'partial',
          relation: globalRel,
          effective: eff,
          via: 'global',
          warning: ok ? relationDetail(globalRel) : describeEffective(eff),
        };
      }
      return {
        kind: 'inherited',
        health: 'active',
        relation: globalRel,
        effective: eff,
        via: 'global',
        warning: ok ? undefined : describeEffective(eff),
      };
    }
  }

  if (eff && eff.visible) {
    return {
      kind: 'native',
      effective: eff,
      warning: eff.status === 'available' ? undefined : describeEffective(eff),
    };
  }
  if (eff && eff.status !== 'available' && eff.status !== 'not-visible') {
    return { kind: 'blocked', effective: eff };
  }
  return { kind: 'off', effective: eff };
}

/* -------------------------------------------------------------------------- */
/* Effective matrix (inspector)                                               */
/* -------------------------------------------------------------------------- */

export type MatrixVisual =
  | 'active'
  | 'partial'
  | 'warning'
  | 'anomaly'
  | 'inherited'
  | 'inherited-warning'
  | 'native'
  | 'blocked'
  | 'off';

export type MatrixClick = 'enable' | 'disable' | 'jump-global' | 'focus-attention' | 'native-info';

export interface MatrixCellState {
  visual: MatrixVisual;
  click: MatrixClick;
  relation?: ActivationView;
  effective?: EffectiveCell;
  health?: ActivationHealth;
  via?: 'own' | 'global';
  attentionId?: string;
  ariaLabel: string;
  tooltip: string;
}

const sanitizeId = (value: string): string => value.replace(/[^a-zA-Z0-9_-]/g, '_');

export function attentionDomId(agentId: string, scopeKey: ScopeKey): string {
  return `attention-${sanitizeId(agentId)}-${sanitizeId(scopeKey)}`;
}

export function getMatrixCellState(
  snapshot: Snapshot,
  skillId: string,
  agent: AgentView,
  scopeKey: ScopeKey,
): MatrixCellState {
  const label = scopeLabel(snapshot, scopeKey);
  const rel = relationFor(snapshot, skillId, agent.id, scopeKey);
  const eff = getEffective(snapshot, skillId, agent.id, scopeKey);
  const ok = effectiveOk(eff);
  const attId = attentionDomId(agent.id, scopeKey);

  if (rel) {
    if (rel.status === 'broken' || rel.status === 'blocked') {
      const what = rel.status === 'broken' ? '投影损坏' : '投影被阻塞';
      return {
        visual: 'anomaly',
        click: 'focus-attention',
        relation: rel,
        effective: eff,
        health: rel.status,
        via: 'own',
        attentionId: attId,
        ariaLabel: `${agent.name} · ${label}：${what}，查看处理方式`,
        tooltip: `${what}：${relationDetail(rel)} 点击查看下方处理项。`,
      };
    }
    if (rel.status === 'partial') {
      return {
        visual: 'partial',
        click: 'disable',
        relation: rel,
        effective: eff,
        health: rel.status,
        via: 'own',
        attentionId: attId,
        ariaLabel: `${agent.name} · ${label}：已启用，但仅部分生效。点击停用并移除记录`,
        tooltip: `仅部分生效：${relationDetail(rel)} 点击停用并移除记录。`,
      };
    }
    if (ok) {
      return {
        visual: 'active',
        click: 'disable',
        relation: rel,
        effective: eff,
        health: 'active',
        via: 'own',
        ariaLabel: `${agent.name} · ${label}：已启用，已验证生效。点击停用`,
        tooltip: `已启用并验证可见${eff?.note ? `：${eff.note}` : '。'} 点击停用。`,
      };
    }
    return {
      visual: eff?.status === 'blocked' ? 'blocked' : 'warning',
      click: 'disable',
      relation: rel,
      effective: eff,
      health: rel.status,
      via: 'own',
      attentionId: attId,
      ariaLabel: `${agent.name} · ${label}：已记录启用，但${shortEffectiveProblem(eff)}。点击停用并移除记录`,
      tooltip: `已记录启用，但${shortEffectiveProblem(eff)}：${describeEffective(eff)} 点击停用并移除记录，或查看下方处理项。`,
    };
  }

  if (scopeKey !== GLOBAL_SCOPE) {
    const globalRel = relationFor(snapshot, skillId, agent.id, GLOBAL_SCOPE);
    if (globalRel) {
      if (globalRel.status === 'broken' || globalRel.status === 'blocked') {
        const what = globalRel.status === 'broken' ? '投影损坏' : '投影被阻塞';
        return {
          visual: 'anomaly',
          click: 'focus-attention',
          relation: globalRel,
          effective: eff,
          health: globalRel.status,
          via: 'global',
          attentionId: attentionDomId(agent.id, GLOBAL_SCOPE),
          ariaLabel: `${agent.name} · ${label}：全局激活${what}，查看处理方式`,
          tooltip: `全局激活${what}：${relationDetail(globalRel)} 点击查看全局处理项。`,
        };
      }
      if (globalRel.status === 'partial') {
        return {
          visual: 'inherited-warning',
          click: 'jump-global',
          relation: globalRel,
          effective: eff,
          health: 'partial',
          via: 'global',
          attentionId: attentionDomId(agent.id, GLOBAL_SCOPE),
          ariaLabel: `${agent.name} · ${label}：继承全局启用，但全局记录仅部分生效。点击前往全局作用域`,
          tooltip: `继承自全局启用，但全局记录仅部分生效：${relationDetail(globalRel)} 全局启用不能在这里单独停用；点击切到全局作用域。`,
        };
      }
      if (ok) {
        return {
          visual: 'inherited',
          click: 'jump-global',
          relation: globalRel,
          effective: eff,
          health: 'active',
          via: 'global',
          ariaLabel: `${agent.name} · ${label}：继承全局启用，已验证生效。点击前往全局作用域`,
          tooltip: '继承自全局启用。全局启用覆盖所有工作区，不能在这里单独停用；点击切到全局作用域。',
        };
      }
      return {
        visual: 'inherited-warning',
        click: 'jump-global',
        relation: globalRel,
        effective: eff,
        health: 'active',
        via: 'global',
        attentionId: attId,
        ariaLabel: `${agent.name} · ${label}：继承全局启用，但在此工作区${shortEffectiveProblem(eff)}。点击前往全局作用域`,
        tooltip: `继承自全局启用，但在此工作区${shortEffectiveProblem(eff)}：${describeEffective(eff)} 全局启用不能在这里单独停用；点击切到全局作用域。`,
      };
    }
  }

  if (eff && eff.visible) {
    const path = eff.winner?.displayPath ?? eff.shadowedBy?.displayPath;
    return {
      visual: 'native',
      click: 'native-info',
      effective: eff,
      via: 'own',
      ariaLabel: `${agent.name} · ${label}：原生可见，尚无 SkillShelf 激活记录。查看说明`,
      tooltip: `Agent 目录中原已可见${path ? `（${path}）` : ''}，尚无 SkillShelf 激活记录。点击查看说明。`,
    };
  }
  if (eff && eff.status !== 'available' && eff.status !== 'not-visible') {
    return {
      visual: eff.status === 'blocked' ? 'blocked' : 'warning',
      click: 'focus-attention',
      effective: eff,
      via: 'own',
      attentionId: attId,
      ariaLabel: `${agent.name} · ${label}：${shortEffectiveProblem(eff)}。查看说明`,
      tooltip: `${shortEffectiveProblem(eff)}：${describeEffective(eff)} 点击查看下方说明。`,
    };
  }
  return {
    visual: 'off',
    click: 'enable',
    effective: eff,
    ariaLabel: `${agent.name} · ${label}：未启用。点击启用`,
    tooltip: `未启用。点击为 ${agent.name} 在「${label}」启用。`,
  };
}

/* -------------------------------------------------------------------------- */
/* Attention list (inspector)                                                 */
/* -------------------------------------------------------------------------- */

export type AttentionActionId = 'retry' | 'remove' | 'goto-global' | 'go-issue';

export interface AttentionAction {
  id: AttentionActionId;
  label: string;
  issueId?: string;
}

export interface AttentionItem {
  id: string;
  tone: 'warning' | 'danger';
  title: string;
  detail: string;
  actions: AttentionAction[];
  /** Scope whose relation should be retried / removed. */
  relationScopeKey: ScopeKey;
  hasRelation: boolean;
  inheritedFromGlobal?: boolean;
  agentId: string;
  scopeKey: ScopeKey;
}

function findIssueForContext(
  snapshot: Snapshot,
  skill: SkillView | undefined,
  agentId: string,
  scopeKey: ScopeKey,
): InboxIssue | null {
  if (!skill) return null;
  const open = snapshot.inbox.issues.filter((issue) => issue.status === 'open');
  const relevant = open.filter(
    (issue) =>
      issue.skillId === skill.id ||
      (!issue.skillId && Boolean(issue.skillName) && issue.skillName === skill.name),
  );
  const exact = relevant.find(
    (issue) => (issue.agentId === agentId || !issue.agentId) && (issue.scopeKey === scopeKey || !issue.scopeKey),
  );
  if (exact) return exact;
  return relevant.find((issue) => issue.kind === 'activation-broken' || issue.kind === 'activation-blocked') ?? null;
}

/**
 * Everything about one skill that deserves a decision, derived from recorded
 * relations and effective cells. Never invents an issue action: an open inbox
 * issue is linked only when one actually matches.
 */
export function collectAttentions(snapshot: Snapshot, skillId: string): AttentionItem[] {
  const skill = snapshot.skills.find((item) => item.id === skillId);
  const agents = targetableAgents(snapshot);
  const workspaceIds = snapshot.workspaces.map((workspace) => workspace.id);
  const items: AttentionItem[] = [];

  const push = (item: AttentionItem): void => {
    items.push(item);
  };

  const relActions = (
    agent: AgentView,
    scopeKey: ScopeKey,
  ): AttentionAction[] => {
    const issue = findIssueForContext(snapshot, skill, agent.id, scopeKey);
    const actions: AttentionAction[] = [
      { id: 'retry', label: '重试投影' },
      { id: 'remove', label: '移除记录' },
    ];
    if (issue) actions.push({ id: 'go-issue', label: '去处理', issueId: issue.id });
    return actions;
  };

  const issueAction = (agent: AgentView, scopeKey: ScopeKey): AttentionAction[] => {
    const issue = findIssueForContext(snapshot, skill, agent.id, scopeKey);
    return issue ? [{ id: 'go-issue', label: '去处理', issueId: issue.id }] : [];
  };

  for (const agent of agents) {
    for (const scopeKey of [GLOBAL_SCOPE, ...workspaceIds]) {
      const label = scopeLabel(snapshot, scopeKey);
      const prefix = `${agent.name} · ${label}`;
      const rel = relationFor(snapshot, skillId, agent.id, scopeKey);
      const eff = getEffective(snapshot, skillId, agent.id, scopeKey);
      const ok = effectiveOk(eff);
      const id = attentionDomId(agent.id, scopeKey);

      if (rel) {
        if (rel.status === 'broken' || rel.status === 'blocked') {
          push({
            id,
            tone: rel.status === 'blocked' ? 'warning' : 'danger',
            title: `${prefix}：${rel.status === 'broken' ? '投影损坏' : '投影被阻塞'}`,
            detail: relationDetail(rel),
            actions: relActions(agent, scopeKey),
            relationScopeKey: scopeKey,
            hasRelation: true,
            agentId: agent.id,
            scopeKey,
          });
          continue;
        }
        if (rel.status === 'partial') {
          push({
            id,
            tone: 'warning',
            title: `${prefix}：仅部分生效`,
            detail: relationDetail(rel),
            actions: relActions(agent, scopeKey),
            relationScopeKey: scopeKey,
            hasRelation: true,
            agentId: agent.id,
            scopeKey,
          });
          continue;
        }
        if (!ok) {
          push({
            id,
            tone: 'warning',
            title: `${prefix}：已记录启用，但未按预期生效`,
            detail: describeEffective(eff),
            actions: relActions(agent, scopeKey),
            relationScopeKey: scopeKey,
            hasRelation: true,
            agentId: agent.id,
            scopeKey,
          });
        }
        continue;
      }

      if (scopeKey !== GLOBAL_SCOPE) {
        const globalRel = relationFor(snapshot, skillId, agent.id, GLOBAL_SCOPE);
        if (globalRel) {
          if (globalRel.status === 'broken' || globalRel.status === 'blocked') {
            // Covered by the global item with the same agent; workspace cells link to it.
            continue;
          }
          if (!ok) {
            const actions: AttentionAction[] = [
              { id: 'retry', label: '重试全局投影' },
              { id: 'goto-global', label: '前往全局' },
            ];
            const issue = findIssueForContext(snapshot, skill, agent.id, GLOBAL_SCOPE);
            if (issue) actions.push({ id: 'go-issue', label: '去处理', issueId: issue.id });
            push({
              id,
              tone: 'warning',
              title: `${prefix}：全局启用未在此工作区生效`,
              detail: describeEffective(eff),
              actions,
              relationScopeKey: GLOBAL_SCOPE,
              hasRelation: true,
              inheritedFromGlobal: true,
              agentId: agent.id,
              scopeKey,
            });
          }
          continue;
        }
      }

      if (eff && eff.visible) {
        // Native visibility has no activation record; it is explained by the matrix, not treated as an anomaly.
        continue;
      }
      if (eff && eff.status !== 'available' && eff.status !== 'not-visible') {
        push({
          id,
          tone: 'warning',
          title: `${prefix}：${shortEffectiveProblem(eff)}`,
          detail: describeEffective(eff),
          actions: issueAction(agent, scopeKey),
          relationScopeKey: scopeKey,
          hasRelation: false,
          agentId: agent.id,
          scopeKey,
        });
      }
    }
  }

  return items;
}

/* -------------------------------------------------------------------------- */
/* Inventory summaries                                                        */
/* -------------------------------------------------------------------------- */

export interface SkillScopeSummary {
  enabled: boolean;
  attention: boolean;
  attentionReasons: string[];
  enabledAgentIds: string[];
}

export function summarizeSkillScope(
  snapshot: Snapshot,
  skill: SkillView,
  scopeKey: ScopeKey,
  agents: AgentView[],
): SkillScopeSummary {
  let enabled = false;
  let attention = false;
  const attentionReasons: string[] = [];
  const enabledAgentIds: string[] = [];

  for (const agent of agents) {
    const bookmark = getBookmarkState(snapshot, skill.id, agent.id, scopeKey);
    const short = agentShortName(agent);
    if (bookmark.kind === 'on' || bookmark.kind === 'inherited') {
      enabled = true;
      enabledAgentIds.push(agent.id);
    }
    if (bookmark.kind === 'anomaly') {
      attention = true;
      attentionReasons.push(`${short} ${bookmark.health === 'blocked' ? '被阻塞' : '投影异常'}`);
    } else if (bookmark.kind === 'blocked') {
      attention = true;
      attentionReasons.push(`${short} 目标被占用`);
    } else if ((bookmark.kind === 'on' || bookmark.kind === 'inherited') && (bookmark.health === 'partial' || bookmark.warning)) {
      attention = true;
      attentionReasons.push(`${short} 未完全生效`);
    } else if (bookmark.kind === 'native' && bookmark.warning) {
      attention = true;
      attentionReasons.push(`${short} 可见但需确认`);
    }
  }

  if (ATTENTION_SKILL_STATUSES.has(skill.status)) attention = true;
  if (
    snapshot.inbox.issues.some(
      (issue) =>
        issue.status === 'open' &&
        (!issue.scopeKey || issue.scopeKey === scopeKey || issue.scopeKey === GLOBAL_SCOPE) &&
        (issue.skillId === skill.id ||
          (!issue.skillId && Boolean(issue.skillName) && issue.skillName === skill.name)),
    )
  ) {
    attention = true;
  }

  return { enabled, attention, attentionReasons, enabledAgentIds };
}

export function compareSkillNames(a: SkillView, b: SkillView): number {
  return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
}

/** Attention first while browsing "全部"; alphabetical otherwise. */
export function sortSkills(skills: SkillView[], attentionIds: ReadonlySet<string>): SkillView[] {
  return [...skills].sort((a, b) => {
    const aAttention = attentionIds.has(a.id) ? 0 : 1;
    const bAttention = attentionIds.has(b.id) ? 0 : 1;
    if (aAttention !== bAttention) return aAttention - bAttention;
    return compareSkillNames(a, b);
  });
}

export function skillStatusLabel(skill: SkillView): string {
  return skill.statusLabel?.trim() || SKILL_STATUS_FALLBACK[skill.status] || skill.status;
}

export function skillInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '·';
  const first = trimmed[0];
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

/* -------------------------------------------------------------------------- */
/* Inbox, receipts & sources                                                  */
/* -------------------------------------------------------------------------- */

export function openIssues(snapshot: Snapshot): InboxIssue[] {
  return snapshot.inbox.issues.filter((issue) => issue.status === 'open');
}

export function issueActionLabel(action: IssueAction): string {
  // The backend already marks dialog-opening actions with a trailing ellipsis
  // (for example "采用上游…"). Strip it here so the callers that add their own
  // ellipsis never render "采用上游……".
  return (action.label?.trim() || ISSUE_ACTION_FALLBACK[action.id] || action.id).replace(/\s*(?:…|\.{3})$/, '');
}

const SEVERITY_RANK: Record<IssueSeverity, number> = { error: 0, warning: 1, info: 2 };

export function sortIssues(issues: InboxIssue[]): InboxIssue[] {
  return [...issues].sort((a, b) => {
    const rank = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (rank !== 0) return rank;
    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  });
}

export interface IssueGroup {
  severity: IssueSeverity;
  label: string;
  issues: InboxIssue[];
}

export function groupIssues(issues: InboxIssue[]): IssueGroup[] {
  const sorted = sortIssues(issues);
  const groups: IssueGroup[] = [];
  for (const severity of ['error', 'warning', 'info'] as IssueSeverity[]) {
    const items = sorted.filter((issue) => issue.severity === severity);
    if (items.length > 0) {
      groups.push({ severity, label: SEVERITY_GROUP_LABELS[severity], issues: items });
    }
  }
  return groups;
}

export function sortedReceipts(snapshot: Snapshot): RefreshReceipt[] {
  return [...snapshot.inbox.receipts].sort(
    (a, b) => new Date(b.finishedAt).getTime() - new Date(a.finishedAt).getTime(),
  );
}

/** Open issues that explain a skill's own source lifecycle (not its projections). */
export function sourceIssuesForSkill(snapshot: Snapshot, skill: SkillView): InboxIssue[] {
  return sortIssues(
    snapshot.inbox.issues.filter(
      (issue) =>
        issue.status === 'open' &&
        !issue.kind.startsWith('activation-') &&
        (issue.skillId === skill.id ||
          (!issue.skillId && Boolean(issue.skillName) && issue.skillName === skill.name)),
    ),
  );
}

export function sourceForSkill(snapshot: Snapshot, skill: SkillView): SourceView | undefined {
  if (!skill.remote) return undefined;
  return snapshot.sources.find((source) => source.id === skill.remote?.sourceId);
}

/** Skills that would lose local edits if a source were force-removed. */
export function sourceLocalChangeSkills(snapshot: Snapshot, source: SourceView): SkillView[] {
  return snapshot.skills.filter(
    (skill) =>
      skill.origin === 'remote' &&
      skill.remote?.sourceId === source.id &&
      (skill.status === 'drifted' || skill.status === 'conflict' || skill.status === 'local-retained'),
  );
}

export function sourceInstalledSkills(snapshot: Snapshot, source: SourceView): SkillView[] {
  return snapshot.skills.filter(
    (skill) => skill.origin === 'remote' && skill.remote?.sourceId === source.id,
  );
}
