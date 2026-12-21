import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SkillshelfService } from '../../src/core/service';
import { ALL_SCOPE, shelfSkillsForScope, skillsForView } from '../../src/renderer/src/lib/derive';
import { createSandbox, ensureDir, pathExists, writeSkill, type Sandbox } from '../helpers/fixtures';

let box: Sandbox;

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

describe('same-name skill copies', () => {
  it('stops only the copy an Agent reads and re-enables it back to that same copy', async () => {
    const project = path.join(box.root, 'project-multi-copy');
    const sharedCopy = await writeSkill(path.join(project, '.agents', 'skills'), 'acestep', {
      description: 'Shared copy.',
      files: { 'notes.txt': 'shared\n' },
    });
    const claudeCopy = await writeSkill(path.join(project, '.claude', 'skills'), 'acestep', {
      description: 'Claude copy.',
      files: { 'notes.txt': 'claude\n' },
    });
    const sharedReal = await fs.realpath(sharedCopy);
    const claudeReal = await fs.realpath(claudeCopy);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'acestep')!;

    const adopted = await box.service.adoptSkill({ skillId: skill.id, agentId: 'claude-code' });
    expect(adopted.verified).toBe(true);
    expect(adopted.outcome).toBe('inactive');
    expect(adopted.stoppedAgents).toEqual([{ agentId: 'claude-code', agentName: 'Claude Code' }]);
    expect(adopted.originPath).toBe(claudeReal);
    expect(await pathExists(claudeCopy)).toBe(false);
    expect((await fs.lstat(sharedCopy)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(sharedCopy, 'notes.txt'), 'utf8')).toBe('shared\n');

    const extraManaged = path.join(box.data, 'library', 'workspaces', ws, 'acestep--claude');
    expect(adopted.managedHomePath).toBe(await fs.realpath(extraManaged));
    expect(await fs.readFile(path.join(extraManaged, 'notes.txt'), 'utf8')).toBe('claude\n');

    const after = adopted.snapshot;
    const row = after.skills.find((item) => item.id === skill.id)!;
    expect(after.skills.filter((item) => item.name === 'acestep')).toHaveLength(1);
    expect(row.homePath).toBe(sharedReal);
    expect(row.description).toBe('Shared copy.');
    expect(row.copies).toHaveLength(2);
    expect(row.copies.find((copy) => copy.path === sharedReal)).toMatchObject({ managed: false });
    const managedCopy = row.copies.find((copy) => copy.managed)!;
    expect(managedCopy.path).toBe(await fs.realpath(extraManaged));
    expect(managedCopy.originPath).toBe(claudeReal);

    expect(after.effective[skill.id]!['dsh']![ws]).toMatchObject({ visible: true, status: 'available', via: 'native' });
    expect(after.effective[skill.id]!['codex']![ws]).toMatchObject({ visible: true, status: 'available', via: 'native' });
    expect(after.effective[skill.id]!['claude-code']![ws]).toMatchObject({ visible: false, status: 'not-visible' });
    expect(after.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);

    // Re-enabling Claude links back to Claude's own managed copy, not to the shared one.
    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: ws,
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const claudeLink = path.join(project, '.claude', 'skills', 'acestep');
    expect((await fs.lstat(claudeLink)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(claudeLink)).toBe(await fs.realpath(extraManaged));
    expect(await fs.readFile(path.join(claudeLink, 'notes.txt'), 'utf8')).toBe('claude\n');
    expect(enabled.snapshot.effective[skill.id]!['claude-code']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'workspace',
    });
    expect(enabled.snapshot.effective[skill.id]!['dsh']![ws]).toMatchObject({ visible: true, via: 'native' });
    expect((await fs.lstat(sharedCopy)).isDirectory()).toBe(true);

    // Disabling removes only the link.
    const disabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: ws,
      enabled: false,
    });
    expect(disabled.verified).toBe(true);
    expect(await pathExists(claudeLink)).toBe(false);
    expect(await pathExists(extraManaged)).toBe(true);
    expect(await pathExists(sharedCopy)).toBe(true);
  });

  it('undoes an extra-copy adoption by moving that copy and its projections back', async () => {
    const project = path.join(box.root, 'project-undo-copy');
    const sharedCopy = await writeSkill(path.join(project, '.agents', 'skills'), 'acestep', {
      description: 'Shared copy.',
    });
    const claudeCopy = await writeSkill(path.join(project, '.claude', 'skills'), 'acestep', {
      description: 'Claude copy.',
    });
    const claudeReal = await fs.realpath(claudeCopy);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'acestep')!;
    const adopted = await box.service.adoptSkill({ skillId: skill.id, agentId: 'claude-code' });
    expect(adopted.undoToken).toBeTruthy();
    const extraManaged = path.join(box.data, 'library', 'workspaces', ws, 'acestep--claude');
    expect(await pathExists(extraManaged)).toBe(true);

    const undone = await box.service.undo({ undoToken: adopted.undoToken! });
    expect(undone.verified).toBe(true);
    expect(undone.message).toContain('已撤销');
    expect(await pathExists(extraManaged)).toBe(false);
    expect((await fs.lstat(claudeCopy)).isDirectory()).toBe(true);
    expect((await fs.lstat(claudeCopy)).isSymbolicLink()).toBe(false);
    expect(await fs.readFile(path.join(claudeCopy, 'SKILL.md'), 'utf8')).toContain('Claude copy.');
    expect((await fs.lstat(sharedCopy)).isDirectory()).toBe(true);
    const row = undone.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(row.copies).toHaveLength(2);
    expect(row.copies.every((copy) => !copy.managed)).toBe(true);
    expect(row.copies.map((copy) => copy.path)).toContain(claudeReal);
    expect(undone.snapshot.effective[skill.id]!['claude-code']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
  });

  it('stops every Agent reading a shared directory together and reports them in the result', async () => {
    const project = path.join(box.root, 'project-shared-owner');
    const sharedCopy = await writeSkill(path.join(project, '.agents', 'skills'), 'shared-skill');
    const sharedReal = await fs.realpath(sharedCopy);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'shared-skill')!;
    expect(added.snapshot.effective[skill.id]!['dsh']![ws]?.winner?.matchedCopyPath).toBe(sharedReal);
    expect(added.snapshot.effective[skill.id]!['codex']![ws]?.winner?.matchedCopyPath).toBe(sharedReal);

    const adopted = await box.service.adoptSkill({ skillId: skill.id, agentId: 'dsh' });
    expect(adopted.verified).toBe(true);
    expect(adopted.stoppedAgents.map((item) => item.agentId).sort()).toEqual(['codex', 'dsh']);
    expect(adopted.message).toContain('DSH');
    expect(adopted.message).toContain('Codex');
    expect(adopted.message).toContain('同一个目录');
    expect(await pathExists(sharedCopy)).toBe(false);
    expect(await pathExists(path.join(project, '.agents', 'skills'))).toBe(true);
    const managedHome = path.join(box.data, 'library', 'workspaces', ws, 'shared-skill');
    expect(adopted.managedHomePath).toBe(await fs.realpath(managedHome));
    expect(adopted.snapshot.effective[skill.id]!['dsh']![ws]).toMatchObject({ visible: false });
    expect(adopted.snapshot.effective[skill.id]!['codex']![ws]).toMatchObject({ visible: false });

    // Re-enabling writes links in each Agent's own root; the shared folder stays empty.
    const dshEnabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'dsh',
      scopeKey: ws,
      enabled: true,
    });
    expect(dshEnabled.verified).toBe(true);
    const dshLink = path.join(project, '.dsh', 'skills', 'shared-skill');
    expect(await fs.realpath(dshLink)).toBe(await fs.realpath(managedHome));
    expect(await pathExists(path.join(project, '.agents', 'skills', 'shared-skill'))).toBe(false);
    expect(dshEnabled.snapshot.effective[skill.id]!['codex']![ws]).toMatchObject({ visible: false });

    const codexEnabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: ws,
      enabled: true,
    });
    expect(codexEnabled.verified).toBe(true);
    const codexLink = path.join(project, '.codex', 'skills', 'shared-skill');
    expect(await fs.realpath(codexLink)).toBe(await fs.realpath(managedHome));
    expect(await pathExists(path.join(project, '.agents', 'skills', 'shared-skill'))).toBe(false);
    expect(codexEnabled.snapshot.effective[skill.id]!['codex']![ws]).toMatchObject({
      visible: true,
      via: 'workspace',
    });
  });

  it('stops both Agents sharing a global shared root and can undo it', async () => {
    const sharedGlobal = await writeSkill(box.skillsDir, 'global-shared');
    const rescanned = await box.service.scan();
    const skill = rescanned.skills.find((item) => item.name === 'global-shared')!;
    expect(skill.ownerScope).toBe('global');
    expect(rescanned.effective[skill.id]!['dsh']!.global).toMatchObject({ via: 'native' });
    expect(rescanned.effective[skill.id]!['codex']!.global).toMatchObject({ via: 'native' });

    const adopted = await box.service.adoptSkill({ skillId: skill.id, agentId: 'dsh' });
    expect(adopted.verified).toBe(true);
    expect(adopted.stoppedAgents.map((item) => item.agentId).sort()).toEqual(['codex', 'dsh']);
    expect(await pathExists(sharedGlobal)).toBe(false);
    const managedHome = path.join(box.data, 'library', 'local', 'global-shared');
    expect(adopted.managedHomePath).toBe(await fs.realpath(managedHome));
    expect(adopted.snapshot.effective[skill.id]!['codex']!.global).toMatchObject({ visible: false });

    const undone = await box.service.undo({ undoToken: adopted.undoToken! });
    expect(undone.verified).toBe(true);
    expect(undone.message).toContain('DSH');
    expect(undone.message).toContain('Codex');
    expect(undone.message).toContain('恢复原位可见');
    expect((await fs.lstat(sharedGlobal)).isDirectory()).toBe(true);
    expect(await pathExists(managedHome)).toBe(false);
    const row = undone.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(row.copies).toHaveLength(1);
    expect(row.copies[0]).toMatchObject({ managed: false });
    expect(undone.snapshot.effective[skill.id]!['dsh']!.global).toMatchObject({ via: 'native' });
    expect(undone.snapshot.effective[skill.id]!['codex']!.global).toMatchObject({ via: 'native' });
  });

  it('keeps extra managed copies grouped, primary stable and trash extras intact after a restart', async () => {
    const project = path.join(box.root, 'project-restart-copies');
    const sharedCopy = await writeSkill(path.join(project, '.agents', 'skills'), 'acestep', {
      description: 'Shared copy.',
    });
    const claudeCopy = await writeSkill(path.join(project, '.claude', 'skills'), 'acestep', {
      description: 'Claude copy.',
    });
    const sharedReal = await fs.realpath(sharedCopy);
    const claudeReal = await fs.realpath(claudeCopy);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'acestep')!;
    const adopted = await box.service.adoptSkill({ skillId: skill.id, agentId: 'claude-code' });
    expect(adopted.verified).toBe(true);

    const restarted = new SkillshelfService({ homeDir: box.home, dataDir: box.data });
    const snapshot = await restarted.init();
    const rows = snapshot.skills.filter((item) => item.name === 'acestep');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(skill.id);
    expect(rows[0]!.homePath).toBe(sharedReal);
    expect(rows[0]!.description).toBe('Shared copy.');
    expect(rows[0]!.duplicates).toEqual([]);
    expect(rows[0]!.copies).toHaveLength(2);
    expect(rows[0]!.copies[0]).toMatchObject({ path: sharedReal, managed: false });
    expect(rows[0]!.copies[1]).toMatchObject({ path: expect.stringContaining('acestep--claude'), originPath: claudeReal });
    expect(snapshot.diagnostics.some((item) => item.code === 'duplicate-local')).toBe(false);
    expect(snapshot.effective[skill.id]!['claude-code']![ws]).toMatchObject({ visible: false });

    const removed = await restarted.removeSkills({ skillIds: [skill.id] });
    const entry = removed.snapshot.trash[0]!;
    expect(entry.extraCopies).toHaveLength(1);
    const restartedAgain = new SkillshelfService({ homeDir: box.home, dataDir: box.data });
    const afterRestart = await restartedAgain.init();
    expect(afterRestart.trash[0]?.extraCopies).toHaveLength(1);
    const restored = await restartedAgain.restoreTrashEntry({ entryId: entry.id });
    expect((await fs.lstat(sharedCopy)).isDirectory()).toBe(true);
    // The managed extra copy goes back into the library and keeps its record.
    expect(await pathExists(path.join(box.data, 'library', 'workspaces', ws, 'acestep--claude'))).toBe(true);
    const restoredRows = restored.snapshot.skills.filter((item) => item.name === 'acestep');
    expect(restoredRows).toHaveLength(1);
    expect(restoredRows[0]!.id).toBe(skill.id);
    expect(restoredRows[0]!.copies).toHaveLength(2);
    expect(restoredRows[0]!.copies.some((copy) => copy.originPath === claudeReal)).toBe(true);
  });

  it('keeps the primary record when the other global copy is adopted first', async () => {
    const sharedGlobal = await writeSkill(box.skillsDir, 'global-twin', { description: 'Shared global.' });
    const workbuddyGlobal = await writeSkill(path.join(box.home, '.workbuddy', 'skills'), 'global-twin', {
      description: 'WorkBuddy global.',
    });
    const sharedReal = await fs.realpath(sharedGlobal);
    const workbuddyReal = await fs.realpath(workbuddyGlobal);
    const rescanned = await box.service.scan();
    const skill = rescanned.skills.find((item) => item.name === 'global-twin')!;
    expect(skill.homePath).toBe(sharedReal);
    expect(skill.copies).toHaveLength(2);

    // WorkBuddy reads only its own copy, so this adopts the non-primary copy first.
    const adoptedExtra = await box.service.adoptSkill({ skillId: skill.id, agentId: 'workbuddy' });
    expect(adoptedExtra.verified).toBe(true);
    expect(adoptedExtra.adoptedCopies).toHaveLength(1);
    expect(adoptedExtra.originPath).toBe(workbuddyReal);
    expect(await pathExists(path.join(box.data, 'library', 'local', 'global-twin--workbuddy'))).toBe(true);

    // DSH reads the shared copy, adopting the primary record after the extra one.
    const adoptedPrimary = await box.service.adoptSkill({ skillId: skill.id, agentId: 'dsh' });
    expect(adoptedPrimary.verified).toBe(true);
    expect(adoptedPrimary.adoptedCopies).toHaveLength(1);
    expect(await pathExists(path.join(box.data, 'library', 'local', 'global-twin'))).toBe(true);

    const restarted = new SkillshelfService({ homeDir: box.home, dataDir: box.data });
    const snapshot = await restarted.init();
    const rows = snapshot.skills.filter((item) => item.name === 'global-twin');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(skill.id);
    expect(rows[0]!.homePath).toBe(await fs.realpath(path.join(box.data, 'library', 'local', 'global-twin')));
    expect(rows[0]!.description).toBe('Shared global.');
    expect(rows[0]!.duplicates).toEqual([]);
    expect(rows[0]!.copies).toHaveLength(2);
    expect(rows[0]!.copies.every((copy) => copy.managed)).toBe(true);
    expect(snapshot.diagnostics.some((item) => item.code === 'duplicate-local')).toBe(false);
  });

  it('stops every directly read copy of the clicked Agent and reports the directory count', async () => {
    const project = path.join(box.root, 'project-twin-sources');
    const dshCopy = await writeSkill(path.join(project, '.dsh', 'skills'), 'twin', { description: 'DSH copy.' });
    const sharedCopy = await writeSkill(path.join(project, '.agents', 'skills'), 'twin', {
      description: 'Shared copy.',
    });
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'twin')!;
    expect(skill.copies).toHaveLength(2);
    expect(added.snapshot.effective[skill.id]!['dsh']![ws]?.presences.filter((p) => p.kind === 'native')).toHaveLength(2);

    const adopted = await box.service.adoptSkill({ skillId: skill.id, agentId: 'dsh' });
    expect(adopted.verified).toBe(true);
    expect(adopted.adoptedCopies).toHaveLength(2);
    expect(adopted.stoppedAgents.map((item) => item.agentId).sort()).toEqual(['codex', 'dsh']);
    expect(adopted.message).toContain('共迁入 2 个目录');
    expect(await pathExists(dshCopy)).toBe(false);
    expect(await pathExists(sharedCopy)).toBe(false);
    expect(adopted.snapshot.effective[skill.id]!['dsh']![ws]).toMatchObject({ visible: false });
    expect(adopted.snapshot.effective[skill.id]!['codex']![ws]).toMatchObject({ visible: false });
  });

  it('drops a missing trash copy from the entry instead of orphaning the others', async () => {
    const project = path.join(box.root, 'project-partial-trash');
    const sharedCopy = await writeSkill(path.join(project, '.agents', 'skills'), 'partial-trash', {
      description: 'Shared copy.',
    });
    const claudeCopy = await writeSkill(path.join(project, '.claude', 'skills'), 'partial-trash', {
      description: 'Claude copy.',
    });
    const added = await box.service.addWorkspace({ path: project });
    const skill = added.snapshot.skills.find((item) => item.name === 'partial-trash')!;
    const removed = await box.service.removeSkills({ skillIds: [skill.id] });
    const entry = removed.snapshot.trash[0]!;
    const extraTrashPath = entry.extraCopies![0]!.trashPath;
    await fs.rm(extraTrashPath, { recursive: true, force: true });

    const rescanned = await box.service.scan();
    expect(rescanned.trash).toHaveLength(1);
    expect(rescanned.trash[0]!.id).toBe(entry.id);
    expect(rescanned.trash[0]!.extraCopies).toBeUndefined();

    const restored = await box.service.restoreTrashEntry({ entryId: entry.id });
    expect((await fs.lstat(sharedCopy)).isDirectory()).toBe(true);
    expect(await pathExists(claudeCopy)).toBe(false);
    expect(restored.snapshot.trash).toHaveLength(0);
    expect(restored.snapshot.skills.find((item) => item.name === 'partial-trash')?.copies).toHaveLength(1);
  });

  it('removes and restores every directory of a multi-copy skill together', async () => {
    const project = path.join(box.root, 'project-remove-copies');
    const sharedCopy = await writeSkill(path.join(project, '.agents', 'skills'), 'multi-remove', {
      description: 'Shared copy.',
    });
    const claudeCopy = await writeSkill(path.join(project, '.claude', 'skills'), 'multi-remove', {
      description: 'Claude copy.',
    });
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'multi-remove')!;

    const removed = await box.service.removeSkills({ skillIds: [skill.id] });
    expect(removed.results[0]).toMatchObject({ outcome: 'ok' });
    expect(await pathExists(sharedCopy)).toBe(false);
    expect(await pathExists(claudeCopy)).toBe(false);
    const entry = removed.snapshot.trash[0]!;
    expect(entry.extraCopies).toHaveLength(1);
    expect(await pathExists(path.join(entry.trashPath, 'SKILL.md'))).toBe(true);
    expect(await pathExists(path.join(entry.extraCopies![0]!.trashPath, 'SKILL.md'))).toBe(true);
    expect(removed.snapshot.skills.some((item) => item.name === 'multi-remove')).toBe(false);

    const restored = await box.service.restoreTrashEntry({ entryId: entry.id });
    expect((await fs.lstat(sharedCopy)).isDirectory()).toBe(true);
    expect((await fs.lstat(claudeCopy)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(sharedCopy, 'SKILL.md'), 'utf8')).toContain('Shared copy.');
    expect(await fs.readFile(path.join(claudeCopy, 'SKILL.md'), 'utf8')).toContain('Claude copy.');
    const rows = restored.snapshot.skills.filter((item) => item.name === 'multi-remove');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ownerScope).toBe(ws);
    expect(rows[0]!.copies).toHaveLength(2);
    expect(restored.snapshot.trash).toHaveLength(0);

    const removedAgain = await box.service.removeSkills({ skillIds: [rows[0]!.id] });
    const entryAgain = removedAgain.snapshot.trash[0]!;
    const extraTrashPath = entryAgain.extraCopies![0]!.trashPath;
    const deleted = await box.service.deleteTrashEntry({ entryId: entryAgain.id });
    expect(deleted.snapshot.trash).toHaveLength(0);
    expect(await pathExists(entryAgain.trashPath)).toBe(false);
    expect(await pathExists(extraTrashPath)).toBe(false);
  });

  it('keeps the skill on its workspace shelf while another in-place copy is still read by an Agent', async () => {
    const project = path.join(box.root, 'project-shelf-copies');
    const sharedCopy = await writeSkill(path.join(project, '.agents', 'skills'), 'browse', { description: 'Shared.' });
    await writeSkill(path.join(project, '.claude', 'skills'), 'browse', { description: 'Claude.' });
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'browse')!;

    const adopted = await box.service.adoptSkill({ skillId: skill.id, agentId: 'dsh' });
    expect(adopted.verified).toBe(true);
    const row = adopted.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(row.placement).toBe('managed');
    expect(row.copies.filter((copy) => !copy.managed)).toHaveLength(1);
    expect(adopted.snapshot.effective[skill.id]!['claude-code']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
    expect(shelfSkillsForScope(adopted.snapshot, ws).map((item) => item.id)).toEqual([skill.id]);

    const second = await box.service.adoptSkill({ skillId: skill.id, agentId: 'claude-code' });
    expect(second.verified).toBe(true);
    expect(second.snapshot.skills.find((item) => item.id === skill.id)!.copies.every((copy) => copy.managed)).toBe(true);
    expect(shelfSkillsForScope(second.snapshot, ws)).toEqual([]);
    expect(skillsForView(second.snapshot, ALL_SCOPE).map((item) => item.id)).toEqual([skill.id]);
    expect(await pathExists(sharedCopy)).toBe(false);
  });
});
