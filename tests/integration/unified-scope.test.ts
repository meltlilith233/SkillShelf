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

describe('unified multi-scope skills', () => {
  it('indexes project skills read-only without moving or linking them', async () => {
    const project = path.join(box.root, 'project-readonly');
    const original = await writeSkill(path.join(project, '.claude', 'skills'), 'proj-skill');
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'proj-skill')!;
    expect(skill.placement).toBe('in-place');
    expect(skill.ownerScope).toBe(ws);
    expect(skill.homePath).toBe(await fs.realpath(original));
    expect((await fs.lstat(original)).isSymbolicLink()).toBe(false);
    expect(await pathExists(path.join(box.data, 'library', 'local', 'proj-skill'))).toBe(false);
    expect(added.snapshot.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);
    expect(added.snapshot.effective[skill.id]!['claude-code']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
  });

  it('adopts an in-place skill only when stopping it, and undoes the move', async () => {
    const project = path.join(box.root, 'project-adopt');
    const original = await writeSkill(path.join(project, '.claude', 'skills'), 'film-review');
    const originalReal = await fs.realpath(original);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'film-review')!;

    const adopted = await box.service.adoptSkill({ skillId: skill.id, agentId: 'claude-code' });
    expect(adopted.verified).toBe(true);
    expect(adopted.undoToken).toBeTruthy();
    const after = adopted.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(after.placement).toBe('managed');
    expect(after.ownerScope).toBe(ws);
    expect(after.homePath.startsWith(box.data)).toBe(true);
    expect(after.homePath).not.toBe(originalReal);
    expect(after.homePath).toBe(await fs.realpath(path.join(box.data, 'library', 'workspaces', ws, 'film-review')));
    expect(await pathExists(original)).toBe(false);
    expect(await pathExists(after.homePath)).toBe(true);
    expect(adopted.snapshot.effective[skill.id]!['claude-code']![ws].visible).toBe(false);
    expect(adopted.snapshot.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);

    const undone = await box.service.undo({ undoToken: adopted.undoToken! });
    expect(undone.verified).toBe(true);
    const restored = undone.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(restored.placement).toBe('in-place');
    expect(restored.homePath).toBe(await fs.realpath(original));
    expect(await pathExists(original)).toBe(true);
    expect(undone.snapshot.effective[skill.id]!['claude-code']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
  });

  it('adopts an in-place skill for another scope, then keeps each scope and Agent independent', async () => {
    const original = await writeSkill(box.skillsDir, 'portable-skill');
    const project = path.join(box.root, 'project-scope');
    await ensureDir(project);
    const added = await box.service.addWorkspace({ path: project, name: 'Film' });
    const ws = added.workspaceId;
    let snapshot = await box.service.scan();
    const skill = snapshot.skills.find((item) => item.name === 'portable-skill')!;
    expect(skill.placement).toBe('in-place');
    expect(skill.ownerScope).toBe('global');

    // An in-place skill cannot be enabled in another workspace before it is taken under management.
    await expect(
      box.service.setActivation({ skillId: skill.id, agentId: 'claude-code', scopeKey: ws, enabled: true }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    const adopted = await box.service.adoptSkill({ skillId: skill.id });
    expect(adopted.verified).toBe(true);
    const managedHome = adopted.snapshot.skills.find((item) => item.id === skill.id)!.homePath;
    expect(managedHome.startsWith(box.data)).toBe(true);
    expect(await pathExists(original)).toBe(false);

    // Enabling one Agent only writes that Agent's link in the chosen scope.
    const enabled = await box.service.setActivation({ skillId: skill.id, agentId: 'claude-code', scopeKey: 'global', enabled: true });
    expect(enabled.verified).toBe(true);
    const unlocked = enabled.snapshot.activations.filter((item) => item.skillId === skill.id);
    expect(unlocked).toHaveLength(1);
    expect(unlocked[0]?.agentId).toBe('claude-code');
    expect(unlocked[0]?.scopeKey).toBe('global');
    expect(await pathExists(path.join(box.home, '.claude', 'skills', 'portable-skill'))).toBe(true);
    expect(await pathExists(path.join(box.home, '.codex', 'skills', 'portable-skill'))).toBe(false);

    // Another Agent can be enabled in the workspace without touching Claude's global activation.
    const codexWs = await box.service.setActivation({ skillId: skill.id, agentId: 'codex', scopeKey: ws, enabled: true });
    expect(codexWs.verified).toBe(true);
    expect(await pathExists(path.join(project, '.codex', 'skills', 'portable-skill'))).toBe(true);
    expect(await pathExists(path.join(box.home, '.claude', 'skills', 'portable-skill'))).toBe(true);
    snapshot = codexWs.snapshot;
    expect(snapshot.activations.filter((item) => item.skillId === skill.id)).toHaveLength(2);

    // The same Agent cannot be enabled in the workspace while active globally without a confirmed move.
    await expect(
      box.service.setActivation({ skillId: skill.id, agentId: 'claude-code', scopeKey: ws, enabled: true }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const moved = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: ws,
      enabled: true,
      replaceConflicts: true,
    });
    expect(moved.verified).toBe(true);
    expect(await pathExists(path.join(box.home, '.claude', 'skills', 'portable-skill'))).toBe(false);
    expect(await pathExists(path.join(project, '.claude', 'skills', 'portable-skill'))).toBe(true);
    // Codex in the workspace is a different Agent and stays enabled.
    expect(await pathExists(path.join(project, '.codex', 'skills', 'portable-skill'))).toBe(true);
  });

  it('moves in-place and adopted skills into the recycle bin on removal', async () => {
    const project = path.join(box.root, 'project-remove');
    const a = await writeSkill(path.join(project, '.claude', 'skills'), 'keep-me');
    const b = await writeSkill(path.join(project, '.agents', 'skills'), 'adopted-then-removed');
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const keep = added.snapshot.skills.find((item) => item.name === 'keep-me')!;
    const adoptedSkill = added.snapshot.skills.find((item) => item.name === 'adopted-then-removed')!;

    const removedInPlace = await box.service.removeSkills({ skillIds: [keep.id] });
    expect(removedInPlace.results[0]).toMatchObject({ outcome: 'ok' });
    expect(removedInPlace.snapshot.skills.some((item) => item.id === keep.id)).toBe(false);
    expect(await pathExists(a)).toBe(false);
    const keepTrash = removedInPlace.snapshot.trash.find((entry) => entry.id === removedInPlace.results[0]?.trashId)!;
    expect(keepTrash.originalHomePath).toBe(a);
    expect(keepTrash.name).toBe('keep-me');
    expect(await pathExists(keepTrash.trashPath)).toBe(true);
    const rescan = await box.service.scan();
    expect(rescan.skills.some((item) => item.id === keep.id)).toBe(false);

    // Adopt into the managed library, then remove: the managed home moves into the recycle bin instead of returning to the origin.
    const adopted = await box.service.adoptSkill({ skillId: adoptedSkill.id });
    expect(adopted.verified).toBe(true);
    const managedPath = adopted.snapshot.skills.find((item) => item.id === adoptedSkill.id)!.homePath;
    expect(managedPath.startsWith(box.data)).toBe(true);
    const removedAdopted = await box.service.removeSkills({ skillIds: [adoptedSkill.id] });
    expect(removedAdopted.results[0]).toMatchObject({ outcome: 'ok' });
    expect(removedAdopted.snapshot.skills.some((item) => item.id === adoptedSkill.id)).toBe(false);
    expect(await pathExists(b)).toBe(false);
    expect(await pathExists(managedPath)).toBe(false);
    const adoptedTrash = removedAdopted.snapshot.trash.find((entry) => entry.id === removedAdopted.results[0]?.trashId)!;
    expect(adoptedTrash.originalHomePath).toBe(managedPath);
    expect(await pathExists(adoptedTrash.trashPath)).toBe(true);
    const again = await box.service.scan();
    expect(again.skills.some((item) => item.id === adoptedSkill.id)).toBe(false);
    expect(ws).toBeTruthy();
  });
});
