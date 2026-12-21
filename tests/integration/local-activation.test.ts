import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Snapshot } from '../../src/shared/contracts';
import {
  createSandbox,
  ensureDir,
  pathExists,
  writeSkill,
  type Sandbox,
} from '../helpers/fixtures';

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

function makeLinkType(): 'junction' | 'dir' {
  return process.platform === 'win32' ? 'junction' : 'dir';
}

async function linkDir(target: string, link: string): Promise<void> {
  await ensureDir(path.dirname(link));
  await fs.symlink(target, link, makeLinkType());
}

function findActivation(snapshot: Snapshot, skillId: string, agentId: string, scopeKey: string) {
  return snapshot.activations.find(
    (item) => item.skillId === skillId && item.agentId === agentId && item.scopeKey === scopeKey,
  );
}

describe('local discovery and activation lifecycle', () => {
  it('auto-discovers a self-written skill and leaves its content untouched', async () => {
    const home = await writeSkill(box.skillsDir, 'quiet-notes', {
      description: 'Calm meeting notes.',
      files: { 'references/guide.md': '# Guide\n\nKeep it short.\n' },
    });
    const before = await fs.readFile(path.join(home, 'SKILL.md'), 'utf8');
    const snapshot = await box.service.scan();
    const skill = snapshot.skills.find((item) => item.name === 'quiet-notes');
    expect(skill).toBeDefined();
    expect(skill?.origin).toBe('local');
    expect(skill?.homePath).toBe(await fs.realpath(home));
    expect(skill?.status).toBe('ready');
    expect(skill?.description).toBe('Calm meeting notes.');
    expect(snapshot.activations).toHaveLength(0);
    expect(snapshot.effective[skill!.id]!['claude-code']!.global!.status).toBe('not-visible');
    expect(await fs.readFile(path.join(home, 'SKILL.md'), 'utf8')).toBe(before);
  });

  it('enables globally for one Agent, verifies links, and undoes', async () => {
    await writeSkill(box.skillsDir, 'alpha-skill');
    const snapshot = await box.service.scan();
    const skill = snapshot.skills.find((item) => item.name === 'alpha-skill')!;
    const result = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(result.verified).toBe(true);
    expect(result.outcome).toBe('active');
    expect(result.undoToken).toBeTruthy();
    const target = path.join(box.home, '.claude', 'skills', 'alpha-skill');
    const stat = await fs.lstat(target);
    expect(stat.isSymbolicLink()).toBe(true);
    expect(await fs.realpath(target)).toBe(skill.homePath);
    const activation = findActivation(result.snapshot, skill.id, 'claude-code', 'global')!;
    expect(activation.status).toBe('active');
    expect(activation.targets[0]?.status).toBe('active');
    expect(activation.targets[0]?.createdBy).toBe('app');
    expect(result.snapshot.effective[skill.id]!['claude-code']!.global).toMatchObject({
      visible: true,
      status: 'available',
      via: 'global',
    });
    expect(result.snapshot.effective[skill.id]!['codex']!.global).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
    expect(result.snapshot.effective[skill.id]!['workbuddy']!.global.visible).toBe(false);

    // Idempotent second enable does not churn the link or issue a new undo token.
    const again = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(again.verified).toBe(true);
    expect(again.undoToken).toBeUndefined();

    const undone = await box.service.undo({ undoToken: result.undoToken! });
    expect(undone.verified).toBe(true);
    expect(undone.outcome).toBe('inactive');
    expect(await pathExists(target)).toBe(false);
    expect(await pathExists(skill.homePath)).toBe(true);
    expect(undone.snapshot.activations).toHaveLength(0);
    await expect(box.service.undo({ undoToken: result.undoToken! })).rejects.toMatchObject({ code: 'UNDO_EXPIRED' });
  });

  it('keeps Agents independent across global and workspace scopes', async () => {
    await writeSkill(box.skillsDir, 'scope-skill');
    const snapshot = await box.service.scan();
    const skill = snapshot.skills.find((item) => item.name === 'scope-skill')!;
    const projectA = path.join(box.root, 'project-a');
    const projectB = path.join(box.root, 'project-b');
    await ensureDir(projectA);
    await ensureDir(projectB);
    const addedA = await box.service.addWorkspace({ path: projectA });
    const addedB = await box.service.addWorkspace({ path: projectB });
    const wsA = addedA.workspaceId;
    const wsB = addedB.workspaceId;
    await box.service.adoptSkill({ skillId: skill.id });

    const globalClaude = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(globalClaude.verified).toBe(true);
    expect(globalClaude.snapshot.effective[skill.id]!['claude-code']![wsA]).toMatchObject({
      visible: true,
      via: 'global',
      status: 'available',
    });
    expect(globalClaude.snapshot.effective[skill.id]!['codex']![wsA]!.visible).toBe(false);

    // Another Agent can be enabled in the workspace without affecting the global Agent.
    const workspaceOnly = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: wsA,
      enabled: true,
    });
    expect(workspaceOnly.verified).toBe(true);
    const linkA = path.join(projectA, '.codex', 'skills', 'scope-skill');
    expect(await pathExists(linkA)).toBe(true);
    expect(await pathExists(path.join(projectB, '.codex', 'skills', 'scope-skill'))).toBe(false);
    expect(workspaceOnly.snapshot.effective[skill.id]!['codex']![wsA]).toMatchObject({
      visible: true,
      via: 'workspace',
      status: 'available',
    });
    expect(workspaceOnly.snapshot.effective[skill.id]!['codex']![wsB]!.visible).toBe(false);
    expect(workspaceOnly.snapshot.effective[skill.id]!['claude-code']!.global.visible).toBe(true);
    expect(await pathExists(path.join(box.home, '.claude', 'skills', 'scope-skill'))).toBe(true);

    const disabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: wsA,
      enabled: false,
    });
    expect(disabled.verified).toBe(true);
    expect(await pathExists(linkA)).toBe(false);
    const managedHome = disabled.snapshot.skills.find((item) => item.id === skill.id)!.homePath;
    expect(await pathExists(managedHome)).toBe(true);
    expect(disabled.snapshot.effective[skill.id]!['claude-code']![wsA]!.visible).toBe(true);

    // Moving the global Agent into the workspace requires an explicit conflict replacement.
    await expect(
      box.service.setActivation({ skillId: skill.id, agentId: 'claude-code', scopeKey: wsA, enabled: true }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const moved = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: wsA,
      enabled: true,
      replaceConflicts: true,
    });
    expect(moved.verified).toBe(true);
    expect(moved.snapshot.effective[skill.id]!['claude-code']![wsA]).toMatchObject({
      visible: true,
      via: 'workspace',
      status: 'available',
    });
    expect(moved.snapshot.effective[skill.id]!['claude-code']!.global.visible).toBe(false);
    expect(await pathExists(path.join(box.home, '.claude', 'skills', 'scope-skill'))).toBe(false);
    expect(await pathExists(path.join(projectA, '.claude', 'skills', 'scope-skill'))).toBe(true);
  });

  it('shows an in-place skill from an Agent root read-only, then adopts it on stop and undoes', async () => {
    const original = await writeSkill(path.join(box.home, '.claude', 'skills'), 'in-place', {
      files: { 'assets/data.txt': 'precious local content\n' },
    });
    const originalReal = await fs.realpath(original);
    const before = await fs.readFile(path.join(original, 'SKILL.md'), 'utf8');
    const snapshot = await box.service.scan();
    const skill = snapshot.skills.find((item) => item.name === 'in-place')!;
    expect(skill).toBeDefined();
    expect(skill.origin).toBe('local');
    expect(skill.placement).toBe('in-place');
    expect(skill.homePath).toBe(originalReal);
    expect((await fs.lstat(original)).isSymbolicLink()).toBe(false);
    expect(await fs.readFile(path.join(original, 'SKILL.md'), 'utf8')).toBe(before);
    expect(snapshot.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);
    expect(snapshot.effective[skill.id]!['claude-code']!.global).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });

    // Stopping the native Agent moves the Home into the managed library and turns it off.
    const adopted = await box.service.adoptSkill({ skillId: skill.id, agentId: 'claude-code' });
    expect(adopted.verified).toBe(true);
    const after = adopted.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(after.placement).toBe('managed');
    expect(after.homePath.startsWith(box.data)).toBe(true);
    expect(await pathExists(original)).toBe(false);
    expect(adopted.snapshot.effective[skill.id]!['claude-code']!.global.visible).toBe(false);

    const undone = await box.service.undo({ undoToken: adopted.undoToken! });
    expect(undone.verified).toBe(true);
    expect(undone.snapshot.skills.find((item) => item.id === skill.id)).toMatchObject({
      placement: 'in-place',
      homePath: originalReal,
    });
    expect(await fs.readFile(path.join(original, 'assets', 'data.txt'), 'utf8')).toBe('precious local content\n');
  });

  it('respects a pre-existing link in an Agent root and removes it only on explicit disable', async () => {
    const home = await writeSkill(path.join(box.root, 'external-skills'), 'linked-skill');
    const link = path.join(box.home, '.codex', 'skills', 'linked-skill');
    await linkDir(home, link);
    const snapshot = await box.service.scan();
    const skill = snapshot.skills.find((item) => item.name === 'linked-skill')!;
    expect(skill.homePath).toBe(await fs.realpath(home));
    const activation = findActivation(snapshot, skill.id, 'codex', 'global')!;
    expect(activation.status).toBe('active');
    expect(activation.targets[0]?.createdBy).toBe('existing');
    expect(activation.targets[0]?.path).toBe(link);
    expect(snapshot.effective[skill.id]!['codex']!.global.visible).toBe(true);

    const disabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: 'global',
      enabled: false,
    });
    expect(disabled.verified).toBe(true);
    expect(await pathExists(link)).toBe(false);
    expect(await pathExists(home)).toBe(true);
  });

  it('declares Codex shared .agents roots and reads both project and user shared skills natively', async () => {
    await writeSkill(path.join(box.home, '.agents', 'skills'), 'codex-home-shared');
    const project = path.join(box.root, 'project-codex-shared');
    const projectShared = await writeSkill(path.join(project, '.agents', 'skills'), 'codex-project-shared');
    const added = await box.service.addWorkspace({ path: project });
    const snapshot = await box.service.scan();
    const codex = snapshot.agents.find((agent) => agent.id === 'codex')!;
    expect(
      codex.globalRoots.map((root) => ({
        template: root.template,
        rank: root.rank,
        materialize: root.materialize,
      })),
    ).toEqual([
      { template: '~/.codex/skills', rank: 400, materialize: true },
      { template: '~/.agents/skills', rank: 500, materialize: false },
    ]);
    expect(
      codex.projectRoots.map((root) => ({
        template: root.template,
        rank: root.rank,
        materialize: root.materialize,
      })),
    ).toEqual([
      { template: '<workspace>/.codex/skills', rank: 100, materialize: true },
      { template: '<workspace>/.agents/skills', rank: 200, materialize: false },
    ]);

    const homeShared = snapshot.skills.find((item) => item.name === 'codex-home-shared')!;
    expect(snapshot.effective[homeShared.id]!.codex!.global).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
    const workspaceShared = snapshot.skills.find((item) => item.name === 'codex-project-shared')!;
    expect(snapshot.effective[workspaceShared.id]!.codex![added.workspaceId]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
    expect(snapshot.effective[workspaceShared.id]!.codex![added.workspaceId]!.winner?.path).toBe(
      await fs.realpath(projectShared),
    );

    // New projections still go to Codex's own writable roots, never the shared read-only roots.
    const adopted = await box.service.adoptSkill({ skillId: homeShared.id });
    expect(adopted.verified).toBe(true);
    const globalEnabled = await box.service.setActivation({
      skillId: homeShared.id,
      agentId: 'codex',
      scopeKey: 'global',
      enabled: true,
    });
    expect(globalEnabled.verified).toBe(true);
    const globalLink = path.join(box.home, '.codex', 'skills', 'codex-home-shared');
    expect(await fs.realpath(globalLink)).toBe(
      adopted.snapshot.skills.find((item) => item.id === homeShared.id)!.homePath,
    );
    expect(await pathExists(path.join(box.home, '.agents', 'skills', 'codex-home-shared'))).toBe(false);

    await writeSkill(box.skillsDir, 'codex-ws-managed');
    const rescanned = await box.service.scan();
    const wsManaged = rescanned.skills.find((item) => item.name === 'codex-ws-managed')!;
    const wsAdopted = await box.service.adoptSkill({ skillId: wsManaged.id });
    const wsEnabled = await box.service.setActivation({
      skillId: wsManaged.id,
      agentId: 'codex',
      scopeKey: added.workspaceId,
      enabled: true,
    });
    expect(wsEnabled.verified).toBe(true);
    const projectLink = path.join(project, '.codex', 'skills', 'codex-ws-managed');
    expect(await fs.realpath(projectLink)).toBe(
      wsAdopted.snapshot.skills.find((item) => item.id === wsManaged.id)!.homePath,
    );
    expect(await pathExists(path.join(project, '.agents', 'skills', 'codex-ws-managed'))).toBe(false);
  });

  it('adopts a pre-existing link found in a secondary multi-root Agent directory', async () => {
    const home = await writeSkill(path.join(box.root, 'external-skills'), 'dual-root');
    await ensureDir(path.join(box.home, '.dsh', 'skills'));
    const link = path.join(box.home, '.agents', 'skills', 'dual-root');
    await linkDir(home, link);
    const snapshot = await box.service.scan();
    const skill = snapshot.skills.find((item) => item.name === 'dual-root')!;
    const activation = findActivation(snapshot, skill.id, 'dsh', 'global')!;
    expect(activation.targets).toHaveLength(1);
    expect(activation.targets[0]?.path).toBe(link);
    expect(activation.targets[0]?.rootLabel).toContain('共享');
    expect(snapshot.effective[skill.id]!.dsh!.global).toMatchObject({
      visible: true,
      via: 'global',
    });
    expect(snapshot.effective[skill.id]!.dsh!.global.winner?.rootTemplate).toBe('~/.agents/skills');
    const disabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'dsh',
      scopeKey: 'global',
      enabled: false,
    });
    expect(disabled.verified).toBe(true);
    expect(await pathExists(link)).toBe(false);
    expect(await pathExists(path.join(box.home, '.dsh', 'skills', 'dual-root'))).toBe(false);
    expect(await pathExists(home)).toBe(true);
  });
});

describe('defaults', () => {
  it('uses ~/.agents/skills as the local discovery directory and keeps auto refresh off by default', async () => {
    const snapshot = await box.service.getSnapshot();
    expect(snapshot.settings.refreshIntervalMinutes).toBe(0);
    const bootstrap = box.service.getBootstrap({
      name: 'SkillShelf',
      version: '0.1.0',
      platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
      isPackaged: false,
    });
    expect(bootstrap.app.defaultLocalDir).toBe(path.join(box.home, '.agents', 'skills'));
    expect(bootstrap.app.defaultLocalDirDisplay).toBe('~/.agents/skills');
    expect(snapshot.localDirs.find((dir) => dir.isDefault)?.displayPath).toBe('~/.agents/skills');

    const enabled = await box.service.updateSettings({ refreshIntervalMinutes: 60 });
    expect(enabled.snapshot.settings.refreshIntervalMinutes).toBe(60);
    const disabled = await box.service.updateSettings({ refreshIntervalMinutes: 0 });
    expect(disabled.snapshot.settings.refreshIntervalMinutes).toBe(0);
    await expect(box.service.updateSettings({ refreshIntervalMinutes: 2 })).rejects.toMatchObject({
      code: 'VALIDATION',
    });
  });
});

describe('shadowing and conflicts', () => {
  it('reports a same-name workspace copy as shadowing the global projection', async () => {
    await writeSkill(box.skillsDir, 'shared-name');
    const project = path.join(box.root, 'project-shadow');
    await ensureDir(project);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'shared-name')!;
    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    await writeSkill(path.join(project, '.claude', 'skills'), 'shared-name', {
      description: 'A separate unmanaged copy.',
    });
    const snapshot = await box.service.scan();
    expect(snapshot.effective[skill.id]!['claude-code']!.global).toMatchObject({
      visible: true,
      status: 'available',
    });
    const workspaceCell = snapshot.effective[skill.id]!['claude-code']![ws]!;
    expect(workspaceCell.visible).toBe(false);
    expect(workspaceCell.status).toBe('shadowed');
    expect(workspaceCell.via).toBe('other');
    expect(workspaceCell.shadowedBy?.kind).toBe('unmanaged-skill');
    expect(workspaceCell.shadowedBy?.path).toBe(path.join(project, '.claude', 'skills', 'shared-name'));
    expect(workspaceCell.note).toContain('同名技能 shared-name');
    expect(workspaceCell.note).toContain(path.join(project, '.claude', 'skills', 'shared-name'));
    expect(workspaceCell.note).toContain('SkillShelf 里的 shared-name（~/.agents/skills/shared-name）');
    expect(workspaceCell.note).toContain('改名或移走');
    expect(workspaceCell.note).not.toContain('更高优先级');
    // The managed projection still exists in the global root.
    expect(await pathExists(path.join(box.home, '.claude', 'skills', 'shared-name'))).toBe(true);
    // Removing the unmanaged copy exposes the global projection again in that workspace.
    await fs.rm(path.join(project, '.claude', 'skills', 'shared-name'), { recursive: true, force: true });
    const after = await box.service.scan();
    expect(after.effective[skill.id]!['claude-code']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'global',
    });
  });

  it('blocks activation at an occupied target, records an issue, and retries successfully', async () => {
    await writeSkill(box.skillsDir, 'blocked-skill');
    const snapshot = await box.service.scan();
    const skill = snapshot.skills.find((item) => item.name === 'blocked-skill')!;
    const occupied = path.join(box.home, '.claude', 'skills', 'blocked-skill');
    await ensureDir(occupied);
    await fs.writeFile(path.join(occupied, 'notes.txt'), 'user-owned content', 'utf8');
    const before = await box.service.scan();
    expect(before.effective[skill.id]!['claude-code']!.global.status).toBe('blocked');

    const blocked = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(blocked.verified).toBe(false);
    expect(blocked.outcome).toBe('blocked');
    expect(blocked.undoToken).toBeUndefined();
    expect(await fs.readFile(path.join(occupied, 'notes.txt'), 'utf8')).toBe('user-owned content');
    const issue = blocked.snapshot.issues.find(
      (item) => item.status === 'open' && item.skillId === skill.id && item.kind === 'activation-blocked',
    );
    expect(issue).toBeDefined();
    expect(issue?.actions.map((action) => action.id)).toContain('retry-activation');
    expect(blocked.snapshot.activations).toHaveLength(0);

    await fs.rm(occupied, { recursive: true, force: true });
    const resolved = await box.service.resolveIssue({
      issueId: issue!.id,
      action: 'retry-activation',
    });
    expect(resolved.snapshot.activations.find(
      (item) => item.skillId === skill.id && item.agentId === 'claude-code' && item.scopeKey === 'global',
    )?.status).toBe('active');
    expect(resolved.snapshot.issues.some((item) => item.id === issue!.id && item.status === 'open')).toBe(false);
    expect(await pathExists(path.join(box.home, '.claude', 'skills', 'blocked-skill'))).toBe(true);
  });

  it('automatically forgets projections removed outside the app and can re-enable later', async () => {
    await writeSkill(box.skillsDir, 'broken-link');
    const snapshot = await box.service.scan();
    const skill = snapshot.skills.find((item) => item.name === 'broken-link')!;
    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const target = path.join(box.home, '.claude', 'skills', 'broken-link');
    await fs.unlink(target);
    const afterBreak = await box.service.scan();
    expect(findActivation(afterBreak, skill.id, 'claude-code', 'global')).toBeUndefined();
    expect(afterBreak.activations).toHaveLength(0);
    expect(afterBreak.effective[skill.id]!['claude-code']!.global.status).toBe('not-visible');
    expect(afterBreak.issues.some((item) => item.status === 'open' && item.skillId === skill.id)).toBe(false);
    expect(afterBreak.skills.some((item) => item.id === skill.id)).toBe(true);
    expect(await pathExists(skill.homePath)).toBe(true);

    const reenabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(reenabled.verified).toBe(true);
    expect(findActivation(reenabled.snapshot, skill.id, 'claude-code', 'global')?.status).toBe('active');
    expect(await pathExists(target)).toBe(true);
  });

  it('keeps an occupied projection as an issue and repairs it on retry', async () => {
    await writeSkill(box.skillsDir, 'occupied-link');
    const snapshot = await box.service.scan();
    const skill = snapshot.skills.find((item) => item.name === 'occupied-link')!;
    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const target = path.join(box.home, '.claude', 'skills', 'occupied-link');
    await fs.unlink(target);
    await ensureDir(target);
    await fs.writeFile(path.join(target, 'notes.txt'), 'user-owned content', 'utf8');

    const blocked = await box.service.scan();
    const relation = findActivation(blocked, skill.id, 'claude-code', 'global')!;
    expect(relation.status).toBe('blocked');
    const issue = blocked.issues.find(
      (item) => item.status === 'open' && item.kind === 'activation-blocked' && item.skillId === skill.id,
    )!;
    expect(issue).toBeDefined();
    expect(issue.actions.map((action) => action.id)).toEqual(
      expect.arrayContaining(['retry-activation', 'forget-activation']),
    );
    expect(await fs.readFile(path.join(target, 'notes.txt'), 'utf8')).toBe('user-owned content');

    await fs.rm(target, { recursive: true, force: true });
    const repaired = await box.service.resolveIssue({ issueId: issue.id, action: 'retry-activation' });
    expect(findActivation(repaired.snapshot, skill.id, 'claude-code', 'global')?.status).toBe('active');
    expect(repaired.snapshot.issues.some((item) => item.id === issue.id && item.status === 'open')).toBe(false);
    expect(await pathExists(target)).toBe(true);
  });

  it('silently cleans activation records and links when the Home disappears', async () => {
    const home = await writeSkill(box.skillsDir, 'vanishing-skill');
    const snapshot = await box.service.scan();
    const skill = snapshot.skills.find((item) => item.name === 'vanishing-skill')!;
    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const target = path.join(box.home, '.claude', 'skills', 'vanishing-skill');
    await fs.rm(home, { recursive: true, force: true });

    const after = await box.service.scan();
    expect(findActivation(after, skill.id, 'claude-code', 'global')).toBeUndefined();
    expect(after.activations).toHaveLength(0);
    expect(after.skills.some((item) => item.id === skill.id)).toBe(false);
    expect(after.issues.filter((item) => item.status === 'open' && item.skillId === skill.id)).toHaveLength(0);
    expect(await pathExists(target)).toBe(false);
  });
});

describe('workspace lifecycle and custom Agents', () => {
  it('removes only app-created workspace projections and leaves existing links, homes and unmanaged files intact', async () => {
    const home = await writeSkill(box.skillsDir, 'work-skill');
    const existingHome = await writeSkill(box.skillsDir, 'user-linked');
    const project = path.join(box.root, 'project-remove');
    await ensureDir(project);
    const existingLink = path.join(project, '.cursor', 'skills', 'user-linked');
    await linkDir(existingHome, existingLink);
    const unmanagedFile = path.join(project, '.claude', 'skills', 'keep-me.txt');
    await ensureDir(path.dirname(unmanagedFile));
    await fs.writeFile(unmanagedFile, 'not managed', 'utf8');
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const workSkill = added.snapshot.skills.find((item) => item.name === 'work-skill')!;
    const adopted = await box.service.adoptSkill({ skillId: workSkill.id });
    expect(adopted.verified).toBe(true);
    const claudeEnabled = await box.service.setActivation({
      skillId: workSkill.id,
      agentId: 'claude-code',
      scopeKey: ws,
      enabled: true,
    });
    expect(claudeEnabled.verified).toBe(true);
    const codexLink = path.join(project, '.codex', 'skills', 'work-skill');
    const codexEnabled = await box.service.setActivation({
      skillId: workSkill.id,
      agentId: 'codex',
      scopeKey: ws,
      enabled: true,
    });
    expect(codexEnabled.verified).toBe(true);
    expect(await pathExists(codexLink)).toBe(true);
    const cursorRelation = findActivation(codexEnabled.snapshot, added.snapshot.skills.find((s) => s.name === 'user-linked')!.id, 'cursor', ws)!;
    expect(cursorRelation.status).toBe('active');
    expect(cursorRelation.targets[0]?.createdBy).toBe('existing');

    const claudeLink = path.join(project, '.claude', 'skills', 'work-skill');
    const removed = await box.service.removeWorkspace({ workspaceId: ws });
    expect(removed.snapshot.workspaces).toHaveLength(0);
    expect(await pathExists(claudeLink)).toBe(false);
    expect(await pathExists(codexLink)).toBe(false);
    expect(await pathExists(existingLink)).toBe(true);
    expect(await fs.realpath(existingLink)).toBe(await fs.realpath(existingHome));
    expect(await pathExists(home)).toBe(false);
    expect(await pathExists(existingHome)).toBe(true);
    expect(await fs.readFile(unmanagedFile, 'utf8')).toBe('not managed');
    expect(removed.snapshot.activations).toHaveLength(0);
    expect(removed.leftExistingLinks.length).toBeGreaterThanOrEqual(1);
  });

  it('supports a custom Agent end to end and cleans its projections on removal', async () => {
    await writeSkill(box.skillsDir, 'custom-target');
    const snapshot = await box.service.scan();
    const skill = snapshot.skills.find((item) => item.name === 'custom-target')!;
    const globalDir = path.join(box.root, 'my-agent', 'global-skills');
    const project = path.join(box.root, 'project-custom');
    await ensureDir(project);
    const added = await box.service.addCustomAgent({
      name: 'My Agent',
      globalDir,
      projectSubdir: '.myagent/skills',
      effectiveWhen: '保存后重新加载',
    });
    expect(added.snapshot.agents.some((agent) => agent.id === added.agentId && agent.custom?.projectSubdir === '.myagent/skills')).toBe(true);
    const withWorkspace = await box.service.addWorkspace({ path: project });
    const ws = withWorkspace.workspaceId;
    const globalEnable = await box.service.setActivation({
      skillId: skill.id,
      agentId: added.agentId,
      scopeKey: 'global',
      enabled: true,
    });
    expect(globalEnable.verified).toBe(true);
    expect(await pathExists(path.join(globalDir, 'custom-target'))).toBe(true);
    const adopted = await box.service.adoptSkill({ skillId: skill.id });
    expect(adopted.verified).toBe(true);
    const scoped = await box.service.setActivation({
      skillId: skill.id,
      agentId: added.agentId,
      scopeKey: ws,
      enabled: true,
      replaceConflicts: true,
    });
    expect(scoped.verified).toBe(true);
    const projectLink = path.join(project, '.myagent', 'skills', 'custom-target');
    expect(await pathExists(projectLink)).toBe(true);
    expect(scoped.snapshot.effective[skill.id]![added.agentId]![ws]).toMatchObject({
      visible: true,
      via: 'workspace',
    });
    const managedHome = scoped.snapshot.skills.find((item) => item.id === skill.id)!.homePath;

    const removed = await box.service.removeCustomAgent({ agentId: added.agentId });
    expect(removed.snapshot.agents.some((agent) => agent.id === added.agentId)).toBe(false);
    expect(await pathExists(path.join(globalDir, 'custom-target'))).toBe(false);
    expect(await pathExists(projectLink)).toBe(false);
    expect(await pathExists(managedHome)).toBe(true);
    expect(removed.snapshot.activations).toHaveLength(0);
    expect(removed.removedLinks.length).toBe(1);
  });

  it('validates custom Agent names and directories', async () => {
    await expect(
      box.service.addCustomAgent({ name: 'Claude Code', globalDir: path.join(box.root, 'a'), projectSubdir: '.a/skills' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      box.service.addCustomAgent({ name: 'Escape Agent', globalDir: path.join(box.root, 'b'), projectSubdir: '../outside' }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(
      box.service.addCustomAgent({ name: 'Home Agent', globalDir: box.home, projectSubdir: '.a/skills' }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    const added = await box.service.addCustomAgent({
      name: 'Valid Agent',
      globalDir: path.join(box.root, 'valid-global'),
      projectSubdir: '.valid/skills',
    });
    expect(added.snapshot.agents.find((agent) => agent.id === added.agentId)?.verification).toBe('unverified');
  });
});

describe('local discovery directories and duplicates', () => {
  it('adds and removes a custom local discovery directory without deleting files', async () => {
    const custom = path.join(box.root, 'my-local-skills');
    await writeSkill(custom, 'custom-local', { description: 'From a custom local folder.' });
    const before = await box.service.scan();
    expect(before.skills.some((skill) => skill.name === 'custom-local')).toBe(false);
    const added = await box.service.addLocalDir({ path: custom });
    expect(added.snapshot.skills.some((skill) => skill.name === 'custom-local' && skill.origin === 'local')).toBe(true);
    const customReal = await fs.realpath(custom);
    expect(added.snapshot.localDirs.find((dir) => dir.path === customReal)?.isDefault).toBe(false);
    const removed = await box.service.removeLocalDir({ path: custom });
    expect(removed.snapshot.skills.some((skill) => skill.name === 'custom-local')).toBe(false);
    expect(await pathExists(path.join(custom, 'custom-local', 'SKILL.md'))).toBe(true);
    await expect(box.service.removeLocalDir({ path: box.skillsDir })).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('rejects a local discovery directory inside an Agent root', async () => {
    const inside = path.join(box.home, '.claude', 'skills');
    await ensureDir(inside);
    await expect(box.service.addLocalDir({ path: inside })).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('keeps same-name local copies under one skill row without touching them', async () => {
    await writeSkill(box.skillsDir, 'first-dir', { name: 'dupe-skill', description: 'First copy.' });
    const other = path.join(box.root, 'other-local');
    const duplicate = await writeSkill(other, 'second-dir', { name: 'dupe-skill', description: 'Second copy.' });
    const firstReal = await fs.realpath(path.join(box.skillsDir, 'first-dir'));
    const added = await box.service.addLocalDir({ path: other });
    const matches = added.snapshot.skills.filter((skill) => skill.name === 'dupe-skill');
    expect(matches).toHaveLength(1);
    const skill = matches[0]!;
    expect(skill.description).toBe('First copy.');
    const duplicateReal = await fs.realpath(duplicate);
    expect(skill.duplicates).toEqual([]);
    expect(skill.copies.map((copy) => copy.path).sort()).toEqual([firstReal, duplicateReal].sort());
    expect(await pathExists(path.join(duplicate, 'SKILL.md'))).toBe(true);
    expect(await fs.readFile(path.join(duplicate, 'SKILL.md'), 'utf8')).toContain('Second copy.');
  });
});
