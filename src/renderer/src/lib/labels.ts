import type {
  DiagnosticCode,
  IssueActionId,
  IssueKind,
  IssueSeverity,
  ReceiptChangeKind,
  RefreshOutcome,
  RefreshTrigger,
  SkillStatus,
  SourceLastStatus,
  ThemeSetting,
  VerificationLevel,
} from '@shared/contracts';

export const THEME_LABELS: Record<ThemeSetting, string> = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
};

export const VERIFICATION_LABELS: Record<VerificationLevel, string> = {
  verified: '已验证',
  convention: '按约定',
  unverified: '未验证',
};

export const VERIFICATION_HINTS: Record<VerificationLevel, string> = {
  verified: '已通过真实读取验证 Agent 的解析结果',
  convention: '按该 Agent 公开的目录约定接入，尚未逐一验证',
  unverified: '只依据你填写的目录，SkillShelf 尚未验证生效方式',
};

export const MATERIALIZATION_LABELS: Record<'junction' | 'symlink', string> = {
  junction: '目录联接',
  symlink: '符号链接',
};

export const SKILL_STATUS_FALLBACK: Record<SkillStatus, string> = {
  ready: '已是最新',
  drifted: '本地有改动',
  conflict: '刷新冲突',
  'update-failed': '更新失败',
  'upstream-removed': '上游已移除',
  'local-retained': '已保留本地',
};

/** Skill-level statuses that ask for a decision. `local-retained` is a calm, settled state. */
export const ATTENTION_SKILL_STATUSES: ReadonlySet<SkillStatus> = new Set<SkillStatus>([
  'drifted',
  'conflict',
  'update-failed',
  'upstream-removed',
]);

export const SEVERITY_LABELS: Record<IssueSeverity, string> = {
  error: '错误',
  warning: '警告',
  info: '提示',
};

export const SEVERITY_GROUP_LABELS: Record<IssueSeverity, string> = {
  error: '优先处理',
  warning: '需要留意',
  info: '供参考',
};

export const ISSUE_KIND_LABELS: Record<IssueKind, string> = {
  drift: '本地改动',
  conflict: '刷新冲突',
  'update-failed': '更新失败',
  'source-failed': '来源刷新失败',
  'upstream-removed': '上游已移除',
  'activation-broken': '投影损坏',
  'activation-blocked': '投影被阻塞',
};

export const ISSUE_ACTION_FALLBACK: Record<IssueActionId, string> = {
  'keep-local': '保留本地',
  'adopt-upstream': '采用上游',
  'retry-refresh': '重试刷新',
  acknowledge: '知道了',
  'retry-activation': '重试投影',
  'forget-activation': '移除记录',
};

export const SOURCE_STATUS_LABELS: Record<SourceLastStatus, string> = {
  ok: '正常',
  attention: '需留意',
  failed: '失败',
  never: '尚未检查',
};

export const RECEIPT_OUTCOME_LABELS: Record<RefreshOutcome, string> = {
  updated: '有更新',
  'up-to-date': '已是最新',
  attention: '需留意',
  failed: '失败',
};

export const RECEIPT_TRIGGER_LABELS: Record<RefreshTrigger, string> = {
  startup: '启动时',
  schedule: '定时',
  manual: '手动',
};

export const RECEIPT_CHANGE_LABELS: Record<ReceiptChangeKind, string> = {
  updated: '已更新',
  removed: '上游已移除',
  kept: '保留本地',
  failed: '失败',
  skipped: '已跳过',
  'new-upstream': '上游新增',
  'no-change': '无变化',
};

export const DIAGNOSTIC_LABELS: Record<DiagnosticCode, string> = {
  'invalid-skill': '无效的 SKILL.md',
  'duplicate-local': '重复副本',
  'adoption-failed': '自动纳管失败',
  'local-dir-overlap': '发现目录重叠',
  'config-recovered': '配置已恢复',
};
