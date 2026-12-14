import type { GitClient, GitTreeEntry } from './git';
import {
  buildManifestFromBuffers,
  EXCLUDED_NAMES,
  MAX_SKILL_BYTES,
  MAX_SKILL_FILES,
  MAX_SKILL_MARKDOWN_BYTES,
  parseSkillMarkdown,
  SkillValidationError,
  validateSkillRelativeFilePath,
  type Manifest,
  type SkillDefinition,
} from './skills';
import { isSkillName } from './paths';

export interface UpstreamSkillFile {
  /** POSIX path relative to the skill directory. */
  path: string;
  /** Full path inside the repository. */
  repoPath: string;
  sha: string;
  mode: string;
  size: number;
}

export interface UpstreamSkill {
  definition: SkillDefinition;
  pathInSource: string;
  skillFile: string;
  files: UpstreamSkillFile[];
  totalBytes: number;
}

export interface UpstreamScan {
  skills: UpstreamSkill[];
  warnings: string[];
}

export interface UpstreamContents {
  manifest: Manifest;
  files: Array<{ path: string; content: Buffer; mode: string }>;
}

export class UpstreamSkillError extends Error {
  readonly reason: 'missing' | 'invalid';

  constructor(reason: 'missing' | 'invalid', message: string) {
    super(message);
    this.name = 'UpstreamSkillError';
    this.reason = reason;
  }
}

function hasExcludedSegment(repoPath: string): boolean {
  return repoPath.split('/').some((segment) => EXCLUDED_NAMES.has(segment));
}

function assertGitTreePath(input: string): string {
  if (!input || input.startsWith('/') || input.endsWith('/') || input.includes('\\')) {
    throw new SkillValidationError(`仓库路径“${input}”不安全。`);
  }
  for (const segment of input.split('/')) {
    if (!segment || segment === '.' || segment === '..' || /[\u0000-\u001f\u007f]/.test(segment)) {
      throw new SkillValidationError(`仓库路径“${input}”包含不安全的片段。`);
    }
  }
  return validateSkillRelativeFilePath(input);
}

function skillDisplayPath(pathInSource: string): string {
  return pathInSource || '.';
}

function dirPrefix(dir: string): string {
  return dir ? `${dir}/` : '';
}

function isUnderDir(repoPath: string, dir: string): boolean {
  return dir === '' || repoPath === dir || repoPath.startsWith(`${dir}/`);
}

/**
 * Discover top-most skill directories in a repository tree. If a directory is
 * itself a skill, nested SKILL.md files inside its resources are not treated
 * as separate skills.
 */
export function selectSkillDirectories(tree: GitTreeEntry[], subPath: string | null): string[] {
  const dirs = new Set<string>();
  for (const entry of tree) {
    if (entry.type !== 'blob') continue;
    if (entry.path !== 'SKILL.md' && !entry.path.endsWith('/SKILL.md')) continue;
    if (hasExcludedSegment(entry.path)) continue;
    const dir = entry.path === 'SKILL.md' ? '' : entry.path.slice(0, -'/SKILL.md'.length);
    dirs.add(dir);
  }
  let all = [...dirs];
  if (subPath !== null) {
    if (all.includes(subPath)) {
      all = [subPath];
    } else {
      all = all.filter((dir) => dir.startsWith(`${subPath}/`));
    }
  }
  all.sort((a, b) => {
    const depthDiff = a === '' ? -1 : b === '' ? 1 : a.split('/').length - b.split('/').length;
    return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
  });
  const selected: string[] = [];
  for (const dir of all) {
    if (selected.some((parent) => parent === '' || dir === parent || dir.startsWith(`${parent}/`))) {
      continue;
    }
    selected.push(dir);
  }
  return selected;
}

/**
 * Validate and describe one skill directory in a Git tree. Throws
 * UpstreamSkillError when the directory is missing, structurally invalid or
 * contains unsafe entries.
 */
export async function inspectUpstreamSkill(
  git: GitClient,
  mirrorDir: string,
  tree: GitTreeEntry[],
  dir: string,
): Promise<UpstreamSkill> {
  if (dir !== '') {
    try {
      assertGitTreePath(dir);
    } catch (error) {
      throw new UpstreamSkillError('invalid', error instanceof Error ? error.message : '目录路径不合法');
    }
  }
  const skillFile = dir ? `${dir}/SKILL.md` : 'SKILL.md';
  const blobByPath = new Map<string, GitTreeEntry>();
  for (const entry of tree) {
    if (entry.type === 'blob') blobByPath.set(entry.path, entry);
  }
  const skillEntry = blobByPath.get(skillFile);
  if (!skillEntry) {
    throw new UpstreamSkillError('missing', '目录中缺少 SKILL.md。');
  }
  if (skillEntry.mode === '120000' || skillEntry.mode === '160000') {
    throw new UpstreamSkillError('invalid', 'SKILL.md 是符号链接或子模块，出于安全考虑不支持。');
  }
  if (skillEntry.size !== null && skillEntry.size > MAX_SKILL_MARKDOWN_BYTES) {
    throw new UpstreamSkillError('invalid', 'SKILL.md 过大。');
  }
  const skillContent = await git.readBlob(mirrorDir, skillEntry.sha, MAX_SKILL_MARKDOWN_BYTES + 1);
  if (skillContent.byteLength > MAX_SKILL_MARKDOWN_BYTES) {
    throw new UpstreamSkillError('invalid', 'SKILL.md 过大。');
  }
  let definition: SkillDefinition;
  try {
    definition = parseSkillMarkdown(skillContent.toString('utf8'));
  } catch (error) {
    throw new UpstreamSkillError('invalid', error instanceof Error ? error.message : 'SKILL.md 不合法');
  }

  const files: UpstreamSkillFile[] = [];
  let totalBytes = 0;
  const prefix = dirPrefix(dir);
  for (const entry of tree) {
    if (entry.path !== dir && !entry.path.startsWith(prefix)) continue;
    if (!entry.path.startsWith(prefix)) continue;
    const relative = entry.path.slice(prefix.length);
    if (!relative || hasExcludedSegment(relative)) continue;
    if (entry.type === 'commit' || entry.mode === '160000') {
      throw new UpstreamSkillError('invalid', `技能包含子模块“${relative}”，出于安全考虑不支持。`);
    }
    if (entry.type !== 'blob') continue;
    if (entry.mode === '120000') {
      throw new UpstreamSkillError('invalid', `技能包含符号链接“${relative}”，出于安全考虑不支持。`);
    }
    let safeRelative: string;
    try {
      safeRelative = assertGitTreePath(relative);
    } catch (error) {
      throw new UpstreamSkillError('invalid', error instanceof Error ? error.message : '文件路径不合法');
    }
    if (entry.size === null || !Number.isFinite(entry.size)) {
      throw new UpstreamSkillError('invalid', `无法读取文件大小：“${relative}”。`);
    }
    files.push({
      path: safeRelative,
      repoPath: entry.path,
      sha: entry.sha,
      mode: entry.mode,
      size: entry.size,
    });
    totalBytes += entry.size;
    if (files.length > MAX_SKILL_FILES) {
      throw new UpstreamSkillError('invalid', `技能文件数超过上限（${MAX_SKILL_FILES} 个）。`);
    }
    if (totalBytes > MAX_SKILL_BYTES) {
      throw new UpstreamSkillError('invalid', '技能总大小超过上限（50 MB）。');
    }
  }
  if (!files.some((file) => file.path === 'SKILL.md')) {
    throw new UpstreamSkillError('invalid', '技能文件清单缺少 SKILL.md。');
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return {
    definition,
    pathInSource: dir,
    skillFile,
    files,
    totalBytes,
  };
}

/** Discover all valid skills in the selected repository scope. Invalid dirs become warnings. */
export async function scanUpstreamSkills(
  git: GitClient,
  mirrorDir: string,
  tree: GitTreeEntry[],
  subPath: string | null,
): Promise<UpstreamScan> {
  const dirs = selectSkillDirectories(tree, subPath);
  const warnings: string[] = [];
  const skills: UpstreamSkill[] = [];
  const seenNames = new Set<string>();
  for (const dir of dirs) {
    try {
      const skill = await inspectUpstreamSkill(git, mirrorDir, tree, dir);
      if (!isSkillName(skill.definition.name)) {
        throw new UpstreamSkillError('invalid', '技能名不合法。');
      }
      if (seenNames.has(skill.definition.name)) {
        warnings.push(`忽略重复技能名“${skill.definition.name}”（${skillDisplayPath(dir)}）。`);
        continue;
      }
      seenNames.add(skill.definition.name);
      skills.push(skill);
    } catch (error) {
      if (error instanceof UpstreamSkillError) {
        warnings.push(`跳过 ${skillDisplayPath(dir)}：${error.message}`);
      } else {
        throw error;
      }
    }
  }
  if (skills.length === 0) {
    warnings.push('没有找到包含合法 SKILL.md 的技能；SKILL.md 需要 YAML frontmatter，并声明 name 与 description。');
  }
  return { skills, warnings };
}

/** Read every file of an upstream skill and build its integrity manifest. */
export async function loadUpstreamSkillContents(
  git: GitClient,
  mirrorDir: string,
  skill: UpstreamSkill,
): Promise<UpstreamContents> {
  const files: Array<{ path: string; content: Buffer; mode: string }> = [];
  for (const file of skill.files) {
    if (file.size > MAX_SKILL_BYTES) {
      throw new SkillValidationError(`文件“${file.path}”过大。`);
    }
    const content = await git.readBlob(mirrorDir, file.sha, MAX_SKILL_BYTES + 1);
    if (content.byteLength !== file.size) {
      throw new SkillValidationError(`文件“${file.path}”大小与仓库记录不一致，仓库可能已损坏。`);
    }
    files.push({ path: file.path, content, mode: file.mode });
  }
  const manifest = buildManifestFromBuffers(files.map((file) => ({ path: file.path, content: file.content })));
  return { manifest, files };
}

export { skillDisplayPath, isUnderDir };
