import type {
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

export const SOURCE_STATUS_LABELS: Record<SourceLastStatus, string> = {
  ok: '正常',
  attention: '需留意',
  failed: '失败',
  never: '尚未检查',
};
