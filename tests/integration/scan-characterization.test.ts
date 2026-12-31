import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Snapshot } from '../../src/shared/contracts';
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

function withoutVolatileFields(snapshot: Snapshot): Omit<Snapshot, 'revision' | 'scannedAt'> {
  const { revision: _revision, scannedAt: _scannedAt, ...stable } = snapshot;
  return stable;
}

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

describe('scan characterization: discovery and copy ownership', () => {
  it('groups same-name shared-root and Claude global copies with a fixed primary and matched native presences', async () => {
    const shared = await writeSkill(box.skillsDir, 'shared-twin', { description: 'Shared root copy.' });
    const claude = await writeSkill(path.join(box.home, '.claude', 'skills'), 'shared-twin', {
      description: 'Claude root copy.',
    });
    const sharedReal = await fs.realpath(shared);
    const claudeReal = await fs.realpath(claude);

    const first = await box.service.scan();
    let skill = first.skills.find((item) => item.name === 'shared-twin')!;
    expect(first.skills.filter((item) => item.name === 'shared-twin')).toHaveLength(1);
    expect(skill.ownerScope).toBe('global');
    expect(skill.placement).toBe('in-place');
    expect(skill.homePath).toBe(sharedReal);
    expect(skill.copies.map((copy) => copy.path)).toEqual([sharedReal, claudeReal]);
    expect(skill.copies.every((copy) => !copy.managed)).toBe(true);

    for (const agentId of ['dsh', 'codex']) {
      const cell = first.effective[skill.id]![agentId]!.global!;
      expect(cell).toMatchObject({ visible: true, status: 'available', via: 'native' });
      expect(cell.winner?.matchedCopyPath).toBe(sharedReal);
      expect(cell.presences.find((presence) => presence.kind === 'native')?.matchedCopyPath).toBe(sharedReal);
    }
    const claudeCell = first.effective[skill.id]!['claude-code']!.global!;
    expect(claudeCell).toMatchObject({ visible: true, status: 'available', via: 'native' });
    expect(claudeCell.winner?.matchedCopyPath).toBe(claudeReal);
    expect(claudeCell.presences.find((presence) => presence.kind === 'native')?.matchedCopyPath).toBe(claudeReal);

    const second = await box.service.scan();
    const third = await box.service.scan();
    for (const snapshot of [second, third]) {
      skill = snapshot.skills.find((item) => item.name === 'shared-twin')!;
      expect(skill.id).toBe(first.skills.find((item) => item.name === 'shared-twin')!.id);
      expect(skill.homePath).toBe(sharedReal);
      expect(skill.copies.map((copy) => copy.path)).toEqual([sharedReal, claudeReal]);
      expect(snapshot.effective[skill.id]!['claude-code']!.global!.winner?.matchedCopyPath).toBe(claudeReal);
    }
  });

  it('claims a global-root link pointing at a workspace-owned copy instead of creating a duplicate global skill', async () => {
    const project = path.join(box.root, 'project-claimed-link');
    const owned = await writeSkill(path.join(project, '.agents', 'skills'), 'owned-by-project', {
      description: 'Workspace-owned copy.',
    });
    const ownedReal = await fs.realpath(owned);
    const globalLink = path.join(box.home, '.codex', 'skills', 'owned-by-project');
    await linkDir(ownedReal, globalLink);

    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const rows = added.snapshot.skills.filter((item) => item.name === 'owned-by-project');
    expect(rows).toHaveLength(1);
    const skill = rows[0]!;
    expect(skill.ownerScope).toBe(ws);
    expect(skill.placement).toBe('in-place');
    expect(skill.copies.map((copy) => copy.path)).toEqual([ownedReal]);

    const activation = findActivation(added.snapshot, skill.id, 'codex', 'global')!;
    expect(activation).toMatchObject({ status: 'active' });
    expect(activation.targets).toHaveLength(1);
    expect(activation.targets[0]).toMatchObject({
      path: globalLink,
      createdBy: 'existing',
      status: 'active',
      rootScope: 'global',
    });
    expect(added.snapshot.activations).toHaveLength(1);
    expect(await fs.realpath(globalLink)).toBe(ownedReal);
    expect(added.snapshot.effective[skill.id]!['codex']!.global).toMatchObject({
      visible: true,
      status: 'available',
      via: 'global',
    });
    // Codex still reads its project copy natively inside the workspace.
    expect(added.snapshot.effective[skill.id]!['codex']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
  });

  it('leaves a same-name link to an unrelated valid skill alone', async () => {
    const project = path.join(box.root, 'project-unrelated-link');
    const owned = await writeSkill(path.join(project, '.agents', 'skills'), 'twin-name', {
      description: 'Workspace twin.',
    });
    const ownedReal = await fs.realpath(owned);
    const elsewhere = await writeSkill(path.join(box.root, 'elsewhere'), 'twin-name', {
      description: 'Unrelated twin.',
    });
    const elsewhereReal = await fs.realpath(elsewhere);
    const unrelatedLink = path.join(project, '.claude', 'skills', 'twin-name');
    await linkDir(elsewhereReal, unrelatedLink);

    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const rows = added.snapshot.skills.filter((item) => item.name === 'twin-name');
    expect(rows).toHaveLength(1);
    const skill = rows[0]!;
    expect(skill.ownerScope).toBe(ws);
    expect(skill.copies.map((copy) => copy.path)).toEqual([ownedReal]);
    expect(added.snapshot.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);
    expect((await fs.lstat(unrelatedLink)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(unrelatedLink)).toBe(elsewhereReal);

    const claudeCell = added.snapshot.effective[skill.id]!['claude-code']![ws]!;
    expect(claudeCell).toMatchObject({ visible: false, status: 'shadowed', via: 'other' });
    expect(claudeCell.shadowedBy).toMatchObject({ kind: 'unmanaged-skill', path: unrelatedLink });
    expect(added.snapshot.effective[skill.id]!['dsh']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
  });
});

describe('scan characterization: activation reconciliation', () => {
  it('drops missing targets, keeps blocked issues with exact fields, and closes records and issues when none remain', async () => {
    const project = path.join(box.root, 'project-reconcile-targets');
    const home = await writeSkill(path.join(project, '.claude', 'skills'), 'reconcile-targets', {
      description: 'Workspace copy.',
    });
    const homeReal = await fs.realpath(home);
    const codexLink = path.join(box.home, '.codex', 'skills', 'reconcile-targets');
    const sharedLink = path.join(box.home, '.agents', 'skills', 'reconcile-targets');
    await linkDir(homeReal, codexLink);
    await linkDir(homeReal, sharedLink);

    const added = await box.service.addWorkspace({ path: project });
    const skill = added.snapshot.skills.find((item) => item.name === 'reconcile-targets')!;
    const codexRecord = findActivation(added.snapshot, skill.id, 'codex', 'global')!;
    expect(codexRecord).toMatchObject({ status: 'active' });
    expect(codexRecord.targets.map((target) => [target.path, target.createdBy, target.status])).toEqual([
      [codexLink, 'existing', 'active'],
      [sharedLink, 'existing', 'active'],
    ]);
    const dshRecord = findActivation(added.snapshot, skill.id, 'dsh', 'global')!;
    expect(dshRecord.targets.map((target) => target.path)).toEqual([sharedLink]);

    // Removing one target drops it from the record but keeps the activation active.
    await fs.unlink(codexLink);
    const afterPartialLoss = await box.service.scan();
    const codexAfterLoss = findActivation(afterPartialLoss, skill.id, 'codex', 'global')!;
    expect(codexAfterLoss.status).toBe('active');
    expect(codexAfterLoss.targets.map((target) => target.path)).toEqual([sharedLink]);
    expect(afterPartialLoss.issues.filter((issue) => issue.status === 'open')).toHaveLength(0);

    // Replacing the remaining target with an occupied directory blocks both readers and opens keyed issues.
    await fs.unlink(sharedLink);
    await ensureDir(sharedLink);
    await fs.writeFile(path.join(sharedLink, 'notes.txt'), 'occupied by user\n', 'utf8');
    const blocked = await box.service.scan();
    const codexBlocked = findActivation(blocked, skill.id, 'codex', 'global')!;
    expect(codexBlocked.status).toBe('blocked');
    expect(codexBlocked.targets).toHaveLength(1);
    expect(codexBlocked.targets[0]).toMatchObject({
      path: sharedLink,
      createdBy: 'existing',
      status: 'blocked',
    });
    expect(codexBlocked.targets[0]?.message).toContain('实体目录');

    const codexIssueKey = `activation:${skill.id}:codex:global`;
    const codexIssue = blocked.issues.find((issue) => issue.key === codexIssueKey)!;
    expect(codexIssue).toMatchObject({
      kind: 'activation-blocked',
      severity: 'warning',
      status: 'open',
      skillId: skill.id,
      skillName: 'reconcile-targets',
      agentId: 'codex',
      scopeKey: 'global',
      actions: [],
    });
    expect(codexIssue.title).toContain('投影被阻塞');
    // Issue bodies use the portable display path for targets.
    expect(codexIssue.body).toContain('~/.agents/skills/reconcile-targets');
    expect(codexIssue.body).toContain('目标位置被一个实体目录占用');
    const dshIssue = blocked.issues.find((issue) => issue.key === `activation:${skill.id}:dsh:global`);
    expect(dshIssue).toMatchObject({ kind: 'activation-blocked', status: 'open', agentId: 'dsh', scopeKey: 'global' });
    expect(await fs.readFile(path.join(sharedLink, 'notes.txt'), 'utf8')).toBe('occupied by user\n');

    // Removing the occupancy drops the last target: records disappear and issues close.
    await fs.rm(sharedLink, { recursive: true, force: true });
    const cleared = await box.service.scan();
    expect(cleared.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);
    expect(cleared.issues.filter((issue) => issue.status === 'open' && issue.skillId === skill.id)).toHaveLength(0);
    expect(cleared.issues.find((issue) => issue.key === codexIssueKey)?.status).toBe('resolved');
    expect(cleared.skills.some((item) => item.id === skill.id)).toBe(true);
    expect(await pathExists(home)).toBe(true);
  });

  it('removes dangling app-created links while leaving existing links untouched on scan', async () => {
    const project = path.join(box.root, 'project-dangling-links');
    const home = await writeSkill(path.join(project, '.agents', 'skills'), 'dangling-skill', {
      description: 'Will vanish.',
    });
    const existingLink = path.join(project, '.cursor', 'skills', 'dangling-skill');
    await linkDir(home, existingLink);

    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'dangling-skill')!;
    const cursorRecord = findActivation(added.snapshot, skill.id, 'cursor', ws)!;
    expect(cursorRecord.targets[0]).toMatchObject({ path: existingLink, createdBy: 'existing', status: 'active' });

    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: ws,
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const appLink = path.join(project, '.claude', 'skills', 'dangling-skill');
    const claudeRecord = findActivation(enabled.snapshot, skill.id, 'claude-code', ws)!;
    expect(claudeRecord.targets[0]).toMatchObject({ path: appLink, createdBy: 'app', status: 'active' });
    expect(await pathExists(appLink)).toBe(true);

    await fs.rm(home, { recursive: true, force: true });
    const after = await box.service.scan();
    expect(after.skills.some((item) => item.name === 'dangling-skill')).toBe(false);
    expect(after.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);
    expect(after.issues.filter((issue) => issue.status === 'open' && issue.skillId === skill.id)).toHaveLength(0);
    expect(await pathExists(appLink)).toBe(false);
    expect((await fs.lstat(existingLink)).isSymbolicLink()).toBe(true);
  });
});

describe('scan characterization: effective state fixture', () => {
  it('reports native, global, workspace, shadowed and blocked cells with their notes', async () => {
    const project = path.join(box.root, 'project-effective');
    const alpha = await writeSkill(path.join(project, '.agents', 'skills'), 'alpha', {
      description: 'Native workspace skill.',
    });
    const alphaReal = await fs.realpath(alpha);
    await writeSkill(path.join(project, '.claude', 'skills'), 'gamma', {
      description: 'Workspace gamma shadowing the global one.',
    });
    const occupiedDelta = path.join(project, '.codex', 'skills', 'delta');
    await ensureDir(occupiedDelta);
    await fs.writeFile(path.join(occupiedDelta, 'notes.txt'), 'not a skill\n', 'utf8');
    await writeSkill(box.skillsDir, 'beta', { description: 'Global beta.' });
    await writeSkill(box.skillsDir, 'gamma', { description: 'Global gamma.' });
    await writeSkill(box.skillsDir, 'delta', { description: 'Global delta.' });

    const scanned = await box.service.scan();
    for (const name of ['beta', 'gamma', 'delta']) {
      const skill = scanned.skills.find((item) => item.name === name)!;
      const adopted = await box.service.adoptSkill({ skillId: skill.id });
      expect(adopted.verified).toBe(true);
    }
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;

    const betaId = added.snapshot.skills.find((item) => item.name === 'beta')!.id;
    const gammaGlobalId = added.snapshot.skills.find((item) => item.name === 'gamma' && item.ownerScope === 'global')!.id;
    const gammaWorkspaceId = added.snapshot.skills.find((item) => item.name === 'gamma' && item.ownerScope === ws)!.id;
    const deltaId = added.snapshot.skills.find((item) => item.name === 'delta')!.id;
    const alphaId = added.snapshot.skills.find((item) => item.name === 'alpha')!.id;

    await box.service.setActivation({ skillId: betaId, agentId: 'claude-code', scopeKey: 'global', enabled: true });
    await box.service.setActivation({ skillId: betaId, agentId: 'cursor', scopeKey: ws, enabled: true });
    const enabled = await box.service.setActivation({
      skillId: gammaGlobalId,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    const snapshot = enabled.snapshot;

    // native
    const alphaNative = snapshot.effective[alphaId]!['dsh']![ws]!;
    expect(alphaNative).toMatchObject({ visible: true, status: 'available', via: 'native' });
    expect(alphaNative.winner?.matchedCopyPath).toBe(alphaReal);
    expect(alphaNative.note).toContain('原生可见');

    // global
    const claudeGlobal = snapshot.effective[betaId]!['claude-code']!.global!;
    expect(claudeGlobal).toMatchObject({ visible: true, status: 'available', via: 'global' });
    expect(claudeGlobal.note).toContain('全局投影已验证');
    const claudeInWorkspace = snapshot.effective[betaId]!['claude-code']![ws]!;
    expect(claudeInWorkspace).toMatchObject({ visible: true, status: 'available', via: 'global' });
    expect(claudeInWorkspace.note).toContain('由全局投影生效');

    // workspace
    const cursorInWorkspace = snapshot.effective[betaId]!.cursor![ws]!;
    expect(cursorInWorkspace).toMatchObject({ visible: true, status: 'available', via: 'workspace' });
    expect(cursorInWorkspace.note).toContain('项目级投影');

    // shadowed: global gamma overridden by same-name workspace directory
    expect(gammaGlobalId).not.toBe(gammaWorkspaceId);
    const shadowed = snapshot.effective[gammaGlobalId]!['claude-code']![ws]!;
    const shadowPath = path.join(project, '.claude', 'skills', 'gamma');
    expect(shadowed).toMatchObject({ visible: false, status: 'shadowed', via: 'other' });
    expect(shadowed.shadowedBy).toMatchObject({ kind: 'unmanaged-skill', path: shadowPath, matchesHome: false });
    expect(shadowed.note).toContain('会先读取自己目录里的同名技能 gamma');
    expect(shadowed.note).toContain(shadowPath);
    expect(shadowed.note).toContain('不会生效');
    expect(shadowed.note).toContain('改名或移走');
    expect(snapshot.effective[gammaWorkspaceId]!['claude-code']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });

    // blocked: occupied enable position for delta in the workspace
    const blocked = snapshot.effective[deltaId]!['codex']![ws]!;
    expect(blocked).toMatchObject({ visible: false, status: 'blocked', via: 'none' });
    expect(blocked.shadowedBy).toBeUndefined();
    expect(blocked.winner).toBeUndefined();
    const blocker = blocked.presences.find((presence) => presence.kind === 'blocker')!;
    expect(blocker).toMatchObject({ path: occupiedDelta, matchesHome: false });
    expect(blocker.detail).toContain('不含 SKILL.md');
    expect(blocked.note).toContain('无法启用');
    expect(blocked.note).toContain(occupiedDelta);
    expect(blocked.note).toContain('已被占用');
    expect(blocked.note).toContain('同名目录不含 SKILL.md');
    expect(blocked.note).toContain('改名或移走');
  });
});

describe('scan characterization: clean scan stability', () => {
  it('leaves config.json byte-identical across repeated scans of an in-place global and workspace layout', async () => {
    const project = path.join(box.root, 'project-stable-scan');
    await ensureDir(project);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const globalInPlace = await writeSkill(path.join(box.home, '.claude', 'skills'), 'stable-global', {
      description: 'In-place global skill.',
    });
    const globalReal = await fs.realpath(globalInPlace);
    await writeSkill(path.join(project, '.agents', 'skills'), 'stable-workspace', {
      description: 'In-place workspace skill.',
    });
    const existingLink = path.join(project, '.cursor', 'skills', 'stable-global');
    await linkDir(globalReal, existingLink);

    const first = await box.service.scan();
    const globalSkill = first.skills.find((item) => item.name === 'stable-global')!;
    const workspaceSkill = first.skills.find((item) => item.name === 'stable-workspace')!;
    expect(globalSkill).toMatchObject({ ownerScope: 'global', placement: 'in-place', homePath: globalReal });
    expect(workspaceSkill).toMatchObject({ ownerScope: ws, placement: 'in-place' });
    const activation = findActivation(first, globalSkill.id, 'cursor', ws)!;
    expect(activation.status).toBe('active');
    expect(activation.targets[0]).toMatchObject({ path: existingLink, createdBy: 'existing', status: 'active' });

    const configAfterFirst = await fs.readFile(path.join(box.data, 'config.json'), 'utf8');
    const second = await box.service.scan();
    const configAfterSecond = await fs.readFile(path.join(box.data, 'config.json'), 'utf8');
    expect(configAfterSecond).toBe(configAfterFirst);
    expect(withoutVolatileFields(second)).toEqual(withoutVolatileFields(first));

    const third = await box.service.scan();
    const configAfterThird = await fs.readFile(path.join(box.data, 'config.json'), 'utf8');
    expect(configAfterThird).toBe(configAfterFirst);
    expect(withoutVolatileFields(third)).toEqual(withoutVolatileFields(first));
    expect(await pathExists(existingLink)).toBe(true);
    expect(await pathExists(globalInPlace)).toBe(true);
  });
});
