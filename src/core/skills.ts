import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';
import type { InvocationPolicyView } from '@shared/contracts';
import {
  isSkillName,
  MAX_SKILL_NAME_LENGTH,
  toPosixRelative,
  validateRepoRelativePath,
} from './paths';

export const MAX_SKILL_FILES = 1000;
export const MAX_SKILL_BYTES = 50 * 1024 * 1024;
export const MAX_SKILL_MARKDOWN_BYTES = 512 * 1024;
export const MAX_DESCRIPTION_LENGTH = 4000;

/** OS/tool metadata that never participates in skill content or drift checks. */
export const EXCLUDED_NAMES = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db']);

export class SkillValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillValidationError';
  }
}

export interface SkillDefinition {
  name: string;
  description: string;
  invocation: InvocationPolicyView;
}

export interface ManifestEntry {
  path: string;
  sha256: string;
  size: number;
}

export type Manifest = ManifestEntry[];

export interface ManifestDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

function parseBooleanish(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', 'yes', 'on', '1'].includes(normalized)) return true;
    if (['false', 'no', 'off', '0'].includes(normalized)) return false;
  }
  throw new SkillValidationError(
    `frontmatter 字段 ${field} 必须是布尔值（true/false），当前值不合法。`,
  );
}

function buildInvocationPolicy(frontmatter: Record<string, unknown>): InvocationPolicyView {
  const disableModelRaw = frontmatter['disable-model-invocation'];
  const userInvocableRaw = frontmatter['user-invocable'];
  const disableModel = parseBooleanish(disableModelRaw, 'disable-model-invocation');
  const userInvocable = parseBooleanish(userInvocableRaw, 'user-invocable');

  const modelInvocable = disableModel === undefined ? null : !disableModel;
  const userValue = userInvocable === undefined ? null : userInvocable;

  let note = '未声明调用策略，由各 Agent 按默认规则处理。';
  if (modelInvocable !== null || userValue !== null) {
    const parts: string[] = [];
    if (modelInvocable !== null) {
      parts.push(modelInvocable ? '模型可自动调用' : '仅手动调用（模型不可自动触发）');
    }
    if (userValue !== null) parts.push(userValue ? '用户可调用' : '用户不可调用');
    note = `${parts.join('；')}。`;
  }
  note += '调用策略是 SKILL.md 的只读元数据，与是否激活无关。';

  return {
    readOnly: true,
    modelInvocable,
    userInvocable: userValue,
    note,
  };
}

export function parseSkillMarkdown(raw: string): SkillDefinition {
  const text = raw.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') {
    throw new SkillValidationError('SKILL.md 必须以 YAML frontmatter（---）开头。');
  }
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === '---') {
      closing = index;
      break;
    }
  }
  if (closing === -1) {
    throw new SkillValidationError('frontmatter 缺少结束的 --- 分隔行。');
  }

  const yamlSource = lines.slice(1, closing).join('\n');
  let parsed: Record<string, unknown>;
  try {
    const document = parseDocument(yamlSource, { uniqueKeys: true });
    if (document.errors.length > 0) {
      throw new SkillValidationError(`frontmatter YAML 无效：${document.errors[0]?.message ?? '无法解析'}`);
    }
    const js = document.toJS({ maxAliasCount: 20 }) as unknown;
    if (js === null || typeof js !== 'object' || Array.isArray(js)) {
      throw new SkillValidationError('frontmatter 必须是一个 YAML 映射（key: value）。');
    }
    parsed = js as Record<string, unknown>;
  } catch (error) {
    if (error instanceof SkillValidationError) throw error;
    throw new SkillValidationError(`frontmatter YAML 无效：${error instanceof Error ? error.message : String(error)}`);
  }

  const nameRaw = parsed.name;
  if (typeof nameRaw !== 'string' || !nameRaw.trim()) {
    throw new SkillValidationError('frontmatter 缺少必填的 name 字段。');
  }
  const name = nameRaw.trim();
  if (!isSkillName(name)) {
    throw new SkillValidationError(
      `技能名“${name}”不合法：必须是小写字母、数字和连字符组成的 kebab-case（不超过 ${MAX_SKILL_NAME_LENGTH} 个字符）。`,
    );
  }

  const descriptionRaw = parsed.description;
  if (typeof descriptionRaw !== 'string' || !descriptionRaw.trim()) {
    throw new SkillValidationError('frontmatter 缺少必填的 description 字段。');
  }
  const description = descriptionRaw.trim();
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new SkillValidationError(`description 过长（上限 ${MAX_DESCRIPTION_LENGTH} 个字符）。`);
  }

  return {
    name,
    description,
    invocation: buildInvocationPolicy(parsed),
  };
}

export async function readSkillDefinition(skillFile: string): Promise<SkillDefinition> {
  const stat = await fs.lstat(skillFile).catch(() => null);
  if (!stat) throw new SkillValidationError('缺少 SKILL.md。');
  if (stat.isSymbolicLink()) throw new SkillValidationError('SKILL.md 不能是符号链接。');
  if (!stat.isFile()) throw new SkillValidationError('SKILL.md 不是普通文件。');
  if (stat.size > MAX_SKILL_MARKDOWN_BYTES) {
    throw new SkillValidationError(`SKILL.md 过大（上限 ${Math.round(MAX_SKILL_MARKDOWN_BYTES / 1024)} KB）。`);
  }
  const text = await fs.readFile(skillFile, 'utf8');
  return parseSkillMarkdown(text);
}

export async function validateSkillDirectory(dir: string): Promise<SkillDefinition> {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat) throw new SkillValidationError('技能目录不存在。');
  if (stat.isSymbolicLink()) {
    const real = await fs.stat(dir).catch(() => null);
    if (!real?.isDirectory()) throw new SkillValidationError('技能目录无效。');
  } else if (!stat.isDirectory()) {
    throw new SkillValidationError('技能路径不是目录。');
  }
  return readSkillDefinition(path.join(dir, 'SKILL.md'));
}

export function hashBuffer(content: Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function validateManifestEntryPath(relativePath: string): string {
  return validateRepoRelativePath(relativePath);
}

export function buildManifestFromBuffers(
  files: Array<{ path: string; content: Buffer }>,
  options: { allowExcluded?: boolean } = {},
): Manifest {
  const entries: ManifestEntry[] = [];
  let totalBytes = 0;
  let totalFiles = 0;
  for (const file of files) {
    const relative = file.path.split(path.sep).join('/');
    const segments = relative.split('/');
    if (!options.allowExcluded && segments.some((segment) => EXCLUDED_NAMES.has(segment))) {
      continue;
    }
    const safe = validateManifestEntryPath(relative);
    totalFiles += 1;
    totalBytes += file.content.byteLength;
    if (totalFiles > MAX_SKILL_FILES) {
      throw new SkillValidationError(`技能文件数超过上限（${MAX_SKILL_FILES} 个）。`);
    }
    if (totalBytes > MAX_SKILL_BYTES) {
      throw new SkillValidationError(`技能总大小超过上限（${Math.round(MAX_SKILL_BYTES / 1024 / 1024)} MB）。`);
    }
    entries.push({
      path: safe,
      sha256: hashBuffer(file.content),
      size: file.content.byteLength,
    });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

interface WalkState {
  entries: ManifestEntry[];
  count: number;
  bytes: number;
}

async function walkSkillDirectory(dir: string, current: string, state: WalkState): Promise<void> {
  const entries = await fs.readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    if (EXCLUDED_NAMES.has(entry.name)) continue;
    const absolute = path.join(current, entry.name);
    const lstat = await fs.lstat(absolute);
    if (lstat.isSymbolicLink()) {
      throw new SkillValidationError(
        `技能目录包含符号链接“${toPosixRelative(dir, absolute)}”；出于安全与可移植性考虑，不会纳管包含符号链接的技能。`,
      );
    }
    if (lstat.isDirectory()) {
      await walkSkillDirectory(dir, absolute, state);
      continue;
    }
    if (!lstat.isFile()) {
      throw new SkillValidationError(`技能目录包含不支持的条目“${toPosixRelative(dir, absolute)}”。`);
    }
    if (entry.name.includes('\\')) {
      throw new SkillValidationError(`文件名“${entry.name}”包含反斜杠，无法安全跨平台处理。`);
    }
    const relative = toPosixRelative(dir, absolute);
    const safe = validateManifestEntryPath(relative);
    state.count += 1;
    state.bytes += lstat.size;
    if (state.count > MAX_SKILL_FILES) {
      throw new SkillValidationError(`技能文件数超过上限（${MAX_SKILL_FILES} 个）。`);
    }
    if (state.bytes > MAX_SKILL_BYTES) {
      throw new SkillValidationError(`技能总大小超过上限（${Math.round(MAX_SKILL_BYTES / 1024 / 1024)} MB）。`);
    }
    const content = await fs.readFile(absolute);
    state.entries.push({ path: safe, sha256: hashBuffer(content), size: lstat.size });
  }
}

export async function buildManifestFromDirectory(dir: string): Promise<Manifest> {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat || (!stat.isDirectory() && !stat.isSymbolicLink())) {
    throw new SkillValidationError('技能本体目录不存在。');
  }
  const state: WalkState = { entries: [], count: 0, bytes: 0 };
  await walkSkillDirectory(dir, dir, state);
  state.entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return state.entries;
}

export function manifestMap(manifest: Manifest): Map<string, ManifestEntry> {
  return new Map(manifest.map((entry) => [entry.path, entry]));
}

export function manifestEquals(left: Manifest, right: Manifest): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (!a || !b) return false;
    if (a.path !== b.path || a.sha256 !== b.sha256 || a.size !== b.size) return false;
  }
  return true;
}

export function diffManifests(before: Manifest, after: Manifest): ManifestDiff {
  const beforeMap = manifestMap(before);
  const afterMap = manifestMap(after);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const [entryPath, entry] of afterMap) {
    const previous = beforeMap.get(entryPath);
    if (!previous) added.push(entryPath);
    else if (previous.sha256 !== entry.sha256) changed.push(entryPath);
  }
  for (const entryPath of beforeMap.keys()) {
    if (!afterMap.has(entryPath)) removed.push(entryPath);
  }
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
}

export function manifestStats(manifest: Manifest): { files: number; bytes: number } {
  return {
    files: manifest.length,
    bytes: manifest.reduce((sum, entry) => sum + entry.size, 0),
  };
}

/**
 * Cheap guard against oversized or unsafe repository-side paths before a
 * skill directory is read from a Git tree.
 */
export function validateSkillRelativeFilePath(repoPath: string): string {
  return validateRepoRelativePath(repoPath);
}
