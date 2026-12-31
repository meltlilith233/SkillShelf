import fs from 'node:fs/promises';
import path from 'node:path';
import { errorMessage } from '../errors';
import { pathKey } from '../paths';
import { readSkillDefinition, SkillValidationError, type SkillDefinition } from '../skills';

export interface RootEntryInfo {
  name: string;
  path: string;
  isSymbolicLink: boolean;
  isDirectory: boolean;
}

export interface DirInspection {
  kind: 'missing' | 'skill' | 'invalid' | 'not-directory';
  definition?: SkillDefinition;
  reason?: string;
}

export async function loadRootEntries(
  rootPath: string,
  cache: Map<string, Map<string, RootEntryInfo>>,
): Promise<Map<string, RootEntryInfo>> {
  const key = pathKey(rootPath);
  const existing = cache.get(key);
  if (existing) return existing;
  const entries = new Map<string, RootEntryInfo>();
  let dirents;
  try {
    dirents = await fs.readdir(rootPath, { withFileTypes: true });
  } catch {
    cache.set(key, entries);
    return entries;
  }
  for (const dirent of dirents) {
    if (!dirent.name || dirent.name.startsWith('.')) continue;
    const full = path.join(rootPath, dirent.name);
    let isSymbolicLink = dirent.isSymbolicLink();
    let isDirectory = dirent.isDirectory();
    if (!isSymbolicLink && !isDirectory && !dirent.isFile()) {
      try {
        const stat = await fs.lstat(full);
        isSymbolicLink = stat.isSymbolicLink();
        isDirectory = stat.isDirectory();
      } catch {
        continue;
      }
    }
    entries.set(dirent.name, { name: dirent.name, path: full, isSymbolicLink, isDirectory });
  }
  cache.set(key, entries);
  return entries;
}

export async function inspectLinkedDirectory(targetPath: string): Promise<DirInspection> {
  let real: string;
  try {
    const stat = await fs.stat(targetPath);
    if (!stat.isDirectory()) return { kind: 'not-directory', reason: '目标不是目录。' };
    real = await fs.realpath(targetPath);
  } catch {
    return { kind: 'missing', reason: '链接目标不存在。' };
  }
  try {
    const definition = await readSkillDefinition(path.join(real, 'SKILL.md'));
    return { kind: 'skill', definition };
  } catch (error) {
    if (error instanceof SkillValidationError) {
      if (error.message === '缺少 SKILL.md。') return { kind: 'not-directory', reason: '目标目录不含 SKILL.md。' };
      return { kind: 'invalid', reason: error.message };
    }
    return { kind: 'invalid', reason: errorMessage(error) };
  }
}

export async function inspectPlainDirectory(dir: string): Promise<DirInspection> {
  const skillFile = path.join(dir, 'SKILL.md');
  const exists = await fs
    .lstat(skillFile)
    .then(() => true)
    .catch(() => false);
  if (!exists) return { kind: 'not-directory', reason: '目录不含 SKILL.md。' };
  try {
    const definition = await readSkillDefinition(skillFile);
    return { kind: 'skill', definition };
  } catch (error) {
    return { kind: 'invalid', reason: errorMessage(error) };
  }
}
