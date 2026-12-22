import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

function relation(snapshot: Awaited<ReturnType<Sandbox['service']['getSnapshot']>>, skillId: string, agentId: string, scopeKey: string) {
  return snapshot.activations.find(
    (item) => item.skillId === skillId && item.agentId === agentId && item.scopeKey === scopeKey,
  );
}

async function addNamedWorkspace(dirName: string, name: string): Promise<{ path: string; ws: string }> {
  const project = path.join(box.root, dirName);
  await ensureDir(project);
  const added = await box.service.addWorkspace({ path: project, name });
  return { path: project, ws: added.workspaceId };
}

describe('multi-scope activation', () => {
  it('keeps each scope independent: one skill can be active globally and in several workspaces for different Agents', async () => {
    await writeSkill(box.skillsDir, 'scoped-skill');
    const film = await addNamedWorkspace('project-film', 'Film');
    const design = await addNamedWorkspace('project-design', 'Design');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'scoped-skill')!;
    expect(skill.placement).toBe('in-place');
    expect(skill.ownerScope).toBe('global');

    const adopted = await box.service.adoptSkill({ skillId: skill.id });
    expect(adopted.verified).toBe(true);
    const managedHome = adopted.snapshot.skills.find((item) => item.id === skill.id)!.homePath;
    expect(managedHome.startsWith(box.data)).toBe(true);

    // Claude only globally; Codex in Film; Cursor in Design and Film.
    const claudeGlobal = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(claudeGlobal.verified).toBe(true);
    expect(claudeGlobal.snapshot.effective[skill.id]!['claude-code']!.global).toMatchObject({
      visible: true,
      status: 'available',
      via: 'global',
    });
    // Global activation applies to every workspace.
    expect(claudeGlobal.snapshot.effective[skill.id]!['claude-code']![film.ws]).toMatchObject({
      visible: true,
      via: 'global',
    });
    expect(await fs.realpath(path.join(box.home, '.claude', 'skills', 'scoped-skill'))).toBe(managedHome);

    const codexFilm = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: film.ws,
      enabled: true,
    });
    expect(codexFilm.verified).toBe(true);
    expect(codexFilm.snapshot.effective[skill.id]!['codex']![film.ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'workspace',
    });
    expect(codexFilm.snapshot.effective[skill.id]!['codex']!.global.visible).toBe(false);
    expect(codexFilm.snapshot.effective[skill.id]!['codex']![design.ws].visible).toBe(false);
    expect(await fs.realpath(path.join(film.path, '.codex', 'skills', 'scoped-skill'))).toBe(managedHome);

    const cursorDesign = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'cursor',
      scopeKey: design.ws,
      enabled: true,
    });
    expect(cursorDesign.verified).toBe(true);
    const cursorFilm = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'cursor',
      scopeKey: film.ws,
      enabled: true,
    });
    expect(cursorFilm.verified).toBe(true);
    expect(cursorFilm.snapshot.activations.filter((item) => item.agentId === 'cursor' && item.skillId === skill.id)).toHaveLength(2);
    expect(await fs.realpath(path.join(design.path, '.cursor', 'skills', 'scoped-skill'))).toBe(managedHome);
    expect(await fs.realpath(path.join(film.path, '.cursor', 'skills', 'scoped-skill'))).toBe(managedHome);

    // Still global for Claude, Film for Codex, Design + Film for Cursor.
    const snapshot = cursorFilm.snapshot;
    expect(relation(snapshot, skill.id, 'claude-code', 'global')?.status).toBe('active');
    expect(relation(snapshot, skill.id, 'codex', film.ws)?.status).toBe('active');
    expect(relation(snapshot, skill.id, 'cursor', design.ws)?.status).toBe('active');
    expect(relation(snapshot, skill.id, 'cursor', film.ws)?.status).toBe('active');
    expect(snapshot.activations.filter((item) => item.skillId === skill.id)).toHaveLength(4);

    // Disabling one scope leaves every other scope untouched.
    const disabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: film.ws,
      enabled: false,
    });
    expect(disabled.verified).toBe(true);
    expect(await pathExists(path.join(film.path, '.codex', 'skills', 'scoped-skill'))).toBe(false);
    expect(await fs.realpath(path.join(box.home, '.claude', 'skills', 'scoped-skill'))).toBe(managedHome);
    expect(await pathExists(path.join(design.path, '.cursor', 'skills', 'scoped-skill'))).toBe(true);
    expect(await pathExists(path.join(film.path, '.cursor', 'skills', 'scoped-skill'))).toBe(true);
    expect(disabled.snapshot.activations.filter((item) => item.skillId === skill.id)).toHaveLength(3);
  });

  it('rejects the same Agent active both globally and in a workspace, and moves it in one confirmable step', async () => {
    await writeSkill(box.skillsDir, 'conflict-skill');
    const film = await addNamedWorkspace('project-conflict', 'Film');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'conflict-skill')!;
    await box.service.adoptSkill({ skillId: skill.id });

    const globalEnable = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(globalEnable.verified).toBe(true);
    const globalLink = path.join(box.home, '.claude', 'skills', 'conflict-skill');
    const projectLink = path.join(film.path, '.claude', 'skills', 'conflict-skill');

    // A plain enable is rejected with a synchronous conflict error and leaves both scopes unchanged.
    await expect(
      box.service.setActivation({ skillId: skill.id, agentId: 'claude-code', scopeKey: film.ws, enabled: true }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await pathExists(projectLink)).toBe(false);
    expect(await pathExists(globalLink)).toBe(true);
    const afterReject = await box.service.getSnapshot();
    expect(relation(afterReject, skill.id, 'claude-code', 'global')?.status).toBe('active');
    expect(relation(afterReject, skill.id, 'claude-code', film.ws)).toBeUndefined();

    // Confirming the move disables global for this Agent and enables the workspace in one step.
    const moved = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: film.ws,
      enabled: true,
      replaceConflicts: true,
    });
    expect(moved.verified).toBe(true);
    expect(moved.outcome).toBe('active');
    expect(moved.message).toContain('全局');
    expect(moved.undoToken).toBeTruthy();
    expect(await pathExists(globalLink)).toBe(false);
    expect(await pathExists(projectLink)).toBe(true);
    expect(relation(moved.snapshot, skill.id, 'claude-code', 'global')).toBeUndefined();
    expect(relation(moved.snapshot, skill.id, 'claude-code', film.ws)?.status).toBe('active');
    expect(moved.snapshot.effective[skill.id]!['claude-code']!.global.visible).toBe(false);
    expect(moved.snapshot.effective[skill.id]!['claude-code']![film.ws]).toMatchObject({
      visible: true,
      via: 'workspace',
    });

    // Undo restores the previous scope: global again, workspace link removed.
    const undone = await box.service.undo({ undoToken: moved.undoToken! });
    expect(undone.verified).toBe(true);
    expect(await pathExists(globalLink)).toBe(true);
    expect(await pathExists(projectLink)).toBe(false);
    expect(relation(undone.snapshot, skill.id, 'claude-code', 'global')?.status).toBe('active');
    expect(relation(undone.snapshot, skill.id, 'claude-code', film.ws)).toBeUndefined();

    // The same Agent may be active in several workspaces; moving to global disables all of them.
    const design = await addNamedWorkspace('project-conflict-design', 'Design');
    const inFilm = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: film.ws,
      enabled: true,
      replaceConflicts: true,
    });
    expect(inFilm.verified).toBe(true);
    const inDesign = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: design.ws,
      enabled: true,
    });
    expect(inDesign.verified).toBe(true);
    expect(await pathExists(path.join(design.path, '.claude', 'skills', 'conflict-skill'))).toBe(true);

    const backToGlobal = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
      replaceConflicts: true,
    });
    expect(backToGlobal.verified).toBe(true);
    expect(backToGlobal.undoToken).toBeTruthy();
    expect(await pathExists(globalLink)).toBe(true);
    expect(await pathExists(projectLink)).toBe(false);
    expect(await pathExists(path.join(design.path, '.claude', 'skills', 'conflict-skill'))).toBe(false);
    expect(backToGlobal.snapshot.activations.filter((item) => item.agentId === 'claude-code' && item.skillId === skill.id)).toHaveLength(1);
    expect(relation(backToGlobal.snapshot, skill.id, 'claude-code', 'global')?.status).toBe('active');

    // Undo of that move restores both workspace activations and removes the global one.
    const undoneBack = await box.service.undo({ undoToken: backToGlobal.undoToken! });
    expect(undoneBack.verified).toBe(true);
    expect(await pathExists(globalLink)).toBe(false);
    expect(relation(undoneBack.snapshot, skill.id, 'claude-code', film.ws)?.status).toBe('active');
    expect(relation(undoneBack.snapshot, skill.id, 'claude-code', design.ws)?.status).toBe('active');
    expect(relation(undoneBack.snapshot, skill.id, 'claude-code', 'global')).toBeUndefined();
    expect(await pathExists(path.join(film.path, '.claude', 'skills', 'conflict-skill'))).toBe(true);
    expect(await pathExists(path.join(design.path, '.claude', 'skills', 'conflict-skill'))).toBe(true);
  });

  it('enables a workspace-owned skill in global and other workspaces only after adopting its in-place Home', async () => {
    const film = await addNamedWorkspace('project-owned-film', 'Film');
    const design = await addNamedWorkspace('project-owned-design', 'Design');
    await writeSkill(path.join(film.path, '.claude', 'skills'), 'proj-skill');
    const added = await box.service.scan();
    const skill = added.skills.find((item) => item.name === 'proj-skill')!;
    expect(skill.ownerScope).toBe(film.ws);
    expect(skill.placement).toBe('in-place');
    const originalHome = skill.homePath;

    // Direct activation outside the owning workspace is refused while the skill is in-place.
    await expect(
      box.service.setActivation({ skillId: skill.id, agentId: 'codex', scopeKey: 'global', enabled: true }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(
      box.service.setActivation({ skillId: skill.id, agentId: 'codex', scopeKey: design.ws, enabled: true }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(await pathExists(path.join(box.home, '.codex', 'skills', 'proj-skill'))).toBe(false);
    expect(await pathExists(path.join(design.path, '.codex', 'skills', 'proj-skill'))).toBe(false);

    const batch = await box.service.setBatchActivation({
      skillIds: [skill.id],
      agentIds: ['codex'],
      scopeKey: 'global',
      enabled: true,
    });
    expect(batch.results[0]).toMatchObject({ outcome: 'skipped' });
    expect(batch.results[0]?.message).toContain('纳入管理');

    // Adoption keeps workspace ownership and the skill id, and moves the Home into the managed library.
    const adopted = await box.service.adoptSkill({ skillId: skill.id });
    expect(adopted.verified).toBe(true);
    expect(adopted.undoToken).toBeTruthy();
    const afterAdopt = adopted.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(afterAdopt.ownerScope).toBe(film.ws);
    expect(afterAdopt.placement).toBe('managed');
    expect(afterAdopt.managedHome).toBe(true);
    expect(afterAdopt.homePath).toBe(await fs.realpath(path.join(box.data, 'library', 'workspaces', film.ws, 'proj-skill')));
    expect(afterAdopt.homePath.startsWith(box.data)).toBe(true);
    expect(await pathExists(originalHome)).toBe(false);

    // Enable in global, the owning workspace and another workspace through independent links.
    const codexGlobal = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: 'global',
      enabled: true,
    });
    expect(codexGlobal.verified).toBe(true);
    expect(await fs.realpath(path.join(box.home, '.codex', 'skills', 'proj-skill'))).toBe(afterAdopt.homePath);
    const claudeFilm = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: film.ws,
      enabled: true,
    });
    expect(claudeFilm.verified).toBe(true);
    expect(await fs.realpath(path.join(film.path, '.claude', 'skills', 'proj-skill'))).toBe(afterAdopt.homePath);
    const cursorDesign = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'cursor',
      scopeKey: design.ws,
      enabled: true,
    });
    expect(cursorDesign.verified).toBe(true);
    expect(await fs.realpath(path.join(design.path, '.cursor', 'skills', 'proj-skill'))).toBe(afterAdopt.homePath);

    const snapshot = cursorDesign.snapshot;
    expect(snapshot.skills.find((item) => item.id === skill.id)?.ownerScope).toBe(film.ws);
    expect(snapshot.effective[skill.id]!['codex']!.global).toMatchObject({ visible: true, via: 'global' });
    expect(snapshot.effective[skill.id]!['codex']![design.ws]).toMatchObject({ visible: true, via: 'global' });
    expect(snapshot.effective[skill.id]!['claude-code']![film.ws]).toMatchObject({ visible: true, via: 'workspace' });
    expect(snapshot.effective[skill.id]!['cursor']![design.ws]).toMatchObject({ visible: true, via: 'workspace' });
    expect(snapshot.effective[skill.id]!['cursor']![film.ws].visible).toBe(false);

    // A rescan keeps the managed Home, owner and all cross-scope activations.
    const rescanned = await box.service.scan();
    expect(rescanned.skills.find((item) => item.id === skill.id)).toMatchObject({
      ownerScope: film.ws,
      placement: 'managed',
      managedHome: true,
    });
    expect(rescanned.activations.filter((item) => item.skillId === skill.id)).toHaveLength(3);
  });

  it('batch activation skips conflicting and in-place cross-scope items, and reports every item', async () => {
    await writeSkill(box.skillsDir, 'alpha');
    await writeSkill(box.skillsDir, 'beta');
    const film = await addNamedWorkspace('project-batch-film', 'Film');
    await writeSkill(path.join(film.path, '.claude', 'skills'), 'project-local');
    const scanned = await box.service.scan();
    const alpha = scanned.skills.find((item) => item.name === 'alpha')!;
    const beta = scanned.skills.find((item) => item.name === 'beta')!;
    const projectLocal = scanned.skills.find((item) => item.name === 'project-local')!;
    await box.service.adoptSkill({ skillId: alpha.id });
    await box.service.adoptSkill({ skillId: beta.id });

    // Claude is already globally active for alpha; batch in Film must skip only that pair.
    await box.service.setActivation({ skillId: alpha.id, agentId: 'claude-code', scopeKey: 'global', enabled: true });
    const result = await box.service.setBatchActivation({
      skillIds: [alpha.id, beta.id],
      agentIds: ['claude-code', 'codex'],
      scopeKey: film.ws,
      enabled: true,
    });
    expect(result.summary).toEqual({ ok: 3, skipped: 1, failed: 0 });
    const skipped = result.results.find((item) => item.skillId === alpha.id && item.agentId === 'claude-code')!;
    expect(skipped.outcome).toBe('skipped');
    expect(skipped.message).toContain('全局');
    expect(relation(result.snapshot, alpha.id, 'claude-code', 'global')?.status).toBe('active');
    expect(relation(result.snapshot, alpha.id, 'claude-code', film.ws)).toBeUndefined();
    expect(relation(result.snapshot, alpha.id, 'codex', film.ws)?.status).toBe('active');
    expect(relation(result.snapshot, beta.id, 'claude-code', film.ws)?.status).toBe('active');
    expect(relation(result.snapshot, beta.id, 'codex', film.ws)?.status).toBe('active');

    // An in-place workspace skill can be batch-enabled in its owning workspace, but not in global.
    const ownerBatch = await box.service.setBatchActivation({
      skillIds: [projectLocal.id],
      agentIds: ['codex'],
      scopeKey: film.ws,
      enabled: true,
    });
    expect(ownerBatch.results[0]).toMatchObject({ outcome: 'ok', verified: true });
    expect(await pathExists(path.join(film.path, '.codex', 'skills', 'project-local'))).toBe(true);

    const crossScope = await box.service.setBatchActivation({
      skillIds: [projectLocal.id],
      agentIds: ['codex'],
      scopeKey: 'global',
      enabled: true,
    });
    expect(crossScope.results[0]).toMatchObject({ outcome: 'skipped' });
    expect(crossScope.results[0]?.message).toContain('纳入管理');
    expect(await pathExists(path.join(box.home, '.codex', 'skills', 'project-local'))).toBe(false);
  });

  it('adopts a shared in-place skill while keeping other readers visible in the original scope', async () => {
    await writeSkill(box.skillsDir, 'shared-keep');
    const demo = await addNamedWorkspace('project-shared-keep', 'Demo');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'shared-keep')!;
    const originalHome = skill.homePath;
    expect(scanned.effective[skill.id]!['dsh']!.global).toMatchObject({ visible: true, via: 'native' });
    expect(scanned.effective[skill.id]!['codex']!.global).toMatchObject({ visible: true, via: 'native' });
    expect(scanned.effective[skill.id]!['claude-code']!.global.visible).toBe(false);

    const result = await box.service.adoptSkill({
      skillId: skill.id,
      enable: { agentId: 'claude-code', scopeKey: demo.ws },
    });
    expect(result.verified).toBe(true);
    expect(result.outcome).toBe('active');
    expect(result.undoToken).toBeTruthy();
    expect(result.enable?.retainedAgents.map((item) => item.agentId).sort()).toEqual(['codex', 'dsh']);
    expect(result.enable?.lostAgents).toEqual([]);
    expect(result.message).toContain('DSH');
    expect(result.message).toContain('Codex');
    expect(result.message).toContain('仍可在');

    const managedHome = await fs.realpath(path.join(box.data, 'library', 'local', 'shared-keep'));
    const snapshot = result.snapshot;
    const after = snapshot.skills.find((item) => item.id === skill.id)!;
    expect(after.placement).toBe('managed');
    expect(after.homePath).toBe(managedHome);
    expect(await pathExists(originalHome)).toBe(false);
    expect(await fs.realpath(path.join(demo.path, '.claude', 'skills', 'shared-keep'))).toBe(managedHome);
    expect(await fs.realpath(path.join(box.home, '.dsh', 'skills', 'shared-keep'))).toBe(managedHome);
    expect(await fs.realpath(path.join(box.home, '.codex', 'skills', 'shared-keep'))).toBe(managedHome);
    expect(relation(snapshot, skill.id, 'claude-code', demo.ws)?.status).toBe('active');
    expect(relation(snapshot, skill.id, 'dsh', 'global')?.status).toBe('active');
    expect(relation(snapshot, skill.id, 'codex', 'global')?.status).toBe('active');
    expect(snapshot.effective[skill.id]!['dsh']!.global).toMatchObject({
      visible: true,
      status: 'available',
      via: 'global',
    });
    expect(snapshot.effective[skill.id]!['dsh']![demo.ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'global',
    });
    expect(snapshot.effective[skill.id]!['claude-code']![demo.ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'workspace',
    });

    const undone = await box.service.undo({ undoToken: result.undoToken! });
    expect(undone.verified).toBe(true);
    expect(undone.message).toContain('DSH');
    expect(undone.message).toContain('Codex');
    const restored = undone.snapshot;
    expect((await fs.lstat(path.join(box.skillsDir, 'shared-keep'))).isDirectory()).toBe(true);
    expect(await pathExists(managedHome)).toBe(false);
    expect(await pathExists(path.join(demo.path, '.claude', 'skills', 'shared-keep'))).toBe(false);
    expect(await pathExists(path.join(box.home, '.dsh', 'skills', 'shared-keep'))).toBe(false);
    expect(await pathExists(path.join(box.home, '.codex', 'skills', 'shared-keep'))).toBe(false);
    expect(restored.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);
    expect(restored.effective[skill.id]!['dsh']!.global).toMatchObject({ visible: true, via: 'native' });
    expect(restored.effective[skill.id]!['codex']!.global).toMatchObject({ visible: true, via: 'native' });
    expect(restored.effective[skill.id]!['claude-code']![demo.ws].visible).toBe(false);
  });

  it('reports Agents that lose visibility when retention is turned off', async () => {
    await writeSkill(box.skillsDir, 'shared-drop');
    const demo = await addNamedWorkspace('project-shared-drop', 'Demo');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'shared-drop')!;
    const result = await box.service.adoptSkill({
      skillId: skill.id,
      enable: { agentId: 'claude-code', scopeKey: demo.ws, keepOtherReaders: false },
    });
    expect(result.verified).toBe(true);
    expect(result.enable?.retainedAgents).toEqual([]);
    expect(result.enable?.lostAgents.map((item) => item.agentId).sort()).toEqual(['codex', 'dsh']);
    expect(result.stoppedAgents.map((item) => item.agentId).sort()).toEqual(['codex', 'dsh']);
    expect(result.message).toContain('DSH');
    expect(result.message).toContain('Codex');
    expect(result.message).toContain('不再');
    expect(await pathExists(path.join(box.home, '.dsh', 'skills', 'shared-drop'))).toBe(false);
    expect(await pathExists(path.join(box.home, '.codex', 'skills', 'shared-drop'))).toBe(false);
    expect(await pathExists(path.join(demo.path, '.claude', 'skills', 'shared-drop'))).toBe(true);
    expect(result.snapshot.effective[skill.id]!['dsh']!.global.visible).toBe(false);
    expect(result.snapshot.effective[skill.id]!['codex']!.global.visible).toBe(false);
    expect(relation(result.snapshot, skill.id, 'claude-code', demo.ws)?.status).toBe('active');

    const undone = await box.service.undo({ undoToken: result.undoToken! });
    expect(undone.verified).toBe(true);
    expect(undone.snapshot.effective[skill.id]!['dsh']!.global).toMatchObject({ visible: true, via: 'native' });
    expect(undone.snapshot.effective[skill.id]!['codex']!.global).toMatchObject({ visible: true, via: 'native' });
  });

  it('rolls the whole adopt-and-enable operation back when a retained reader link is blocked', async () => {
    await writeSkill(box.skillsDir, 'shared-rollback');
    const demo = await addNamedWorkspace('project-shared-rollback', 'Demo');
    await ensureDir(path.join(box.home, '.dsh', 'skills'));
    const blocker = path.join(box.home, '.dsh', 'skills', 'shared-rollback');
    await ensureDir(blocker);
    await fs.writeFile(path.join(blocker, 'notes.txt'), 'keep\n', 'utf8');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'shared-rollback')!;
    const originalHome = skill.homePath;
    expect(scanned.effective[skill.id]!['dsh']!.global).toMatchObject({ visible: true, via: 'native' });

    const result = await box.service.adoptSkill({
      skillId: skill.id,
      enable: { agentId: 'claude-code', scopeKey: demo.ws },
    });
    expect(result.verified).toBe(false);
    expect(result.outcome).toBe('blocked');
    expect(result.undoToken).toBeUndefined();
    expect(result.message).toContain('没有迁移');
    expect(result.message).toContain('DSH');
    expect(await pathExists(originalHome)).toBe(true);
    expect((await fs.lstat(originalHome)).isDirectory()).toBe(true);
    expect(await pathExists(path.join(box.data, 'library', 'local', 'shared-rollback'))).toBe(false);
    expect(await pathExists(path.join(demo.path, '.claude', 'skills', 'shared-rollback'))).toBe(false);
    expect(await pathExists(path.join(box.home, '.codex', 'skills', 'shared-rollback'))).toBe(false);
    expect(await fs.readFile(path.join(blocker, 'notes.txt'), 'utf8')).toBe('keep\n');
    expect(result.snapshot.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);
    expect(result.snapshot.effective[skill.id]!['dsh']!.global).toMatchObject({ visible: true, via: 'native' });
    expect(result.snapshot.effective[skill.id]!['codex']!.global).toMatchObject({ visible: true, via: 'native' });
  });

  it('does not count a reader kept visible by another copy, and does not retain the target Agent', async () => {
    await writeSkill(box.skillsDir, 'multi-reader');
    await writeSkill(path.join(box.home, '.codex', 'skills'), 'multi-reader');
    const demo = await addNamedWorkspace('project-multi-reader', 'Demo');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'multi-reader')!;
    const sharedReal = await fs.realpath(path.join(box.skillsDir, 'multi-reader'));
    expect(skill.homePath).toBe(sharedReal);

    const result = await box.service.adoptSkill({
      skillId: skill.id,
      enable: { agentId: 'claude-code', scopeKey: demo.ws },
    });
    expect(result.verified).toBe(true);
    expect(result.originPath).toBe(sharedReal);
    expect(result.enable?.retainedAgents.map((item) => item.agentId)).toEqual(['dsh']);
    expect(await pathExists(path.join(box.home, '.dsh', 'skills', 'multi-reader'))).toBe(true);
    expect(await pathExists(path.join(box.home, '.codex', 'skills', 'multi-reader'))).toBe(true);
    expect((await fs.lstat(path.join(box.home, '.codex', 'skills', 'multi-reader'))).isDirectory()).toBe(true);
    expect(result.snapshot.effective[skill.id]!['codex']!.global).toMatchObject({ visible: true, via: 'native' });
    expect(result.snapshot.effective[skill.id]!['dsh']!.global).toMatchObject({ visible: true, via: 'global' });

    // The skill is already managed now; a fresh adopt-enable is rejected before moving anything.
    await expect(
      box.service.adoptSkill({
        skillId: skill.id,
        enable: { agentId: 'claude-code', scopeKey: demo.ws },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('moves a native reader to the new scope without retaining an old-scope link for it', async () => {
    await writeSkill(box.skillsDir, 'shared-target');
    const demo = await addNamedWorkspace('project-shared-target', 'Demo');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'shared-target')!;
    const result = await box.service.adoptSkill({
      skillId: skill.id,
      enable: { agentId: 'dsh', scopeKey: demo.ws },
    });
    expect(result.verified).toBe(true);
    expect(result.enable?.retainedAgents.map((item) => item.agentId)).toEqual(['codex']);
    expect(result.enable?.lostAgents).toEqual([]);
    expect(relation(result.snapshot, skill.id, 'dsh', demo.ws)?.status).toBe('active');
    expect(relation(result.snapshot, skill.id, 'dsh', 'global')).toBeUndefined();
    expect(result.snapshot.effective[skill.id]!['dsh']![demo.ws]).toMatchObject({
      visible: true,
      via: 'workspace',
    });
    expect(result.snapshot.effective[skill.id]!['dsh']!.global.visible).toBe(false);
    expect(result.snapshot.effective[skill.id]!['codex']!.global).toMatchObject({
      visible: true,
      via: 'global',
    });
    const managedHome = await fs.realpath(path.join(box.data, 'library', 'local', 'shared-target'));
    expect(await fs.realpath(path.join(demo.path, '.dsh', 'skills', 'shared-target'))).toBe(managedHome);
    expect(await pathExists(path.join(box.home, '.dsh', 'skills', 'shared-target'))).toBe(false);
    expect(await fs.realpath(path.join(box.home, '.codex', 'skills', 'shared-target'))).toBe(managedHome);
  });

  it('restores the old scope and reports the actual state when a cross-scope move is blocked', async () => {
    await writeSkill(box.skillsDir, 'move-blocked');
    const film = await addNamedWorkspace('project-move-blocked', 'Film');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'move-blocked')!;
    await box.service.adoptSkill({ skillId: skill.id });
    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const blocker = path.join(film.path, '.claude', 'skills', 'move-blocked');
    await ensureDir(blocker);
    await fs.writeFile(path.join(blocker, 'notes.txt'), 'keep\n', 'utf8');

    const move = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: film.ws,
      enabled: true,
      replaceConflicts: true,
    });
    expect(move.verified).toBe(false);
    expect(move.outcome).toBe('blocked');
    expect(move.undoToken).toBeUndefined();
    expect(move.message).toContain('没有迁移');
    expect(move.message).toContain('全局');
    expect(move.message).toContain('仍然可用');
    expect(move.recovery?.allRestored).toBe(true);
    expect(move.recovery?.retryToken).toBeUndefined();
    expect(move.recovery?.oldScopes).toEqual([{ scopeKey: 'global', scopeLabel: '全局', restored: true }]);
    expect(move.recovery?.states).toEqual([
      { scopeKey: film.ws, scopeLabel: 'Film', active: true },
      { scopeKey: 'global', scopeLabel: '全局', active: true },
    ]);
    expect(relation(move.snapshot, skill.id, 'claude-code', 'global')?.status).toBe('active');
    expect(relation(move.snapshot, skill.id, 'claude-code', film.ws)).toBeUndefined();
    expect(move.snapshot.effective[skill.id]!['claude-code']!.global).toMatchObject({
      visible: true,
      status: 'available',
    });
    expect(
      move.snapshot.issues.some(
        (item) => item.status === 'open' && item.kind === 'activation-blocked' && item.skillId === skill.id,
      ),
    ).toBe(false);
    expect(await fs.readFile(path.join(blocker, 'notes.txt'), 'utf8')).toBe('keep\n');
    expect(await pathExists(path.join(box.home, '.claude', 'skills', 'move-blocked'))).toBe(true);
  });

  it('reports both scopes when the new scope and the old scope restore fail, and only claims restored after recheck', async () => {
    await writeSkill(box.skillsDir, 'double-fail');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'double-fail')!;
    const adopted = await box.service.adoptSkill({ skillId: skill.id });
    const managedHome = adopted.managedHomePath;
    await fs.symlink(
      managedHome,
      path.join(box.skillsDir, 'double-fail'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const demo = await addNamedWorkspace('project-double-fail', 'Demo');
    await ensureDir(path.join(box.home, '.dsh', 'skills'));
    const globalBlocker = path.join(box.home, '.dsh', 'skills', 'double-fail');
    await ensureDir(globalBlocker);
    await ensureDir(path.join(demo.path, '.dsh', 'skills'));
    const demoBlocker = path.join(demo.path, '.dsh', 'skills', 'double-fail');
    await ensureDir(demoBlocker);
    const before = await box.service.scan();
    expect(relation(before, skill.id, 'dsh', 'global')?.status).toBe('active');
    expect(before.effective[skill.id]!['dsh']!.global).toMatchObject({ visible: true, status: 'available' });

    const move = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'dsh',
      scopeKey: demo.ws,
      enabled: true,
      replaceConflicts: true,
    });
    expect(move.verified).toBe(false);
    expect(move.outcome).toBe('broken');
    expect(move.undoToken).toBeUndefined();
    expect(move.message).toContain('全局');
    expect(move.message).toContain('Demo');
    expect(move.message).toContain('未生效');
    expect(move.recovery?.allRestored).toBe(false);
    expect(move.recovery?.oldScopes).toEqual([{ scopeKey: 'global', scopeLabel: '全局', restored: false, message: expect.any(String) }]);
    expect(move.recovery?.states).toEqual([
      { scopeKey: demo.ws, scopeLabel: 'Demo', active: false },
      { scopeKey: 'global', scopeLabel: '全局', active: false },
    ]);
    expect(move.recovery?.retryToken).toBeTruthy();
    expect(relation(move.snapshot, skill.id, 'dsh', 'global')).toBeUndefined();
    expect(relation(move.snapshot, skill.id, 'dsh', demo.ws)).toBeUndefined();
    expect(move.snapshot.effective[skill.id]!['dsh']!.global.visible).toBe(false);
    expect(move.snapshot.effective[skill.id]!['dsh']![demo.ws].visible).toBe(false);

    const retryStillBlocked = await box.service.retryActivationRecovery({
      retryToken: move.recovery!.retryToken!,
    });
    expect(retryStillBlocked.verified).toBe(false);
    expect(retryStillBlocked.outcome).toBe('broken');
    expect(retryStillBlocked.message).toContain('仍未恢复');
    expect(retryStillBlocked.recovery?.allRestored).toBe(false);
    expect(retryStillBlocked.recovery?.retryToken).toBeTruthy();
    expect(retryStillBlocked.recovery?.retryToken).not.toBe(move.recovery!.retryToken);

    await fs.rm(globalBlocker, { recursive: true, force: true });
    const retried = await box.service.retryActivationRecovery({
      retryToken: retryStillBlocked.recovery!.retryToken!,
    });
    expect(retried.verified).toBe(true);
    expect(retried.outcome).toBe('active');
    expect(retried.message).toContain('已恢复原范围');
    expect(relation(retried.snapshot, skill.id, 'dsh', 'global')?.status).toBe('active');
    expect(retried.snapshot.effective[skill.id]!['dsh']!.global).toMatchObject({
      visible: true,
      status: 'available',
    });
    expect(retried.snapshot.effective[skill.id]!['dsh']![demo.ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'global',
    });
    expect(relation(retried.snapshot, skill.id, 'dsh', demo.ws)).toBeUndefined();
    expect(
      retried.snapshot.issues.some(
        (item) => item.status === 'open' && item.kind === 'activation-blocked' && item.skillId === skill.id,
      ),
    ).toBe(false);
    expect(await pathExists(globalBlocker)).toBe(true);
  });

  it('adopts an in-place skill while moving the target Agent, retaining other readers and restoring both on undo', async () => {
    const film = await addNamedWorkspace('project-adopt-move', 'Film');
    const originalHome = await writeSkill(path.join(film.path, '.claude', 'skills'), 'proj-adopt-move');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'proj-adopt-move')!;
    const filmEnable = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: film.ws,
      enabled: true,
    });
    expect(filmEnable.verified).toBe(true);
    const filmCodexLink = path.join(film.path, '.codex', 'skills', 'proj-adopt-move');
    expect(await fs.realpath(filmCodexLink)).toBe(await fs.realpath(originalHome));

    const result = await box.service.adoptSkill({
      skillId: skill.id,
      enable: { agentId: 'codex', scopeKey: 'global', replaceConflicts: true },
    });
    expect(result.verified).toBe(true);
    expect(result.enable?.movedFromScopes.map((item) => item.scopeKey)).toEqual([film.ws]);
    expect(result.enable?.retainedAgents.map((item) => item.agentId)).toEqual(['claude-code']);
    expect(result.message).toContain('Codex');
    expect(result.message).toContain('Claude Code');
    expect(relation(result.snapshot, skill.id, 'codex', 'global')?.status).toBe('active');
    expect(relation(result.snapshot, skill.id, 'codex', film.ws)).toBeUndefined();
    expect(relation(result.snapshot, skill.id, 'claude-code', film.ws)?.status).toBe('active');
    const managedHome = await fs.realpath(
      path.join(box.data, 'library', 'workspaces', film.ws, 'proj-adopt-move'),
    );
    expect(await fs.realpath(path.join(box.home, '.codex', 'skills', 'proj-adopt-move'))).toBe(managedHome);
    expect(await fs.realpath(originalHome)).toBe(managedHome);
    expect(await pathExists(filmCodexLink)).toBe(false);

    const undone = await box.service.undo({ undoToken: result.undoToken! });
    expect(undone.verified).toBe(true);
    expect(undone.snapshot.skills.find((item) => item.id === skill.id)?.placement).toBe('in-place');
    expect((await fs.lstat(originalHome)).isDirectory()).toBe(true);
    expect(await pathExists(managedHome)).toBe(false);
    expect(await pathExists(path.join(box.home, '.codex', 'skills', 'proj-adopt-move'))).toBe(false);
    expect(await fs.realpath(filmCodexLink)).toBe(await fs.realpath(originalHome));
    expect(relation(undone.snapshot, skill.id, 'codex', 'global')).toBeUndefined();
    expect(relation(undone.snapshot, skill.id, 'codex', film.ws)?.status).toBe('active');
    expect(undone.snapshot.effective[skill.id]!['claude-code']![film.ws]).toMatchObject({
      visible: true,
      via: 'native',
    });
  });

  it('restores a disabled old-scope relation when adopting and moving the target Agent fails', async () => {
    const film = await addNamedWorkspace('project-adopt-rollback', 'Film');
    const originalHome = await writeSkill(path.join(film.path, '.claude', 'skills'), 'proj-adopt-rollback');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'proj-adopt-rollback')!;
    const filmEnable = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: film.ws,
      enabled: true,
    });
    expect(filmEnable.verified).toBe(true);
    const filmCodexLink = path.join(film.path, '.codex', 'skills', 'proj-adopt-rollback');
    await ensureDir(path.join(box.home, '.codex', 'skills'));
    const globalBlocker = path.join(box.home, '.codex', 'skills', 'proj-adopt-rollback');
    await ensureDir(globalBlocker);

    const result = await box.service.adoptSkill({
      skillId: skill.id,
      enable: { agentId: 'codex', scopeKey: 'global', replaceConflicts: true },
    });
    expect(result.verified).toBe(false);
    expect(result.outcome).toBe('blocked');
    expect(result.undoToken).toBeUndefined();
    expect(result.message).toContain('没有迁移');
    expect((await fs.lstat(originalHome)).isDirectory()).toBe(true);
    expect(await pathExists(path.join(box.data, 'library', 'workspaces', film.ws, 'proj-adopt-rollback'))).toBe(false);
    const blockerStat = await fs.lstat(globalBlocker);
    expect(blockerStat.isDirectory()).toBe(true);
    expect(blockerStat.isSymbolicLink()).toBe(false);
    expect(await fs.realpath(filmCodexLink)).toBe(await fs.realpath(originalHome));
    expect(relation(result.snapshot, skill.id, 'codex', film.ws)?.status).toBe('active');
    expect(relation(result.snapshot, skill.id, 'codex', 'global')).toBeUndefined();
    expect(result.snapshot.effective[skill.id]!['codex']![film.ws]).toMatchObject({
      visible: true,
      via: 'workspace',
    });
    expect(result.snapshot.effective[skill.id]!['claude-code']![film.ws]).toMatchObject({
      visible: true,
      via: 'native',
    });
  });

  it('keeps target and retained links when undo is refused because the original location became occupied', async () => {
    await writeSkill(box.skillsDir, 'shared-undo-refused');
    const demo = await addNamedWorkspace('project-undo-refused', 'Demo');
    const scanned = await box.service.scan();
    const skill = scanned.skills.find((item) => item.name === 'shared-undo-refused')!;
    const originalHome = skill.homePath;
    const result = await box.service.adoptSkill({
      skillId: skill.id,
      enable: { agentId: 'claude-code', scopeKey: demo.ws },
    });
    expect(result.verified).toBe(true);
    const managedHome = await fs.realpath(
      path.join(box.data, 'library', 'local', 'shared-undo-refused'),
    );
    await ensureDir(originalHome);
    await fs.writeFile(path.join(originalHome, 'occupant.txt'), 'stay\n', 'utf8');

    await expect(box.service.undo({ undoToken: result.undoToken! })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(await pathExists(managedHome)).toBe(true);
    expect(await fs.readFile(path.join(originalHome, 'occupant.txt'), 'utf8')).toBe('stay\n');
    expect(await fs.realpath(path.join(demo.path, '.claude', 'skills', 'shared-undo-refused'))).toBe(
      managedHome,
    );
    expect(await fs.realpath(path.join(box.home, '.dsh', 'skills', 'shared-undo-refused'))).toBe(
      managedHome,
    );
    expect(await fs.realpath(path.join(box.home, '.codex', 'skills', 'shared-undo-refused'))).toBe(
      managedHome,
    );
    const snapshot = await box.service.scan();
    expect(relation(snapshot, skill.id, 'claude-code', demo.ws)?.status).toBe('active');
    expect(relation(snapshot, skill.id, 'dsh', 'global')?.status).toBe('active');
    expect(relation(snapshot, skill.id, 'codex', 'global')?.status).toBe('active');
  });
});
