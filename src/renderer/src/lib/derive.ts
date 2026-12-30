import type {
  ActivationHealth,
  ActivationView,
  AgentView,
  EffectiveCell,
  Issue,
  IssueActionId,
  IssueSeverity,
  ScopeKey,
  SkillView,
  Snapshot,
  SourceView,
  Workspace,
} from '@shared/contracts';
import {
  GLOBAL_SCOPE,
  effectiveCell as getEffective,
  isInPlaceNative,
  shelfSkillsForScope,
} from '@shared/skill-rules';
import {
  ATTENTION_SKILL_STATUSES,
  SKILL_STATUS_FALLBACK,
} from './labels';

export {
  GLOBAL_SCOPE,
  adoptEnableImpact,
  conflictingRelationsFor,
  copyForEffective,
  effectiveCell as getEffective,
  isInPlaceNative,
  nativeStopImpact,
  readersForCopy,
  shelfSkillsForScope,
} from '@shared/skill-rules';

/** Inventory view that lists every collected skill, enabled or not. Never a real activation scope. */
export const ALL_SCOPE: ScopeKey = 'all';

/** Stable key for an in-flight (skill × agent × scope) activation request. */
export function activationKey(skillId: string, agentId: string, scopeKey: ScopeKey): string {
  return `${skillId}::${agentId}::${scopeKey}`;
}

/** Stable key for an in-flight issue action. */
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

/** Skills a view lists: every collected skill in 全部, the scope shelf in a scope view. */
export function skillsForView(snapshot: Snapshot, scopeKey: ScopeKey): SkillView[] {
  return scopeKey === ALL_SCOPE ? snapshot.skills : shelfSkillsForScope(snapshot, scopeKey);
}

/* -------------------------------------------------------------------------- */
/* Effective state & activation relations                                     */
/* -------------------------------------------------------------------------- */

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
        return `已有另一份同名技能会优先生效：${by.displayPath}${by.occupantName ? `（${by.occupantName}）` : ''}。`;
      }
      return '已有另一份同名技能会优先生效。';
    }
    case 'blocked': {
      if (note) {
        const winner = eff.winner;
        if (winner?.displayPath && !note.includes(winner.displayPath)) return `${note}（${winner.displayPath}）`;
        return note;
      }
      if (eff.winner) {
        return `同名位置已被占用：${eff.winner.displayPath}${eff.winner.occupantName ? `（${eff.winner.occupantName}）` : ''}。`;
      }
      return '同名位置已被占用，无法启用。';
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
      return '同名技能会先被读取';
    case 'blocked':
      return '启用位置被占用';
    case 'inconsistent':
      return '启用链接缺失或被替换';
    case 'not-visible':
      return 'Agent 目录里还没有启用链接';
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
  | 'off'
  | 'unavailable';

export type MatrixClick =
  | 'enable'
  | 'disable'
  | 'move'
  | 'info'
  | 'native-info'
  | 'convert-native'
  | 'unavailable';

export interface MatrixCellState {
  visual: MatrixVisual;
  click: MatrixClick;
  relation?: ActivationView;
  effective?: EffectiveCell;
  health?: ActivationHealth;
  via?: 'own' | 'global';
  ariaLabel: string;
  tooltip: string;
}

export function getMatrixCellState(
  snapshot: Snapshot,
  skillId: string,
  agent: AgentView,
  scopeKey: ScopeKey,
): MatrixCellState {
  const label = scopeLabel(snapshot, scopeKey);
  const skill = snapshot.skills.find((item) => item.id === skillId);
  const rel = relationFor(snapshot, skillId, agent.id, scopeKey);
  const eff = getEffective(snapshot, skillId, agent.id, scopeKey);
  const ok = effectiveOk(eff);

  if (rel) {
    if (rel.status === 'broken' || rel.status === 'blocked') {
      const what = rel.status === 'broken' ? '投影损坏' : '投影被阻塞';
      return {
        visual: 'anomaly',
        click: 'info',
        relation: rel,
        effective: eff,
        health: rel.status,
        via: 'own',
          ariaLabel: `${agent.name} · ${label}：${what}，查看处理方式`,
        tooltip: `${what}：${relationDetail(rel)} 点击查看说明。`,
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
      ariaLabel: `${agent.name} · ${label}：已记录启用，但${shortEffectiveProblem(eff)}。点击停用并移除记录`,
      tooltip: `已记录启用，但${shortEffectiveProblem(eff)}：${describeEffective(eff)} 点击停用并移除记录。`,
    };
  }

  if (scopeKey !== GLOBAL_SCOPE) {
    const globalRel = relationFor(snapshot, skillId, agent.id, GLOBAL_SCOPE);
    if (globalRel) {
      const broken = globalRel.status === 'broken' || globalRel.status === 'blocked';
      const what = globalRel.status === 'broken' ? '投影损坏' : '投影被阻塞';
      const stateText = broken
        ? `全局激活${what}`
        : globalRel.status === 'partial'
          ? '继承全局启用，但全局记录仅部分生效'
          : ok
            ? '继承全局启用'
            : `继承全局启用，但在此工作区${shortEffectiveProblem(eff)}`;
      const detail = broken
        ? relationDetail(globalRel)
        : globalRel.status === 'partial'
          ? relationDetail(globalRel)
          : ok
            ? globalRel.message?.trim() ?? ''
            : describeEffective(eff);
      return {
        visual: broken ? 'anomaly' : globalRel.status === 'partial' || !ok ? 'inherited-warning' : 'inherited',
        click: 'move',
        relation: globalRel,
        effective: eff,
        health: globalRel.status,
        via: 'global',
        ariaLabel: `${agent.name} · ${label}：${stateText}。点击改为仅在「${label}」启用`,
        tooltip: `${stateText}${detail ? `：${detail}` : ''} 同一 Agent 不能同时在全局和工作区启用；点击会先确认，然后停用全局的该 Agent 并改为在「${label}」启用。`,
      };
    }
  }

  if (eff && eff.visible) {
    const path = eff.winner?.displayPath ?? eff.shadowedBy?.displayPath;
    const canAdopt = Boolean(skill && isInPlaceNative(skill, eff) && scopeKey === skill.ownerScope);
    if (canAdopt) {
      return {
        visual: 'native',
        click: 'convert-native',
        effective: eff,
        via: 'own',
        ariaLabel: `${agent.name} · ${label}：原生可见。点击停用（需先托管本体）`,
        tooltip: `${agent.name} 直接读取目录${path ? `（${path}）` : ''}，尚无 SkillShelf 激活记录。点击停用会把这份目录迁入 SkillShelf 受管库。`,
      };
    }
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
      click: 'info',
      effective: eff,
      via: 'own',
      ariaLabel: `${agent.name} · ${label}：${shortEffectiveProblem(eff)}。查看说明`,
      tooltip: `${shortEffectiveProblem(eff)}：${describeEffective(eff)} 点击查看说明。`,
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
      const effStatus = bookmark.effective?.status;
      attentionReasons.push(
        bookmark.health === 'blocked' || effStatus === 'blocked'
          ? `${short} 启用位置被占用`
          : `${short} 启用链接失效`,
      );
    } else if (bookmark.kind === 'blocked') {
      attention = true;
      const effStatus = bookmark.effective?.status;
      attentionReasons.push(
        effStatus === 'shadowed'
          ? `${short} 的同名技能会先被读取`
          : effStatus === 'inconsistent'
            ? `${short} 启用链接缺失或被替换`
            : `${short} 启用位置被占用`,
      );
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
    snapshot.issues.some(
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

/** One skill read across every scope: enabled or needing attention anywhere. */
export function summarizeSkillEverywhere(
  snapshot: Snapshot,
  skill: SkillView,
  agents: AgentView[],
): SkillScopeSummary {
  const scopes = [GLOBAL_SCOPE, ...snapshot.workspaces.map((workspace) => workspace.id)];
  const enabledAgentIds = new Set<string>();
  const attentionReasons: string[] = [];
  let enabled = false;
  let attention = false;
  for (const scopeKey of scopes) {
    const summary = summarizeSkillScope(snapshot, skill, scopeKey, agents);
    if (summary.enabled) enabled = true;
    if (summary.attention) attention = true;
    for (const agentId of summary.enabledAgentIds) enabledAgentIds.add(agentId);
    for (const reason of summary.attentionReasons) {
      if (!attentionReasons.includes(reason)) attentionReasons.push(reason);
    }
  }
  return { enabled, attention, attentionReasons, enabledAgentIds: [...enabledAgentIds] };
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

/* -------------------------------------------------------------------------- */
/* Issues & sources                                                           */
/* -------------------------------------------------------------------------- */

const SEVERITY_RANK: Record<IssueSeverity, number> = { error: 0, warning: 1, info: 2 };

export function sortIssues(issues: Issue[]): Issue[] {
  return [...issues].sort((a, b) => {
    const rank = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (rank !== 0) return rank;
    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  });
}

/** Open issues that explain a skill's own source lifecycle (not its projections). */
export function sourceIssuesForSkill(snapshot: Snapshot, skill: SkillView): Issue[] {
  return sortIssues(
    snapshot.issues.filter(
      (issue) =>
        issue.status === 'open' &&
        !issue.kind.startsWith('activation-') &&
        (issue.skillId === skill.id ||
          (!issue.skillId && Boolean(issue.skillName) && issue.skillName === skill.name)),
    ),
  );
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

/* -------------------------------------------------------------------------- */
/* Multi-scope skill helpers                                                  */
/* -------------------------------------------------------------------------- */

/** Scopes where the skill currently has a recorded activation, in display order. */
export function activeScopesFor(snapshot: Snapshot, skillId: string): ScopeKey[] {
  const active = new Set(
    snapshot.activations.filter((relation) => relation.skillId === skillId).map((relation) => relation.scopeKey),
  );
  return [GLOBAL_SCOPE, ...snapshot.workspaces.map((workspace) => workspace.id)].filter((key) => active.has(key));
}

/** Short label of the scopes where the skill is active; "未启用" when none. */
export function skillScopeText(snapshot: Snapshot, skill: SkillView): string {
  const scopes = activeScopesFor(snapshot, skill.id);
  if (scopes.length === 0) return '未启用';
  return scopes.map((scopeKey) => scopeLabel(snapshot, scopeKey)).join('、');
}
