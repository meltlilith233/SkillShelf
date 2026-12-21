import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SkillshelfService } from '../../src/core/service';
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

function makeLinkType(): 'junction' | 'dir' {
  return process.platform === 'win32' ? 'junction' : 'dir';
}

async function linkDir(target: string, link: string): Promise<void> {
  await ensureDir(path.dirname(link));
  await fs.symlink(target, link, makeLinkType());
}

describe('workspace-owned skills', () => {
  it('indexes project skills in place without touching project files or the global shelf', async () => {
    await writeSkill(box.skillsDir, 'global-skill');
    const project = path.join(box.root, 'project-owned');
    const projectSkill = await writeSkill(path.join(project, '.claude', 'skills'), 'project-skill', {
      files: { 'notes/keep.txt': 'project asset\n' },
    });
    const projectSkillReal = await fs.realpath(projectSkill);
    const before = await fs.readFile(path.join(projectSkill, 'SKILL.md'), 'utf8');

    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const visibleSkills = added.snapshot.skills.filter((skill) => skill.name === 'project-skill');
    expect(visibleSkills).toHaveLength(1);
    const skill = visibleSkills[0]!;
    expect(skill.ownerScope).toBe(ws);
    expect(skill.origin).toBe('local');
    expect(skill.homePath).toBe(projectSkillReal);
    expect((await fs.lstat(projectSkill)).isSymbolicLink()).toBe(false);
    expect(await fs.readFile(path.join(projectSkill, 'SKILL.md'), 'utf8')).toBe(before);
    expect(await fs.readFile(path.join(projectSkill, 'notes', 'keep.txt'), 'utf8')).toBe('project asset\n');
    expect(await pathExists(path.join(box.data, 'library', 'local', 'project-skill'))).toBe(false);

    // Global shelf only contains global-owned skills.
    expect(added.snapshot.skills.filter((item) => item.ownerScope === 'global').map((item) => item.name)).toEqual([
      'global-skill',
    ]);

    // Native visibility for Claude, no record needed.
    expect(added.snapshot.effective[skill.id]!['claude-code']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
    // Other contexts are unavailable.
    expect(added.snapshot.effective[skill.id]!['claude-code']!.global).toMatchObject({
      visible: false,
      status: 'not-visible',
    });

    // Enabling for another Agent writes a project link; disabling removes only that link.
    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: ws,
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const codexLink = path.join(project, '.codex', 'skills', 'project-skill');
    expect((await fs.lstat(codexLink)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(codexLink)).toBe(projectSkillReal);
    expect(enabled.snapshot.effective[skill.id]!['codex']![ws]).toMatchObject({
      visible: true,
      via: 'workspace',
      status: 'available',
    });

    const disabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: ws,
      enabled: false,
    });
    expect(disabled.verified).toBe(true);
    expect(await pathExists(codexLink)).toBe(false);
    expect(await pathExists(projectSkill)).toBe(true);
  });

  it('requires adopting an in-place workspace skill before enabling it outside its owning workspace', async () => {
    const project = path.join(box.root, 'project-scope');
    const projectSkill = await writeSkill(path.join(project, '.claude', 'skills'), 'scoped-skill');
    const otherProject = path.join(box.root, 'project-other');
    await ensureDir(otherProject);
    const added = await box.service.addWorkspace({ path: project, name: 'Film' });
    const other = await box.service.addWorkspace({ path: otherProject, name: 'Design' });
    const skill = added.snapshot.skills.find((item) => item.name === 'scoped-skill')!;

    await expect(
      box.service.setActivation({ skillId: skill.id, agentId: 'codex', scopeKey: 'global', enabled: true }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(
      box.service.setActivation({ skillId: skill.id, agentId: 'codex', scopeKey: other.workspaceId, enabled: true }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(await pathExists(path.join(box.home, '.codex', 'skills', 'scoped-skill'))).toBe(false);
    expect(await pathExists(path.join(otherProject, '.codex', 'skills', 'scoped-skill'))).toBe(false);

    const batch = await box.service.setBatchActivation({
      skillIds: [skill.id],
      agentIds: ['codex'],
      scopeKey: 'global',
      enabled: true,
    });
    expect(batch.results[0]).toMatchObject({ outcome: 'skipped' });
    expect(batch.results[0]?.message).toContain('纳入管理');
    expect(await pathExists(projectSkill)).toBe(true);

    const adopted = await box.service.adoptSkill({ skillId: skill.id });
    expect(adopted.verified).toBe(true);
    const managed = adopted.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(managed.ownerScope).toBe(added.workspaceId);
    expect(managed.placement).toBe('managed');
    expect(await pathExists(projectSkill)).toBe(false);
    expect(managed.homePath).toBe(
      await fs.realpath(path.join(box.data, 'library', 'workspaces', added.workspaceId, 'scoped-skill')),
    );

    const globalEnabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: 'global',
      enabled: true,
    });
    expect(globalEnabled.verified).toBe(true);
    expect(await fs.realpath(path.join(box.home, '.codex', 'skills', 'scoped-skill'))).toBe(managed.homePath);
    const otherEnabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'cursor',
      scopeKey: other.workspaceId,
      enabled: true,
    });
    expect(otherEnabled.verified).toBe(true);
    expect(await fs.realpath(path.join(otherProject, '.cursor', 'skills', 'scoped-skill'))).toBe(managed.homePath);
    expect(otherEnabled.snapshot.effective[skill.id]!['codex']!.global).toMatchObject({
      visible: true,
      via: 'global',
    });
    expect(otherEnabled.snapshot.effective[skill.id]!['cursor']![other.workspaceId]).toMatchObject({
      visible: true,
      via: 'workspace',
    });
  });

  it('lets global and workspace skills share a name, and resolves shadowing honestly', async () => {
    await writeSkill(box.skillsDir, 'shared-name', { description: 'Global copy.' });
    const project = path.join(box.root, 'project-dupe');
    await writeSkill(path.join(project, '.claude', 'skills'), 'shared-name', {
      description: 'Workspace copy.',
    });
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const matches = added.snapshot.skills.filter((item) => item.name === 'shared-name');
    expect(matches).toHaveLength(2);
    const globalSkill = matches.find((item) => item.ownerScope === 'global')!;
    const workspaceSkill = matches.find((item) => item.ownerScope === ws)!;
    expect(globalSkill.id).not.toBe(workspaceSkill.id);

    const enabled = await box.service.setActivation({
      skillId: globalSkill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const cell = enabled.snapshot.effective[globalSkill.id]!['claude-code']![ws]!;
    expect(cell).toMatchObject({ visible: false, status: 'shadowed', via: 'other' });
    expect(cell.shadowedBy?.path).toBe(path.join(await fs.realpath(project), '.claude', 'skills', 'shared-name'));
    expect(enabled.snapshot.effective[workspaceSkill.id]!['claude-code']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
  });

  it('treats same-name directories in different Agent roots as copies of one skill row', async () => {
    const project = path.join(box.root, 'project-same-name-copies');
    const sharedCopy = await writeSkill(path.join(project, '.agents', 'skills'), 'acestep', {
      description: 'Shared copy.',
    });
    const claudeCopy = await writeSkill(path.join(project, '.claude', 'skills'), 'acestep', {
      description: 'Claude copy.',
    });
    const sharedCopyReal = await fs.realpath(sharedCopy);
    const claudeCopyReal = await fs.realpath(claudeCopy);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skills = added.snapshot.skills.filter((item) => item.name === 'acestep');
    expect(skills).toHaveLength(1);
    const skill = skills[0]!;
    expect(skill.ownerScope).toBe(ws);
    expect(skill.homePath).toBe(sharedCopyReal);
    expect(skill.duplicates).toEqual([]);
    expect(skill.copies.map((copy) => copy.path)).toEqual([sharedCopyReal, claudeCopyReal]);
    expect(skill.copies.every((copy) => !copy.managed)).toBe(true);

    expect(added.snapshot.effective[skill.id]!['dsh']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
    const claudeCell = added.snapshot.effective[skill.id]!['claude-code']![ws]!;
    expect(claudeCell).toMatchObject({ visible: true, status: 'available', via: 'native' });
    expect(claudeCell.winner?.path).toBe(claudeCopyReal);
    expect(claudeCell.winner?.matchedCopyPath).toBe(claudeCopyReal);
    expect(claudeCell.shadowedBy).toBeUndefined();
    expect(added.snapshot.effective[skill.id]!['codex']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
    expect(added.snapshot.effective[skill.id]!['codex']![ws]?.winner?.matchedCopyPath).toBe(sharedCopyReal);

    // Batch activation skips the Agent that already reads its copy directly.
    const batch = await box.service.setBatchActivation({
      skillIds: [skill.id],
      agentIds: ['claude-code'],
      scopeKey: ws,
      enabled: true,
    });
    expect(batch.results[0]).toMatchObject({ outcome: 'skipped' });
    expect(batch.results[0]?.message).toContain('原生可见');
    expect(batch.snapshot.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);
    expect(
      batch.snapshot.issues.some((item) => item.kind === 'activation-blocked' && item.skillId === skill.id),
    ).toBe(false);

    // Direct activation notes the Agent already reads its own copy, without writing a record or an issue.
    const direct = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: ws,
      enabled: true,
    });
    expect(direct.outcome).toBe('active');
    expect(direct.verified).toBe(true);
    expect(direct.message).toContain('无需再启用');
    expect(direct.snapshot.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);
    expect(
      direct.snapshot.issues.some((item) => item.kind === 'activation-blocked' && item.skillId === skill.id),
    ).toBe(false);
    expect((await fs.lstat(claudeCopy)).isSymbolicLink()).toBe(false);
    expect(await fs.readFile(path.join(claudeCopy, 'SKILL.md'), 'utf8')).toContain('Claude copy.');

    // A skill that exists only in the shared root stays off for Claude and enables normally.
    const sharedOnly = await writeSkill(path.join(project, '.agents', 'skills'), 'shared-only');
    const rescanned = await box.service.scan();
    const onlySkill = rescanned.skills.find((item) => item.name === 'shared-only')!;
    expect(onlySkill.ownerScope).toBe(ws);
    expect(rescanned.effective[onlySkill.id]!['claude-code']![ws]).toMatchObject({
      visible: false,
      status: 'not-visible',
    });
    const enabled = await box.service.setActivation({
      skillId: onlySkill.id,
      agentId: 'claude-code',
      scopeKey: ws,
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const link = path.join(project, '.claude', 'skills', 'shared-only');
    expect(await fs.realpath(link)).toBe(await fs.realpath(sharedOnly));
  });

  it('removes workspace registration without deleting project skills or leaving global shelf residue', async () => {
    const project = path.join(box.root, 'project-remove-owned');
    const projectSkill = await writeSkill(path.join(project, '.claude', 'skills'), 'stay-put');
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'stay-put')!;
    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: ws,
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const codexLink = path.join(project, '.codex', 'skills', 'stay-put');
    expect(await pathExists(codexLink)).toBe(true);

    const removed = await box.service.removeWorkspace({ workspaceId: ws });
    expect(await pathExists(codexLink)).toBe(false);
    expect(await pathExists(projectSkill)).toBe(true);
    expect(await fs.readFile(path.join(projectSkill, 'SKILL.md'), 'utf8')).toContain('stay-put');
    expect(removed.snapshot.skills.some((item) => item.name === 'stay-put')).toBe(false);
    expect(removed.snapshot.skills.every((item) => item.ownerScope === 'global')).toBe(true);
    expect(removed.snapshot.activations).toHaveLength(0);
  });

  it('moves a removed workspace skill directory into the recycle bin', async () => {
    await writeSkill(box.skillsDir, 'global-kept');
    const project = path.join(box.root, 'project-hide');
    const projectSkill = await writeSkill(path.join(project, '.claude', 'skills'), 'hidden-skill');
    const added = await box.service.addWorkspace({ path: project });
    const skill = added.snapshot.skills.find((item) => item.name === 'hidden-skill')!;
    const removed = await box.service.removeSkills({ skillIds: [skill.id] });
    expect(removed.results[0]).toMatchObject({ outcome: 'ok' });
    expect(removed.results[0]?.trashId).toBeTruthy();
    expect(removed.snapshot.skills.some((item) => item.name === 'hidden-skill')).toBe(false);
    expect(removed.snapshot.skills.some((item) => item.name === 'global-kept' && item.ownerScope === 'global')).toBe(
      true,
    );
    expect(await pathExists(projectSkill)).toBe(false);
    const trashEntry = removed.snapshot.trash.find((entry) => entry.id === removed.results[0]?.trashId)!;
    expect(trashEntry).toMatchObject({ name: 'hidden-skill', ownerScope: added.workspaceId, originalHomePath: projectSkill });
    expect(await pathExists(path.join(trashEntry.trashPath, 'SKILL.md'))).toBe(true);
    const rescanned = await box.service.scan();
    expect(rescanned.skills.some((item) => item.name === 'hidden-skill')).toBe(false);
  });

  it('adopts a global in-place skill before using it in a workspace, and cleans only the project link on removal', async () => {
    const origin = await writeSkill(box.skillsDir, 'borrowed-skill');
    const project = path.join(box.root, 'project-borrow');
    await ensureDir(project);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'borrowed-skill')!;
    expect(skill.ownerScope).toBe('global');
    expect(skill.placement).toBe('in-place');

    // Enabling in a workspace is refused while the skill sits in place outside it.
    await expect(
      box.service.setActivation({ skillId: skill.id, agentId: 'claude-code', scopeKey: ws, enabled: true }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    const adopted = await box.service.adoptSkill({ skillId: skill.id });
    expect(adopted.verified).toBe(true);
    const managed = adopted.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(managed.ownerScope).toBe('global');
    expect(managed.placement).toBe('managed');
    expect(await pathExists(origin)).toBe(false);
    expect(managed.homePath).toBe(await fs.realpath(path.join(box.data, 'library', 'local', 'borrowed-skill')));

    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: ws,
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const link = path.join(project, '.codex', 'skills', 'borrowed-skill');
    expect(await fs.realpath(link)).toBe(managed.homePath);
    expect(enabled.snapshot.skills.find((item) => item.id === skill.id)?.ownerScope).toBe('global');

    const removed = await box.service.removeWorkspace({ workspaceId: ws });
    expect(await pathExists(link)).toBe(false);
    const remaining = removed.snapshot.skills.find((item) => item.id === skill.id);
    expect(remaining?.ownerScope).toBe('global');
    expect(remaining?.placement).toBe('managed');
    expect(remaining?.homePath).toBe(managed.homePath);
    expect(removed.snapshot.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);
    expect(await pathExists(path.join(managed.homePath, 'SKILL.md'))).toBe(true);
  });

  it('keeps a skill found in a global Agent root in place until it is enabled outside the global scope', async () => {
    const origin = await writeSkill(path.join(box.home, '.claude', 'skills'), 'global-adopted');
    const first = await box.service.scan();
    const skill = first.skills.find((item) => item.name === 'global-adopted')!;
    expect(skill.ownerScope).toBe('global');
    expect(skill.placement).toBe('in-place');
    expect(skill.homePath).toBe(await fs.realpath(origin));
    expect(first.effective[skill.id]!['claude-code']!.global).toMatchObject({ visible: true, via: 'native' });

    const project = path.join(box.root, 'project-borrow-adopted');
    await ensureDir(project);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    // Claude reads ~/.claude/skills natively in every workspace, so it is already visible there.
    const rescannedNative = await box.service.scan();
    expect(rescannedNative.effective[skill.id]!['claude-code']![ws]).toMatchObject({
      visible: true,
      via: 'native',
    });
    // Another Agent cannot be enabled in the workspace until the in-place Home is taken under management.
    await expect(
      box.service.setActivation({ skillId: skill.id, agentId: 'codex', scopeKey: ws, enabled: true }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    const adopted = await box.service.adoptSkill({ skillId: skill.id });
    expect(adopted.verified).toBe(true);
    const after = adopted.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(after.ownerScope).toBe('global');
    expect(after.placement).toBe('managed');
    expect(after.homePath.startsWith(box.data)).toBe(true);
    expect(await pathExists(origin)).toBe(false);

    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: ws,
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const rescanned = await box.service.scan();
    expect(await fs.realpath(path.join(project, '.claude', 'skills', 'global-adopted'))).toBe(after.homePath);
    expect(rescanned.issues.some((item) => item.kind === 'workspace-adoption')).toBe(false);
  });
});

describe('legacy workspace adoption recovery', () => {
  function legacyConfig(project: string, libraryHome: string, linkPath: string, extra: Partial<Record<string, unknown>> = {}) {
    const now = new Date().toISOString();
    return {
      schemaVersion: 1,
      settings: {
        refreshIntervalMinutes: 0,
        closeToTray: true,
        theme: 'system',
        localDiscoveryDirs: [],
      },
      workspaces: [{ id: 'ws-legacy', name: 'Legacy Project', path: project, createdAt: now }],
      customAgents: [],
      sources: [],
      remoteSkills: [],
      localSkills: [
        {
          id: 'local_legacy',
          name: 'legacy-skill',
          description: 'Adopted from a workspace.',
          homePath: libraryHome,
          invocation: { modelInvocable: null, userInvocable: null, note: '' },
          createdAt: now,
          updatedAt: now,
        },
      ],
      activations: [
        {
          id: 'act_legacy',
          skillId: 'local_legacy',
          skillName: 'legacy-skill',
          agentId: 'claude-code',
          scopeKey: 'ws-legacy',
          targets: [
            {
              path: linkPath,
              rootPath: path.dirname(linkPath),
              rootLabel: '项目 Claude 目录',
              rootScope: 'workspace',
              workspaceId: 'ws-legacy',
              createdBy: 'app',
              addedAt: now,
            },
          ],
          createdAt: now,
        },
      ],
      issues: [],
      ignoredLocalSkills: [],
      ...extra,
    };
  }

  it('moves an unambiguous adopted skill back into its project and removes the global record', async () => {
    const project = path.join(box.root, 'legacy-project');
    const legacyHome = path.join(box.data, 'library', 'local', 'legacy-skill');
    await writeSkill(path.dirname(legacyHome), 'legacy-skill', {
      files: { 'asset.txt': 'keep this\n' },
    });
    const linkPath = path.join(project, '.claude', 'skills', 'legacy-skill');
    await linkDir(legacyHome, linkPath);
    const config = legacyConfig(project, legacyHome, linkPath);
    await fs.writeFile(path.join(box.data, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    await ensureDir(path.join(box.home, '.claude'));

    const service = new SkillshelfService({ homeDir: box.home, dataDir: box.data });
    const snapshot = await service.init();
    const skill = snapshot.skills.find((item) => item.name === 'legacy-skill')!;
    expect(skill.ownerScope).toBe('ws-legacy');
    expect(skill.homePath).toBe(await fs.realpath(path.join(project, '.claude', 'skills', 'legacy-skill')));
    expect((await fs.lstat(path.join(project, '.claude', 'skills', 'legacy-skill'))).isSymbolicLink()).toBe(false);
    expect(await fs.readFile(path.join(project, '.claude', 'skills', 'legacy-skill', 'asset.txt'), 'utf8')).toBe(
      'keep this\n',
    );
    expect(await pathExists(legacyHome)).toBe(false);
    expect(snapshot.activations).toHaveLength(0);
    expect(snapshot.issues.some((item) => item.kind === 'workspace-adoption' && item.status === 'open')).toBe(false);
  });

  it('keeps an ambiguous adopted skill in the global shelf with a resolvable notice', async () => {
    const project = path.join(box.root, 'legacy-ambiguous');
    const legacyHome = path.join(box.data, 'library', 'local', 'legacy-skill');
    await writeSkill(path.dirname(legacyHome), 'legacy-skill');
    const linkPath = path.join(project, '.claude', 'skills', 'legacy-skill');
    await linkDir(legacyHome, linkPath);
    const config = legacyConfig(project, legacyHome, linkPath);
    // Also globally enabled, so the original project path is not the only owner.
    const now = new Date().toISOString();
    (config.activations as unknown[]).push({
      id: 'act_global',
      skillId: 'local_legacy',
      skillName: 'legacy-skill',
      agentId: 'claude-code',
      scopeKey: 'global',
      targets: [
        {
          path: path.join(box.home, '.claude', 'skills', 'legacy-skill'),
          rootPath: path.join(box.home, '.claude', 'skills'),
          rootLabel: 'Claude 用户目录',
          rootScope: 'global',
          workspaceId: null,
          createdBy: 'app',
          addedAt: now,
        },
      ],
      createdAt: now,
    });
    await linkDir(legacyHome, path.join(box.home, '.claude', 'skills', 'legacy-skill'));
    await fs.writeFile(path.join(box.data, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');

    const service = new SkillshelfService({ homeDir: box.home, dataDir: box.data });
    const snapshot = await service.init();
    const skill = snapshot.skills.find((item) => item.name === 'legacy-skill')!;
    expect(skill.ownerScope).toBe('global');
    expect(await pathExists(legacyHome)).toBe(true);
    const issue = snapshot.issues.find((item) => item.kind === 'workspace-adoption' && item.status === 'open')!;
    expect(issue).toBeDefined();
    expect(issue.actions.map((action) => action.id)).toContain('keep-in-global');
    expect(issue.actions.map((action) => action.id)).not.toContain('restore-to-workspace');

    const kept = await service.resolveIssue({ issueId: issue.id, action: 'keep-in-global' });
    expect(kept.snapshot.issues.some((item) => item.id === issue.id && item.status === 'open')).toBe(false);
    const rescanned = await service.scan();
    expect(rescanned.issues.some((item) => item.kind === 'workspace-adoption' && item.status === 'open')).toBe(false);
    expect(rescanned.skills.find((item) => item.name === 'legacy-skill')?.ownerScope).toBe('global');
  });
});

describe('native workspace skill adoption', () => {
  async function seedNativeProject(
    dirName = 'project-native',
  ): Promise<{
    project: string;
    ws: string;
    skillId: string;
    home: string;
    workbuddyLink: string;
  }> {
    const project = path.join(box.root, dirName);
    const home = await writeSkill(path.join(project, '.agents', 'skills'), 'film-review', {
      files: { 'notes/keep.txt': 'project asset\n' },
    });
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'film-review')!;
    expect(added.snapshot.effective[skill.id]!['dsh']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'workbuddy',
      scopeKey: ws,
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    expect(enabled.snapshot.effective[skill.id]!['workbuddy']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'workspace',
    });
    return {
      project,
      ws,
      skillId: skill.id,
      home: await fs.realpath(home),
      workbuddyLink: path.join(project, '.workbuddy', 'skills', 'film-review'),
    };
  }

  it('moves the Home into the managed library, keeps other projections, and makes DSH toggleable', async () => {
    const { project, ws, skillId, home, workbuddyLink } = await seedNativeProject();
    const before = await fs.readFile(path.join(home, 'SKILL.md'), 'utf8');

    const converted = await box.service.convertNativeSkill({ skillId, agentId: 'dsh', scopeKey: ws });
    expect(converted.verified).toBe(true);
    expect(converted.outcome).toBe('inactive');
    expect(converted.originPath).toBe(home);
    expect(converted.undoToken).toBeTruthy();

    const managedHome = path.join(box.data, 'library', 'workspaces', ws, 'film-review');
    expect(converted.managedHomePath).toBe(await fs.realpath(managedHome));
    expect(await pathExists(path.join(project, '.agents', 'skills', 'film-review'))).toBe(false);
    expect(await pathExists(path.join(project, '.agents', 'skills'))).toBe(true);
    expect((await fs.lstat(managedHome)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(managedHome, 'SKILL.md'), 'utf8')).toBe(before);
    expect(await fs.readFile(path.join(managedHome, 'notes', 'keep.txt'), 'utf8')).toBe('project asset\n');
    expect(converted.movedProjections).toEqual([
      {
        agentId: 'workbuddy',
        agentName: 'WorkBuddy',
        path: workbuddyLink,
        displayPath: expect.stringContaining('.workbuddy'),
      },
    ]);

    // WorkBuddy link now points at the managed Home and stays verified.
    expect((await fs.lstat(workbuddyLink)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(workbuddyLink)).toBe(await fs.realpath(managedHome));
    const snapshot = converted.snapshot;
    const skill = snapshot.skills.find((item) => item.id === skillId)!;
    expect(skill.ownerScope).toBe(ws);
    expect(skill.managedHome).toBe(true);
    expect(skill.homePath).toBe(await fs.realpath(managedHome));
    expect(snapshot.skills.filter((item) => item.name === 'film-review')).toHaveLength(1);
    expect(snapshot.effective[skillId]!['dsh']![ws]).toMatchObject({ visible: false, status: 'not-visible' });
    expect(snapshot.effective[skillId]!['workbuddy']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'workspace',
    });
    expect(snapshot.activations.find((item) => item.agentId === 'workbuddy')).toMatchObject({ status: 'active' });

    // DSH can now be enabled through its normal materialize root and disabled again.
    const enabled = await box.service.setActivation({ skillId, agentId: 'dsh', scopeKey: ws, enabled: true });
    expect(enabled.verified).toBe(true);
    const dshLink = path.join(project, '.dsh', 'skills', 'film-review');
    expect((await fs.lstat(dshLink)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(dshLink)).toBe(await fs.realpath(managedHome));
    expect(enabled.snapshot.effective[skillId]!['dsh']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'workspace',
    });
    const disabled = await box.service.setActivation({ skillId, agentId: 'dsh', scopeKey: ws, enabled: false });
    expect(disabled.verified).toBe(true);
    expect(await pathExists(dshLink)).toBe(false);
    expect(disabled.snapshot.effective[skillId]!['dsh']![ws]).toMatchObject({
      visible: false,
      status: 'not-visible',
    });

    // Rescans and restarts keep the managed Home and the same skill id.
    const rescanned = await box.service.scan();
    expect(rescanned.skills.find((item) => item.id === skillId)).toMatchObject({
      managedHome: true,
      ownerScope: ws,
    });
    const restarted = new SkillshelfService({ homeDir: box.home, dataDir: box.data });
    const restartedSnapshot = await restarted.init();
    expect(restartedSnapshot.skills.find((item) => item.id === skillId)).toMatchObject({
      managedHome: true,
      homePath: await fs.realpath(managedHome),
    });
  });

  it('undoes an adoption by moving the Home and projections back', async () => {
    const { ws, skillId, home, workbuddyLink } = await seedNativeProject();
    const converted = await box.service.convertNativeSkill({ skillId, agentId: 'dsh', scopeKey: ws });
    const managedHome = path.join(box.data, 'library', 'workspaces', ws, 'film-review');
    expect(await pathExists(managedHome)).toBe(true);

    const undone = await box.service.undo({ undoToken: converted.undoToken! });
    expect(undone.verified).toBe(true);
    expect(undone.outcome).toBe('active');
    expect(undone.message).toContain('已撤销');

    expect(await pathExists(managedHome)).toBe(false);
    expect((await fs.lstat(home)).isDirectory()).toBe(true);
    expect((await fs.lstat(home)).isSymbolicLink()).toBe(false);
    expect(await pathExists(path.join(home, 'notes', 'keep.txt'))).toBe(true);
    expect(await fs.realpath(workbuddyLink)).toBe(home);
    const skill = undone.snapshot.skills.find((item) => item.id === skillId)!;
    expect(skill.managedHome).toBeUndefined();
    expect(skill.homePath).toBe(home);
    expect(undone.snapshot.effective[skillId]!['dsh']![ws]).toMatchObject({ visible: true, via: 'native' });
    expect(undone.snapshot.effective[skillId]!['workbuddy']![ws]).toMatchObject({
      visible: true,
      via: 'workspace',
    });
    expect(undone.snapshot.activations).toHaveLength(1);
    // The same token cannot be replayed.
    await expect(box.service.undo({ undoToken: converted.undoToken! })).rejects.toMatchObject({ code: 'UNDO_EXPIRED' });

    // A fresh native adoption still works after the undo.
    const again = await box.service.convertNativeSkill({ skillId, agentId: 'dsh', scopeKey: ws });
    expect(again.verified).toBe(true);
    expect(await pathExists(managedHome)).toBe(true);
  });

  it('leaves the original directory and links untouched when the managed target is occupied', async () => {
    const { ws, skillId, home, workbuddyLink } = await seedNativeProject();
    const occupied = path.join(box.data, 'library', 'workspaces', ws, 'film-review');
    await writeSkill(path.dirname(occupied), 'film-review', { description: 'A stray managed directory.' });

    await expect(
      box.service.convertNativeSkill({ skillId, agentId: 'dsh', scopeKey: ws }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    expect((await fs.lstat(home)).isDirectory()).toBe(true);
    expect((await fs.lstat(home)).isSymbolicLink()).toBe(false);
    expect(await fs.realpath(workbuddyLink)).toBe(home);
    expect(await fs.realpath(path.join(box.data, 'library', 'workspaces', ws, 'film-review'))).toBe(
      await fs.realpath(occupied),
    );
    const rescanned = await box.service.scan();
    expect(rescanned.effective[skillId]!['dsh']![ws]).toMatchObject({ visible: true, via: 'native' });
    expect(rescanned.skills.find((item) => item.id === skillId)?.managedHome).toBeUndefined();
  });

  it('only adopts workspace skills that are natively visible to the chosen Agent', async () => {
    const { ws, skillId, home } = await seedNativeProject();
    await expect(
      box.service.convertNativeSkill({ skillId, agentId: 'claude-code', scopeKey: ws }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await fs.lstat(home)).isSymbolicLink()).toBe(false);

    // A global-shelf skill is refused even when an Agent reads its directory directly.
    const globalSkill = await writeSkill(box.skillsDir, 'global-native');
    const scanned = await box.service.scan();
    const globalView = scanned.skills.find((item) => item.name === 'global-native')!;
    await expect(
      box.service.convertNativeSkill({ skillId: globalView.id, agentId: 'dsh', scopeKey: 'global' }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // A second physical copy is not the primary Home, so the legacy native conversion refuses it.
    const project = path.join(box.root, 'project-native-copy');
    await writeSkill(path.join(project, '.agents', 'skills'), 'acestep');
    const claudeCopy = await writeSkill(path.join(project, '.claude', 'skills'), 'acestep');
    const added = await box.service.addWorkspace({ path: project });
    const copySkill = added.snapshot.skills.find((item) => item.name === 'acestep')!;
    expect(added.snapshot.effective[copySkill.id]!['claude-code']![added.workspaceId]).toMatchObject({
      via: 'native',
    });
    await expect(
      box.service.convertNativeSkill({
        skillId: copySkill.id,
        agentId: 'claude-code',
        scopeKey: added.workspaceId,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await fs.lstat(claudeCopy)).isSymbolicLink()).toBe(false);
    expect(await pathExists(globalSkill)).toBe(true);
  });

  it('moves a managed workspace skill into the recycle bin when removed and keeps its files when only the workspace is removed', async () => {
    const first = await seedNativeProject();
    const converted = await box.service.convertNativeSkill({
      skillId: first.skillId,
      agentId: 'dsh',
      scopeKey: first.ws,
    });
    const managedHome = converted.managedHomePath;
    expect(await pathExists(managedHome)).toBe(true);

    const removedSkill = await box.service.removeSkills({ skillIds: [first.skillId] });
    expect(removedSkill.results[0]).toMatchObject({ outcome: 'ok' });
    expect(removedSkill.results[0]?.trashId).toBeTruthy();
    expect(await pathExists(managedHome)).toBe(false);
    const trashEntry = removedSkill.snapshot.trash.find((entry) => entry.id === removedSkill.results[0]?.trashId)!;
    expect(trashEntry.originalHomePath).toBe(managedHome);
    expect(await pathExists(path.join(trashEntry.trashPath, 'SKILL.md'))).toBe(true);
    expect(removedSkill.snapshot.skills.some((item) => item.id === first.skillId)).toBe(false);
    expect(await pathExists(first.workbuddyLink)).toBe(false);
    const rescanned = await box.service.scan();
    expect(rescanned.skills.some((item) => item.id === first.skillId)).toBe(false);

    const second = await seedNativeProject('project-native-removed');
    const convertedSecond = await box.service.convertNativeSkill({
      skillId: second.skillId,
      agentId: 'dsh',
      scopeKey: second.ws,
    });
    const workspaceRemoved = await box.service.removeWorkspace({ workspaceId: second.ws });
    expect(await pathExists(convertedSecond.managedHomePath)).toBe(true);
    expect(await pathExists(path.join(second.project, '.agents', 'skills', 'film-review'))).toBe(false);
    expect(await pathExists(second.workbuddyLink)).toBe(false);
    expect(workspaceRemoved.snapshot.skills.some((item) => item.id === second.skillId)).toBe(false);
  });
});
