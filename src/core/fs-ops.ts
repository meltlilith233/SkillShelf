import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { AppError } from './errors';
import {
  isSameOrInside,
  isStrictlyInside,
  pathKey,
  randomId,
  samePath,
  toPosixRelative,
} from './paths';
import {
  buildManifestFromDirectory,
  manifestEquals,
  validateSkillRelativeFilePath,
  type Manifest,
} from './skills';
import { materializationForPlatform } from './adapters';

export async function pathExists(input: string): Promise<boolean> {
  try {
    await fs.lstat(input);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(input: string): Promise<void> {
  await fs.mkdir(input, { recursive: true });
}

export interface LinkTargetStatus {
  status: 'active' | 'missing' | 'blocked';
  message: string;
  resolvedTarget?: string;
}

/**
 * Classify a physical activation target against the skill's home copies. A
 * target counts as active only when it resolves to one of the copies as a
 * directory link.
 */
export async function classifyLinkTarget(
  targetPath: string,
  homePaths: string | string[],
): Promise<LinkTargetStatus> {
  const homes = Array.isArray(homePaths) ? homePaths : [homePaths];
  let stat;
  try {
    stat = await fs.lstat(targetPath);
  } catch {
    return { status: 'missing', message: '投影链接不存在。' };
  }
  if (!stat.isSymbolicLink()) {
    return {
      status: 'blocked',
      message: stat.isDirectory() ? '目标位置被一个实体目录占用。' : '目标位置被其他文件占用。',
    };
  }
  try {
    const resolved = await fs.realpath(targetPath);
    for (const homePath of homes) {
      const homeReal = await fs.realpath(homePath).catch(() => null);
      if (homeReal && pathKey(resolved) === pathKey(homeReal)) {
        return { status: 'active', message: '投影链接已验证。', resolvedTarget: resolved };
      }
    }
    return {
      status: 'blocked',
      message: `目标链接指向其他位置：${resolved}`,
      resolvedTarget: resolved,
    };
  } catch {
    return { status: 'missing', message: '投影链接的目标不存在（链接可能已失效）。' };
  }
}

/**
 * Atomically create a directory link at `linkPath` pointing at `targetPath`.
 * Uses a directory junction on Windows (no administrator privilege required)
 * and a directory symlink elsewhere. Refuses to overwrite anything.
 */
export async function createDirectoryLink(
  targetPath: string,
  linkPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  let targetReal: string;
  try {
    targetReal = await fs.realpath(targetPath);
    const stat = await fs.stat(targetReal);
    if (!stat.isDirectory()) throw new Error('目标不是目录');
  } catch {
    throw new AppError('FS_ERROR', '无法创建投影：技能本体目录不存在。');
  }
  const parent = path.dirname(linkPath);
  await fs.mkdir(parent, { recursive: true });
  const temporary = path.join(parent, `.skillshelf-link-${crypto.randomBytes(6).toString('hex')}.tmp`);
  const type = materializationForPlatform(platform) === 'junction' ? 'junction' : 'dir';
  try {
    await fs.symlink(targetReal, temporary, type);
    // Rename gives us atomic publication and fails if something already exists.
    await fs.rename(temporary, linkPath);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM') {
      const occupied = await pathExists(linkPath);
      if (occupied) throw new AppError('CONFLICT', '目标位置已存在，未覆盖任何内容。');
    }
    throw new AppError(
      'FS_ERROR',
      `无法创建目录链接：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const check = await classifyLinkTarget(linkPath, targetPath);
  if (check.status !== 'active') {
    await removeDirectoryLink(linkPath).catch(() => undefined);
    throw new AppError('FS_ERROR', `投影链接创建后验证失败：${check.message}`);
  }
}

/**
 * Remove a directory link (or junction) at `linkPath`. Never follows the link
 * and never deletes a real directory or file.
 */
export async function removeDirectoryLink(linkPath: string): Promise<boolean> {
  let stat;
  try {
    stat = await fs.lstat(linkPath);
  } catch {
    return false;
  }
  if (!stat.isSymbolicLink()) {
    throw new AppError('FS_ERROR', `拒绝移除“${linkPath}”：它不是目录链接，可能不是由 SkillShelf 创建。`);
  }
  await fs.unlink(linkPath);
  if (await pathExists(linkPath)) {
    throw new AppError('FS_ERROR', `移除链接后路径仍然存在：${linkPath}`);
  }
  return true;
}

export interface AdoptResult {
  homePath: string;
  linkPath: string;
}

async function removePathIfExists(input: string): Promise<void> {
  await fs.rm(input, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Move a local skill directory that was found inside an Agent root into the
 * managed library and leave a link at its original location. Content is never
 * rewritten. On any failure the original directory is restored.
 */
export async function adoptLocalDirectory(
  originalDir: string,
  libraryDir: string,
  platform: NodeJS.Platform = process.platform,
  preferredName?: string,
): Promise<AdoptResult> {
  const originalStat = await fs.lstat(originalDir);
  if (!originalStat.isDirectory() || originalStat.isSymbolicLink()) {
    throw new AppError('VALIDATION', '只有真实目录可以被自动纳管。');
  }
  const before = await buildManifestFromDirectory(originalDir);
  await ensureDir(libraryDir);
  const localRoot = path.join(libraryDir, 'local');
  await ensureDir(localRoot);
  const baseName = (preferredName ?? path.basename(originalDir))
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '') || 'skill';
  let homePath = path.join(localRoot, baseName);
  for (let index = 2; await pathExists(homePath); index += 1) {
    homePath = path.join(localRoot, `${baseName}-${index}`);
  }

  let directRename = false;
  try {
    await fs.rename(originalDir, homePath);
    directRename = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  }

  if (directRename) {
    try {
      await createDirectoryLink(homePath, originalDir, platform);
    } catch (error) {
      await fs.rename(homePath, originalDir).catch(() => undefined);
      throw error;
    }
    const after = await buildManifestFromDirectory(homePath).catch(() => null);
    if (!after || !manifestEquals(before, after)) {
      await removeDirectoryLink(originalDir).catch(() => undefined);
      await fs.rename(homePath, originalDir).catch(() => undefined);
      throw new AppError('FS_ERROR', '自动纳管后的内容校验失败，已恢复原目录。');
    }
    return { homePath, linkPath: originalDir };
  }

  // Cross-volume adoption: copy into staging, verify, then swap atomically.
  const stagingRoot = path.join(libraryDir, '.staging');
  await ensureDir(stagingRoot);
  const staging = path.join(stagingRoot, `adopt-${crypto.randomBytes(6).toString('hex')}`);
  const backup = path.join(path.dirname(originalDir), `.skillshelf-adopt-${crypto.randomBytes(6).toString('hex')}.bak`);
  try {
    await fs.cp(originalDir, staging, { recursive: true, errorOnExist: true, force: false, dereference: false });
    const stagedManifest = await buildManifestFromDirectory(staging);
    if (!manifestEquals(before, stagedManifest)) {
      throw new AppError('FS_ERROR', '复制后的技能内容校验失败，未改动原目录。');
    }
    await fs.rename(staging, homePath);
    await fs.rename(originalDir, backup);
    try {
      await createDirectoryLink(homePath, originalDir, platform);
    } catch (error) {
      await fs.rename(backup, originalDir).catch(() => undefined);
      await removePathIfExists(homePath);
      throw error;
    }
    const after = await buildManifestFromDirectory(homePath).catch(() => null);
    if (!after || !manifestEquals(before, after)) {
      await removeDirectoryLink(originalDir).catch(() => undefined);
      await fs.rename(backup, originalDir).catch(() => undefined);
      await removePathIfExists(homePath);
      throw new AppError('FS_ERROR', '自动纳管后的内容校验失败，已恢复原目录。');
    }
    await removePathIfExists(backup);
    return { homePath, linkPath: originalDir };
  } catch (error) {
    await removePathIfExists(staging);
    throw error;
  }
}

/**
 * Undo a previous automatic adoption: put a library copy back at the original
 * project path (which currently holds a link to it) and remove the library
 * copy. Content is verified before the original link is replaced; on failure
 * the link and library copy stay as they were.
 */
export async function restoreAdoptedDirectory(params: {
  libraryDir: string;
  homePath: string;
  originalPath: string;
  platform?: NodeJS.Platform;
}): Promise<void> {
  const { libraryDir, homePath, originalPath, platform = process.platform } = params;
  const homeReal = await fs.realpath(homePath);
  if (!isStrictlyInside(libraryDir, homeReal)) {
    throw new AppError('FS_ERROR', '只能归还位于受管技能库内的副本。');
  }
  const originalStat = await fs.lstat(originalPath).catch(() => null);
  if (!originalStat || !originalStat.isSymbolicLink()) {
    throw new AppError('CONFLICT', '原位置已不是指向该副本的链接，无法自动归还。');
  }
  const linkReal = await fs.realpath(originalPath).catch(() => null);
  if (!linkReal || !samePath(linkReal, homeReal)) {
    throw new AppError('CONFLICT', '原位置的链接没有指向该副本，无法自动归还。');
  }
  const before = await buildManifestFromDirectory(homeReal);
  const staging = path.join(
    path.dirname(originalPath),
    `.skillshelf-restore-${crypto.randomBytes(6).toString('hex')}`,
  );
  await fs.cp(homeReal, staging, { recursive: true, errorOnExist: true, force: false, dereference: false });
  try {
    const staged = await buildManifestFromDirectory(staging);
    if (!manifestEquals(before, staged)) {
      throw new AppError('FS_ERROR', '归还前的副本校验失败，原链接保持不变。');
    }
  } catch (error) {
    await removePathIfExists(staging);
    throw error;
  }
  await removeDirectoryLink(originalPath);
  try {
    await fs.rename(staging, originalPath);
  } catch (error) {
    await createDirectoryLink(homeReal, originalPath, platform).catch(() => undefined);
    await removePathIfExists(staging);
    throw error;
  }
  const after = await buildManifestFromDirectory(originalPath).catch(() => null);
  if (!after || !manifestEquals(before, after)) {
    await removePathIfExists(originalPath);
    await createDirectoryLink(homeReal, originalPath, platform).catch(() => undefined);
    throw new AppError('FS_ERROR', '归还后的内容校验失败，已恢复为原链接。');
  }
  await removeManagedHome(libraryDir, homeReal);
}

/**
 * Move a real skill Home directory to a new place without rewriting content.
 * Same-volume moves use rename; cross-volume moves copy into a staging
 * directory, verify the manifest, publish the target and only then drop the
 * source. On any failure the original directory stays (or is put back) at
 * `sourceDir`.
 */
export async function relocateSkillHome(params: {
  sourceDir: string;
  targetDir: string;
}): Promise<void> {
  const { sourceDir, targetDir } = params;
  if (samePath(sourceDir, targetDir)) return;
  const sourceStat = await fs.lstat(sourceDir).catch(() => null);
  if (!sourceStat || !sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new AppError('VALIDATION', '要迁移的技能本体不是真实目录。');
  }
  if (await pathExists(targetDir)) {
    throw new AppError('CONFLICT', '目标位置已存在同名目录，无法迁移。');
  }
  const before = await buildManifestFromDirectory(sourceDir);
  await ensureDir(path.dirname(targetDir));

  let renamed = false;
  try {
    await fs.rename(sourceDir, targetDir);
    renamed = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV') {
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM' || code === 'EACCES') {
        if (await pathExists(targetDir)) {
          throw new AppError('CONFLICT', '目标位置已存在同名目录，无法迁移。');
        }
      }
      throw new AppError(
        'FS_ERROR',
        `无法迁移技能本体：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (renamed) {
    const after = await buildManifestFromDirectory(targetDir).catch(() => null);
    if (!after || !manifestEquals(before, after)) {
      await fs.rename(targetDir, sourceDir).catch(() => undefined);
      throw new AppError('FS_ERROR', '迁移后的内容校验失败，已恢复原目录。');
    }
    return;
  }

  // Cross-volume: copy into staging on the target volume, verify, publish,
  // move the source aside, verify again, and only then delete the old copy.
  const staging = path.join(
    path.dirname(targetDir),
    `.skillshelf-relocate-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const backup = path.join(
    path.dirname(sourceDir),
    `.skillshelf-relocate-${crypto.randomBytes(6).toString('hex')}.bak`,
  );
  let targetPublished = false;
  let sourceMovedAside = false;
  try {
    await fs.cp(sourceDir, staging, { recursive: true, errorOnExist: true, force: false, dereference: false });
    const staged = await buildManifestFromDirectory(staging);
    if (!manifestEquals(before, staged)) {
      throw new AppError('FS_ERROR', '复制后的技能内容校验失败，未改动原目录。');
    }
    await fs.rename(staging, targetDir);
    targetPublished = true;
    await fs.rename(sourceDir, backup);
    sourceMovedAside = true;
    const after = await buildManifestFromDirectory(targetDir).catch(() => null);
    if (!after || !manifestEquals(before, after)) {
      throw new AppError('FS_ERROR', '迁移后的内容校验失败，已恢复原目录。');
    }
  } catch (error) {
    await removePathIfExists(staging);
    if (sourceMovedAside) {
      await fs.rename(backup, sourceDir).catch(() => undefined);
    }
    if (targetPublished) await removePathIfExists(targetDir);
    throw error;
  }
  await removePathIfExists(backup);
}

export interface UpstreamWriteFile {
  path: string;
  content: Buffer;
  mode: string;
}

/**
 * Atomically publish an upstream skill snapshot at `homePath`. Files are
 * written and verified in a staging directory first; the previous home is
 * moved aside and restored if publication or post-write verification fails.
 */
export async function publishSkillHome(
  libraryDir: string,
  homePath: string,
  files: UpstreamWriteFile[],
  expectedManifest: Manifest,
): Promise<void> {
  const stagingRoot = path.join(libraryDir, '.staging');
  const backupRoot = path.join(libraryDir, '.backup');
  await ensureDir(stagingRoot);
  await ensureDir(backupRoot);
  if (!isSameOrInside(libraryDir, homePath) || pathKey(libraryDir) === pathKey(homePath)) {
    throw new AppError('FS_ERROR', '技能本体路径必须位于受管技能库内。');
  }
  const staging = path.join(stagingRoot, `skill-${crypto.randomBytes(6).toString('hex')}`);
  const backup = path.join(backupRoot, `skill-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await ensureDir(staging);
    for (const file of files) {
      const relative = validateSkillRelativeFilePath(file.path);
      const destination = path.resolve(staging, ...relative.split('/'));
      if (!isStrictlyInside(staging, destination)) {
        throw new AppError('FS_ERROR', `拒绝写入越界路径：${file.path}`);
      }
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, file.content, { flag: 'wx' });
      if (process.platform !== 'win32' && file.mode === '100755') {
        await fs.chmod(destination, 0o755).catch(() => undefined);
      }
    }
    const stagedManifest = await buildManifestFromDirectory(staging);
    if (!manifestEquals(stagedManifest, expectedManifest)) {
      throw new AppError('FS_ERROR', '写入暂存目录后的完整性校验失败，未替换旧版本。');
    }
    const homeExisted = await pathExists(homePath);
    if (homeExisted) {
      const backupParent = path.dirname(backup);
      await ensureDir(backupParent);
      await fs.rename(homePath, backup);
    }
    let published = false;
    try {
      await fs.rename(staging, homePath);
      published = true;
      const after = await buildManifestFromDirectory(homePath);
      if (!manifestEquals(after, expectedManifest)) {
        throw new AppError('FS_ERROR', '发布后的完整性校验失败，已回滚到旧版本。');
      }
    } catch (error) {
      if (published) await removePathIfExists(homePath);
      if (homeExisted) {
        await fs.rename(backup, homePath).catch(() => undefined);
      }
      throw error;
    }
    if (homeExisted) await removePathIfExists(backup);
  } finally {
    await removePathIfExists(staging);
  }
}

/** Publish a brand-new remote skill home; refuses to replace anything existing. */
export async function publishNewSkillHome(
  libraryDir: string,
  homePath: string,
  files: UpstreamWriteFile[],
  expectedManifest: Manifest,
): Promise<void> {
  if (await pathExists(homePath)) {
    throw new AppError('CONFLICT', '目标技能库目录已存在，无法安装。');
  }
  await publishSkillHome(libraryDir, homePath, files, expectedManifest);
}

/**
 * Delete a managed skill home inside the library. Refuses paths outside the
 * library; only call after explicit destructive confirmation at the caller.
 */
export async function removeManagedHome(libraryDir: string, homePath: string): Promise<void> {
  if (!isStrictlyInside(libraryDir, homePath)) {
    throw new AppError('FS_ERROR', '拒绝删除受管技能库之外的目录。');
  }
  await fs.rm(homePath, { recursive: true, force: true });
  if (await pathExists(homePath)) {
    throw new AppError('FS_ERROR', `技能本体目录未能删除：${homePath}`);
  }
}

export function displayRelative(root: string, target: string): string {
  return toPosixRelative(root, target);
}

export { randomId };
