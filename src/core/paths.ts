import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Snapshot } from '../shared/contracts';

export const IS_WINDOWS = process.platform === 'win32';

const KEBAB_SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const WINDOWS_FORBIDDEN_CHARS = /[<>:"|?*\u0000-\u001f]/;

export const MAX_SKILL_NAME_LENGTH = 64;

export function isSkillName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_SKILL_NAME_LENGTH && KEBAB_SKILL_NAME.test(name);
}

/** Windows paths compare case-insensitively; POSIX paths are case-sensitive. */
export function pathKey(input: string): string {
  const resolved = path.resolve(input);
  const normalized = resolved.replace(/[\\/]+$/, '') || resolved;
  return IS_WINDOWS ? normalized.toLowerCase() : normalized;
}

export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

export function isSameOrInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function isStrictlyInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function assertSafeName(name: string): string {
  if (!isSkillName(name)) {
    throw new Error('技能名称必须是小写字母、数字与连字符组成的 kebab-case，且不超过 64 个字符。');
  }
  return name;
}

/** Default application data directory: `~/.skillshelf/data`. */
export function defaultDataDir(homeDir: string): string {
  return path.join(homeDir, '.skillshelf', 'data');
}

/** Default local discovery directory: `~/.agents/skills`. */
export function defaultLocalDiscoveryDir(homeDir: string): string {
  return path.join(homeDir, '.agents', 'skills');
}

/** Expand a leading `~` or `~/...` using the provided home directory. */
export function expandHome(input: string, homeDir = os.homedir()): string {
  const trimmed = input.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Compact a path for display. Paths below the user's home become `~/...` with
 * forward slashes; other paths keep their native separators.
 */
export function displayPath(input: string, homeDir: string): string {
  const resolved = path.resolve(input);
  if (isSameOrInside(homeDir, resolved)) {
    const rel = path.relative(path.resolve(homeDir), resolved).split(path.sep).join('/');
    return rel ? `~/${rel}` : '~';
  }
  return resolved;
}

/**
 * Validate a repository-relative POSIX path. Used for GitHub subpaths and
 * files added to the library. Rejects traversal, absolute paths, backslashes
 * and NUL bytes.
 */
export function validateRepoRelativePath(input: string, options: { allowRoot?: boolean } = {}): string {
  let value = input.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (!value) {
    if (options.allowRoot) return '';
    throw new Error('路径不能为空。');
  }
  if (value.includes('\\')) throw new Error('路径必须使用正斜杠，且不能包含反斜杠。');
  if (value.includes('\0')) throw new Error('路径包含非法字符。');
  const segments = value.split('/');
  const clean: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error('路径不能包含空段、"." 或 ".."。');
    }
    if (segment.toLowerCase() === '.git') {
      throw new Error('路径不能指向 .git 目录。');
    }
    if (segment.trim() !== segment || /[\u0000-\u001f\u007f]/.test(segment)) {
      throw new Error('路径包含控制字符或首尾空白。');
    }
    if (IS_WINDOWS) {
      if (WINDOWS_FORBIDDEN_CHARS.test(segment) || WINDOWS_RESERVED_NAME.test(segment)) {
        throw new Error(`路径片段“${segment}”在 Windows 上不可用。`);
      }
    }
    clean.push(segment);
  }
  value = clean.join('/');
  return value;
}

/** Validate a relative segment tree used for custom Agent project roots. */
export function normalizeProjectSubdir(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('项目内技能目录不能为空。');
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('/')) {
    throw new Error('项目内技能目录必须是相对于每个工作区的路径，例如 .myagent/skills。');
  }
  return validateRepoRelativePath(trimmed.replace(/\\/g, '/'));
}

export function sha1Hex(value: string): string {
  return crypto.createHash('sha1').update(value).digest('hex');
}

export function randomId(prefix: string, bytes = 6): string {
  return `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;
}

export function localSkillId(homePath: string): string {
  return `local_${sha1Hex(pathKey(homePath)).slice(0, 16)}`;
}

/** Stable runtime id for a skill owned by one workspace at a specific path. */
export function workspaceSkillId(scopeKey: string, homePath: string): string {
  return `wskill_${sha1Hex(`${scopeKey}\u0000${pathKey(homePath)}`).slice(0, 16)}`;
}

export function shortCommit(commit: string): string {
  return commit.slice(0, 7);
}

/** Human-readable, filesystem-safe path segment (lowercase, no hashes). */
export function readableSegment(input: string, fallback = 'item'): string {
  const cleaned = input
    .normalize('NFKC')
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .toLowerCase();
  if (!cleaned) return fallback;
  if (WINDOWS_RESERVED_NAME.test(cleaned)) return `${fallback}-${cleaned}`;
  return cleaned;
}

/** Readable mirror/library directory slug for a repository, e.g. `mattpocock--skills`. */
export function repoSlug(owner: string, repo: string): string {
  return `${readableSegment(owner, 'owner')}--${readableSegment(repo, 'repo')}`;
}

export function assertAbsolutePath(input: string, label: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error(`${label}不能为空。`);
  if (!path.isAbsolute(trimmed)) throw new Error(`${label}必须是绝对路径。`);
  return path.resolve(trimmed);
}

export function isFilesystemRoot(input: string): boolean {
  return path.parse(path.resolve(input)).root === path.resolve(input);
}

/** Compare two relative POSIX paths regardless of platform separators. */
export function toPosixRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/');
}

export function windowsPathDepth(input: string): number {
  return input.split('/').length;
}

/**
 * Resolve a conflict path only when it belongs to the given skill's real
 * inventory: its Home, duplicates, effective presences, or activation targets.
 * Used by the shell bridge before revealing a folder in the file manager.
 */
export function resolveKnownSkillPath(snapshot: Snapshot, skillId: string, candidate: string): string | undefined {
  if (!candidate || !path.isAbsolute(candidate)) return undefined;
  const skill = snapshot.skills.find((item) => item.id === skillId);
  if (!skill) return undefined;
  const known: string[] = [
    skill.homePath,
    ...(skill.copies ?? []).map((copy) => copy.path),
    ...skill.duplicates.map((item) => item.path),
  ];
  const cells = snapshot.effective[skillId] ?? {};
  for (const scopes of Object.values(cells)) {
    for (const cell of Object.values(scopes)) {
      if (cell.winner?.path) known.push(cell.winner.path);
      if (cell.shadowedBy?.path) known.push(cell.shadowedBy.path);
      for (const presence of cell.presences) known.push(presence.path);
    }
  }
  for (const activation of snapshot.activations) {
    if (activation.skillId !== skillId) continue;
    for (const target of activation.targets) known.push(target.path);
  }
  return known.find((item) => samePath(item, candidate));
}
