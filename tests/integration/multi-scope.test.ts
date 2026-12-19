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
});
