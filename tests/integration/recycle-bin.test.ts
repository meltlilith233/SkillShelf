import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SkillshelfService } from '../../src/core/service';
import { createSandbox, ensureDir, pathExists, writeSkill, type Sandbox } from '../helpers/fixtures';

let box: Sandbox;

interface StoredConfig {
  trash: Array<{ id: string; name: string; trashPath: string }>;
}

async function readStoredConfig(): Promise<StoredConfig> {
  return JSON.parse(await fs.readFile(path.join(box.data, 'config.json'), 'utf8')) as StoredConfig;
}

async function rewriteTrashPath(entryId: string, trashPath: string): Promise<void> {
  const config = await readStoredConfig();
  const record = config.trash.find((item) => item.id === entryId);
  if (!record) throw new Error(`找不到回收站记录 ${entryId}`);
  record.trashPath = trashPath;
  await fs.writeFile(path.join(box.data, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

async function reloadService(): Promise<SkillshelfService> {
  const service = new SkillshelfService({ homeDir: box.home, dataDir: box.data });
  await service.init();
  return service;
}

beforeEach(async () => {
  box = await createSandbox();
  await Promise.all(
    ['.claude', '.codex', '.dsh', '.workbuddy', '.cursor'].map((dir) => ensureDir(path.join(box.home, dir))),
  );
  await box.service.scan();
});

afterEach(async () => {
  await box?.cleanup();
});

describe('recycle bin', () => {
  it('moves a removed in-place local skill into the bin and restores it to its original location', async () => {
    const original = await writeSkill(box.skillsDir, 'restore-me', {
      files: { 'assets/note.txt': 'kept in trash\n' },
    });
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'restore-me')!;
    expect(skill).toBeTruthy();
    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const link = path.join(box.home, '.claude', 'skills', 'restore-me');
    expect(await pathExists(link)).toBe(true);

    const removed = await box.service.removeSkills({ skillIds: [skill.id] });
    expect(removed.results[0]).toMatchObject({ outcome: 'ok' });
    expect(await pathExists(original)).toBe(false);
    expect(await pathExists(link)).toBe(false);
    expect(removed.snapshot.skills.some((item) => item.id === skill.id)).toBe(false);
    expect(removed.snapshot.activations).toHaveLength(0);
    const entry = removed.snapshot.trash.find((item) => item.id === removed.results[0]?.trashId)!;
    expect(entry).toMatchObject({
      skillId: skill.id,
      name: 'restore-me',
      ownerScope: 'global',
      ownerScopeLabel: '全局',
      originalHomePath: skill.homePath,
    });
    expect(await pathExists(path.join(entry.trashPath, 'assets', 'note.txt'))).toBe(true);

    const restored = await box.service.restoreTrashEntry({ entryId: entry.id });
    expect(restored.message).toContain('重新纳入技能库');
    expect(restored.snapshot.trash).toHaveLength(0);
    expect(await pathExists(original)).toBe(true);
    expect(await fs.readFile(path.join(original, 'assets', 'note.txt'), 'utf8')).toBe('kept in trash\n');
    const returned = restored.snapshot.skills.find((item) => item.name === 'restore-me')!;
    expect(returned).toMatchObject({
      id: skill.id,
      origin: 'local',
      placement: 'in-place',
      ownerScope: 'global',
      homePath: await fs.realpath(original),
    });
    // Restoring brings the content back into the shelf; previous activations stay off.
    expect(restored.snapshot.activations).toHaveLength(0);

    const reenabled = await box.service.setActivation({
      skillId: returned.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(reenabled.verified).toBe(true);
    expect(await pathExists(link)).toBe(true);
  });

  it('restores managed local and managed workspace skills under their original ids and managed homes', async () => {
    await writeSkill(box.skillsDir, 'managed-local');
    const scanned = await box.service.scan();
    const local = scanned.skills.find((item) => item.name === 'managed-local')!;
    const adoptedLocal = await box.service.adoptSkill({ skillId: local.id });
    expect(adoptedLocal.verified).toBe(true);
    const managedLocalHome = adoptedLocal.snapshot.skills.find((item) => item.id === local.id)!.homePath;
    expect(managedLocalHome.startsWith(box.data)).toBe(true);

    const removedLocal = await box.service.removeSkills({ skillIds: [local.id] });
    const localTrash = removedLocal.snapshot.trash[0]!;
    expect(localTrash.originalHomePath).toBe(managedLocalHome);
    const restoredLocal = await box.service.restoreTrashEntry({ entryId: localTrash.id });
    expect(restoredLocal.snapshot.skills.find((item) => item.id === local.id)).toMatchObject({
      id: local.id,
      placement: 'managed',
      ownerScope: 'global',
      homePath: await fs.realpath(managedLocalHome),
    });

    const project = path.join(box.root, 'project-restore-managed');
    await writeSkill(path.join(project, '.claude', 'skills'), 'managed-workspace');
    const added = await box.service.addWorkspace({ path: project });
    const wsSkill = added.snapshot.skills.find((item) => item.name === 'managed-workspace')!;
    const adoptedWs = await box.service.adoptSkill({ skillId: wsSkill.id });
    expect(adoptedWs.verified).toBe(true);
    const managedWsHome = adoptedWs.snapshot.skills.find((item) => item.id === wsSkill.id)!.homePath;
    expect(managedWsHome.startsWith(box.data)).toBe(true);

    const removedWs = await box.service.removeSkills({ skillIds: [wsSkill.id] });
    const wsTrash = removedWs.snapshot.trash[0]!;
    expect(wsTrash).toMatchObject({ name: 'managed-workspace', ownerScope: added.workspaceId });
    const restoredWs = await box.service.restoreTrashEntry({ entryId: wsTrash.id });
    expect(restoredWs.snapshot.skills.find((item) => item.id === wsSkill.id)).toMatchObject({
      id: wsSkill.id,
      placement: 'managed',
      ownerScope: added.workspaceId,
      homePath: await fs.realpath(managedWsHome),
    });
    expect(restoredWs.snapshot.trash).toHaveLength(0);
  });

  it('keeps the trash entry when the original location is occupied and supports permanent deletion', async () => {
    await writeSkill(box.skillsDir, 'blocked-restore');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'blocked-restore')!;
    const removed = await box.service.removeSkills({ skillIds: [skill.id] });
    const entry = removed.snapshot.trash[0]!;

    const occupied = path.join(box.skillsDir, 'blocked-restore');
    await ensureDir(occupied);
    await fs.writeFile(path.join(occupied, 'occupant.txt'), 'stay\n', 'utf8');
    await expect(box.service.restoreTrashEntry({ entryId: entry.id })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await fs.readFile(path.join(occupied, 'occupant.txt'), 'utf8')).toBe('stay\n');
    expect(await pathExists(entry.trashPath)).toBe(true);
    expect((await box.service.scan()).trash).toHaveLength(1);

    const deleted = await box.service.deleteTrashEntry({ entryId: entry.id });
    expect(deleted.snapshot.trash).toHaveLength(0);
    expect(await pathExists(entry.trashPath)).toBe(false);
    expect(await fs.readFile(path.join(occupied, 'occupant.txt'), 'utf8')).toBe('stay\n');

    await writeSkill(box.skillsDir, 'empty-one');
    await writeSkill(box.skillsDir, 'empty-two');
    const both = await box.service.scan();
    const ids = both.skills.filter((item) => item.name.startsWith('empty-')).map((item) => item.id);
    const batchRemoved = await box.service.removeSkills({ skillIds: ids });
    expect(batchRemoved.snapshot.trash).toHaveLength(2);
    const trashPaths = batchRemoved.snapshot.trash.map((item) => item.trashPath);
    const emptied = await box.service.emptyTrash();
    expect(emptied.snapshot.trash).toHaveLength(0);
    for (const trashPath of trashPaths) {
      expect(await pathExists(trashPath)).toBe(false);
    }
    const emptyAgain = await box.service.emptyTrash();
    expect(emptyAgain.message).toContain('已经是空的');
  });

  it('rejects restoring a workspace skill after its workspace was removed, while still allowing permanent deletion', async () => {
    const project = path.join(box.root, 'project-trash-orphan');
    await writeSkill(path.join(project, '.claude', 'skills'), 'orphan-in-bin');
    const added = await box.service.addWorkspace({ path: project });
    const skill = added.snapshot.skills.find((item) => item.name === 'orphan-in-bin')!;
    const removed = await box.service.removeSkills({ skillIds: [skill.id] });
    const entry = removed.snapshot.trash[0]!;
    await box.service.removeWorkspace({ workspaceId: added.workspaceId });

    await expect(box.service.restoreTrashEntry({ entryId: entry.id })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await pathExists(entry.trashPath)).toBe(true);
    const cleaned = await box.service.deleteTrashEntry({ entryId: entry.id });
    expect(cleaned.snapshot.trash).toHaveLength(0);
    expect(await pathExists(entry.trashPath)).toBe(false);
  });

  it('rejects restoring when the same owner scope already has a skill with the same name', async () => {
    await writeSkill(box.skillsDir, 'clash-name');
    const scanned = await box.service.scan();
    const original = scanned.skills.find((item) => item.name === 'clash-name')!;
    await box.service.adoptSkill({ skillId: original.id });
    const removed = await box.service.removeSkills({ skillIds: [original.id] });
    const entry = removed.snapshot.trash[0]!;

    await writeSkill(box.skillsDir, 'clash-name');
    const occupied = await box.service.scan();
    expect(occupied.skills.some((item) => item.name === 'clash-name')).toBe(true);
    await expect(box.service.restoreTrashEntry({ entryId: entry.id })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await pathExists(entry.trashPath)).toBe(true);
    const after = await box.service.scan();
    expect(after.trash).toHaveLength(1);
    expect(after.skills.some((item) => item.name === 'clash-name')).toBe(true);
  });

  it('migrates directories left in ignoredLocalSkills into the recycle bin on startup', async () => {
    const legacyDir = await writeSkill(box.skillsDir, 'legacy-ignored');
    const config = {
      schemaVersion: 1,
      settings: {
        refreshIntervalMinutes: 0,
        closeToTray: true,
        theme: 'system',
        localDiscoveryDirs: [],
      },
      workspaces: [],
      customAgents: [],
      sources: [],
      remoteSkills: [],
      localSkills: [],
      managedWorkspaceSkills: [],
      activations: [],
      issues: [],
      trash: [],
      ignoredLocalSkills: [legacyDir],
    };
    await fs.writeFile(path.join(box.data, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    const service = new SkillshelfService({ homeDir: box.home, dataDir: box.data });
    const snapshot = await service.init();
    expect(snapshot.skills.some((item) => item.name === 'legacy-ignored')).toBe(false);
    expect(snapshot.trash).toHaveLength(1);
    const entry = snapshot.trash[0]!;
    expect(entry).toMatchObject({ name: 'legacy-ignored', originalHomePath: legacyDir });
    expect(await pathExists(legacyDir)).toBe(false);
    expect(await pathExists(path.join(entry.trashPath, 'SKILL.md'))).toBe(true);
    const saved = JSON.parse(await fs.readFile(path.join(box.data, 'config.json'), 'utf8')) as {
      ignoredLocalSkills: string[];
    };
    expect(saved.ignoredLocalSkills).toEqual([]);

    const restored = await service.restoreTrashEntry({ entryId: entry.id });
    expect(restored.snapshot.skills.some((item) => item.name === 'legacy-ignored')).toBe(true);
    expect(await pathExists(legacyDir)).toBe(true);
  });

  it('rejects deleting a trash entry whose stored path points outside the trash directory', async () => {
    await writeSkill(box.skillsDir, 'outside-delete');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'outside-delete')!;
    const removed = await box.service.removeSkills({ skillIds: [skill.id] });
    const entry = removed.snapshot.trash[0]!;

    const outsideDir = path.join(box.root, 'outside-delete-target');
    await ensureDir(outsideDir);
    await fs.writeFile(path.join(outsideDir, 'keep.txt'), 'outside stays\n', 'utf8');
    await rewriteTrashPath(entry.id, outsideDir);

    const service = await reloadService();
    await expect(service.deleteTrashEntry({ entryId: entry.id })).rejects.toMatchObject({
      code: 'FS_ERROR',
      message: '回收站项目路径不合法，拒绝删除。',
    });

    expect(await pathExists(outsideDir)).toBe(true);
    expect(await fs.readFile(path.join(outsideDir, 'keep.txt'), 'utf8')).toBe('outside stays\n');
    const snapshot = await service.scan();
    expect(snapshot.trash.map((item) => item.id)).toContain(entry.id);
    const stored = await readStoredConfig();
    expect(stored.trash.map((item) => item.id)).toContain(entry.id);
  });

  it('emptyTrash rejects an entry pointing outside the trash directory while still clearing valid entries', async () => {
    await writeSkill(box.skillsDir, 'empty-valid');
    await writeSkill(box.skillsDir, 'empty-outside');
    const scanned = await box.service.scan();
    const ids = scanned.skills
      .filter((item) => item.name === 'empty-valid' || item.name === 'empty-outside')
      .map((item) => item.id);
    expect(ids).toHaveLength(2);
    const removed = await box.service.removeSkills({ skillIds: ids });
    expect(removed.snapshot.trash).toHaveLength(2);
    const validEntry = removed.snapshot.trash.find((item) => item.name === 'empty-valid')!;
    const outsideEntry = removed.snapshot.trash.find((item) => item.name === 'empty-outside')!;

    const outsideDir = path.join(box.root, 'outside-empty-target');
    await ensureDir(outsideDir);
    await fs.writeFile(path.join(outsideDir, 'keep.txt'), 'outside stays\n', 'utf8');
    await rewriteTrashPath(outsideEntry.id, outsideDir);

    const service = await reloadService();
    const emptied = await service.emptyTrash();
    expect(emptied.snapshot.trash.map((item) => item.id)).toEqual([outsideEntry.id]);
    expect(emptied.message).toContain('已彻底删除 1 项');
    expect(emptied.message).toContain(`${outsideEntry.name}：路径不合法`);
    expect(await pathExists(validEntry.trashPath)).toBe(false);
    expect(await pathExists(outsideDir)).toBe(true);
    expect(await fs.readFile(path.join(outsideDir, 'keep.txt'), 'utf8')).toBe('outside stays\n');
    const stored = await readStoredConfig();
    expect(stored.trash.map((item) => item.id)).toEqual([outsideEntry.id]);
  });

  it('emptyTrash rejects an entry that resolves outside the trash directory through a directory link while still clearing valid entries', async (context) => {
    await writeSkill(box.skillsDir, 'empty-link-escape');
    await writeSkill(box.skillsDir, 'empty-link-valid');
    const scanned = await box.service.scan();
    const ids = scanned.skills
      .filter((item) => item.name === 'empty-link-escape' || item.name === 'empty-link-valid')
      .map((item) => item.id);
    expect(ids).toHaveLength(2);
    const removed = await box.service.removeSkills({ skillIds: ids });
    expect(removed.snapshot.trash).toHaveLength(2);
    const escapeEntry = removed.snapshot.trash.find((item) => item.name === 'empty-link-escape')!;
    const validEntry = removed.snapshot.trash.find((item) => item.name === 'empty-link-valid')!;

    const outsideDir = path.join(box.root, 'outside-empty-link-target');
    const victimDir = path.join(outsideDir, 'victim');
    await ensureDir(victimDir);
    await fs.writeFile(path.join(victimDir, 'sentinel.txt'), 'victim stays\n', 'utf8');
    await fs.writeFile(path.join(outsideDir, 'keep.txt'), 'outside stays\n', 'utf8');
    const linkPath = path.join(box.service.trashDir, 'empty-link-dir');
    try {
      await fs.symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      context.skip();
      return;
    }

    await rewriteTrashPath(escapeEntry.id, path.join(linkPath, 'victim'));
    const service = await reloadService();
    const emptied = await service.emptyTrash();
    expect(emptied.snapshot.trash.map((item) => item.id)).toEqual([escapeEntry.id]);
    expect(emptied.message).toContain('已彻底删除 1 项');
    expect(emptied.message).toContain(`${escapeEntry.name}：路径不合法`);
    expect(await pathExists(validEntry.trashPath)).toBe(false);
    expect(await pathExists(victimDir)).toBe(true);
    expect(await fs.readFile(path.join(victimDir, 'sentinel.txt'), 'utf8')).toBe('victim stays\n');
    expect(await fs.readFile(path.join(outsideDir, 'keep.txt'), 'utf8')).toBe('outside stays\n');
    const stored = await readStoredConfig();
    expect(stored.trash.map((item) => item.id)).toEqual([escapeEntry.id]);
  });

  it('rejects deleting a trash entry that resolves outside the trash directory through a directory link', async (context) => {
    await writeSkill(box.skillsDir, 'escape-link');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'escape-link')!;
    const removed = await box.service.removeSkills({ skillIds: [skill.id] });
    const entry = removed.snapshot.trash[0]!;

    const outsideDir = path.join(box.root, 'outside-link-target');
    const victimDir = path.join(outsideDir, 'victim');
    await ensureDir(victimDir);
    await fs.writeFile(path.join(outsideDir, 'keep.txt'), 'outside stays\n', 'utf8');
    const linkPath = path.join(box.service.trashDir, 'escape-link-dir');
    try {
      await fs.symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      context.skip();
      return;
    }

    await rewriteTrashPath(entry.id, path.join(linkPath, 'victim'));
    const service = await reloadService();
    await expect(service.deleteTrashEntry({ entryId: entry.id })).rejects.toMatchObject({
      code: 'FS_ERROR',
      message: '回收站项目路径不合法，拒绝删除。',
    });

    expect(await pathExists(victimDir)).toBe(true);
    expect(await fs.readFile(path.join(outsideDir, 'keep.txt'), 'utf8')).toBe('outside stays\n');
    const snapshot = await service.scan();
    expect(snapshot.trash.map((item) => item.id)).toContain(entry.id);
  });

  it('drops trash records whose directories are already missing without failing', async () => {
    await writeSkill(box.skillsDir, 'missing-trash-dir');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'missing-trash-dir')!;
    const removed = await box.service.removeSkills({ skillIds: [skill.id] });
    const entry = removed.snapshot.trash[0]!;
    await fs.rm(entry.trashPath, { recursive: true, force: true });
    expect(await pathExists(entry.trashPath)).toBe(false);

    const deleted = await box.service.deleteTrashEntry({ entryId: entry.id });
    expect(deleted.snapshot.trash).toHaveLength(0);
    expect(deleted.message).toContain('已彻底删除');
    const storedAfterDelete = await readStoredConfig();
    expect(storedAfterDelete.trash).toHaveLength(0);

    await writeSkill(box.skillsDir, 'missing-trash-empty');
    const rescanned = await box.service.scan();
    const second = rescanned.skills.find((item) => item.name === 'missing-trash-empty')!;
    const secondRemoved = await box.service.removeSkills({ skillIds: [second.id] });
    const secondEntry = secondRemoved.snapshot.trash[0]!;
    await fs.rm(secondEntry.trashPath, { recursive: true, force: true });

    const emptied = await box.service.emptyTrash();
    expect(emptied.snapshot.trash).toHaveLength(0);
    expect(emptied.message).toContain('彻底删除 1 项');
    expect(emptied.message).not.toContain('未能删除');
  });

  it('rejects deleting or emptying a trash entry whose stored path is itself a directory link pointing outside the trash directory', async (context) => {
    await writeSkill(box.skillsDir, 'link-self-entry');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'link-self-entry')!;
    const removed = await box.service.removeSkills({ skillIds: [skill.id] });
    const entry = removed.snapshot.trash[0]!;

    const outsideDir = path.join(box.root, 'outside-link-self-target');
    const victimDir = path.join(outsideDir, 'victim');
    await ensureDir(victimDir);
    await fs.writeFile(path.join(victimDir, 'sentinel.txt'), 'victim stays\n', 'utf8');
    await fs.writeFile(path.join(outsideDir, 'keep.txt'), 'outside stays\n', 'utf8');
    const linkPath = path.join(box.service.trashDir, 'link-self-dir');
    try {
      await fs.symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      context.skip();
      return;
    }

    await rewriteTrashPath(entry.id, linkPath);
    const service = await reloadService();
    await expect(service.deleteTrashEntry({ entryId: entry.id })).rejects.toMatchObject({
      code: 'FS_ERROR',
      message: '回收站项目路径不合法，拒绝删除。',
    });
    expect(await pathExists(victimDir)).toBe(true);
    expect(await fs.readFile(path.join(victimDir, 'sentinel.txt'), 'utf8')).toBe('victim stays\n');
    expect(await fs.readFile(path.join(outsideDir, 'keep.txt'), 'utf8')).toBe('outside stays\n');
    const snapshot = await service.scan();
    expect(snapshot.trash.map((item) => item.id)).toContain(entry.id);
    const storedAfterDelete = await readStoredConfig();
    expect(storedAfterDelete.trash.map((item) => item.id)).toContain(entry.id);

    const emptied = await service.emptyTrash();
    expect(emptied.snapshot.trash.map((item) => item.id)).toEqual([entry.id]);
    expect(emptied.message).toContain('已彻底删除 0 项');
    expect(emptied.message).toContain(`${entry.name}：路径不合法`);
    expect(await pathExists(victimDir)).toBe(true);
    expect(await fs.readFile(path.join(victimDir, 'sentinel.txt'), 'utf8')).toBe('victim stays\n');
    expect(await fs.readFile(path.join(outsideDir, 'keep.txt'), 'utf8')).toBe('outside stays\n');
    const storedAfterEmpty = await readStoredConfig();
    expect(storedAfterEmpty.trash.map((item) => item.id)).toEqual([entry.id]);
  });
});
