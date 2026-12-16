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

  it('refuses activation outside its owning workspace', async () => {
    const project = path.join(box.root, 'project-scope');
    const projectSkill = await writeSkill(path.join(project, '.claude', 'skills'), 'scoped-skill');
    const otherProject = path.join(box.root, 'project-other');
    await ensureDir(otherProject);
    const added = await box.service.addWorkspace({ path: project });
    const other = await box.service.addWorkspace({ path: otherProject });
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
    expect(batch.results[0]?.message).toContain('所属工作区');
    expect(await pathExists(projectSkill)).toBe(true);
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

  it('treats an Agent-owned same-name project copy as a usable agent copy', async () => {
    const project = path.join(box.root, 'project-agent-copy');
    const sharedCopy = await writeSkill(path.join(project, '.agents', 'skills'), 'acestep', {
      description: 'Shared copy.',
    });
    const claudeCopy = await writeSkill(path.join(project, '.claude', 'skills'), 'acestep', {
      description: 'Claude copy.',
    });
    const claudeCopyReal = await fs.realpath(claudeCopy);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'acestep')!;
    expect(skill.ownerScope).toBe(ws);
    expect(skill.homePath).toBe(await fs.realpath(sharedCopy));
    expect(skill.duplicates.map((item) => item.path)).toContain(claudeCopyReal);

    expect(added.snapshot.effective[skill.id]!['dsh']![ws]).toMatchObject({
      visible: true,
      status: 'available',
      via: 'native',
    });
    const claudeCell = added.snapshot.effective[skill.id]!['claude-code']![ws]!;
    expect(claudeCell).toMatchObject({ visible: true, status: 'available', via: 'agent-copy' });
    expect(claudeCell.winner?.path).toBe(claudeCopyReal);
    expect(claudeCell.shadowedBy).toBeUndefined();
    expect(claudeCell.note).toContain('Claude Code 直接读取项目里的同名技能 acestep');
    expect(claudeCell.note).toContain('SkillShelf 里的 acestep');
    expect(added.snapshot.effective[skill.id]!['codex']![ws]).toMatchObject({
      visible: false,
      status: 'not-visible',
    });

    // Batch activation skips the Agent-owned copy instead of creating a record or an issue.
    const batch = await box.service.setBatchActivation({
      skillIds: [skill.id],
      agentIds: ['claude-code'],
      scopeKey: ws,
      enabled: true,
    });
    expect(batch.results[0]).toMatchObject({ outcome: 'skipped' });
    expect(batch.results[0]?.message).toContain('项目目录里已有同名技能');
    expect(batch.snapshot.activations.filter((item) => item.skillId === skill.id)).toHaveLength(0);
    expect(
      batch.snapshot.issues.some((item) => item.kind === 'activation-blocked' && item.skillId === skill.id),
    ).toBe(false);

    // Direct activation refuses without writing a record or an issue, leaving both copies untouched.
    const direct = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: ws,
      enabled: true,
    });
    expect(direct.outcome).toBe('blocked');
    expect(direct.verified).toBe(false);
    expect(direct.message).toContain('无需启用');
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

  it('hides a removed workspace skill without deleting the project directory and keeps it hidden', async () => {
    await writeSkill(box.skillsDir, 'global-kept');
    const project = path.join(box.root, 'project-hide');
    const projectSkill = await writeSkill(path.join(project, '.claude', 'skills'), 'hidden-skill');
    const added = await box.service.addWorkspace({ path: project });
    const skill = added.snapshot.skills.find((item) => item.name === 'hidden-skill')!;
    const removed = await box.service.removeSkills({ skillIds: [skill.id] });
    expect(removed.results[0]).toMatchObject({ outcome: 'ok' });
    expect(removed.results[0]?.preservedPath).toBeTruthy();
    expect(removed.snapshot.skills.some((item) => item.name === 'hidden-skill')).toBe(false);
    expect(removed.snapshot.skills.some((item) => item.name === 'global-kept' && item.ownerScope === 'global')).toBe(
      true,
    );
    expect(await pathExists(projectSkill)).toBe(true);
    const rescanned = await box.service.scan();
    expect(rescanned.skills.some((item) => item.name === 'hidden-skill')).toBe(false);
  });

  it('borrows a global-shelf skill into a workspace and cleans only the project link on removal', async () => {
    await writeSkill(box.skillsDir, 'borrowed-skill');
    const project = path.join(box.root, 'project-borrow');
    await ensureDir(project);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const skill = added.snapshot.skills.find((item) => item.name === 'borrowed-skill')!;
    expect(skill.ownerScope).toBe('global');

    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'codex',
      scopeKey: ws,
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const link = path.join(project, '.codex', 'skills', 'borrowed-skill');
    expect(await fs.realpath(link)).toBe(await fs.realpath(path.join(box.skillsDir, 'borrowed-skill')));
    expect(enabled.snapshot.skills.find((item) => item.id === skill.id)?.ownerScope).toBe('global');

    const removed = await box.service.removeWorkspace({ workspaceId: ws });
    expect(await pathExists(link)).toBe(false);
    expect(removed.snapshot.skills.some((item) => item.id === skill.id && item.ownerScope === 'global')).toBe(true);
    expect(await pathExists(path.join(box.skillsDir, 'borrowed-skill', 'SKILL.md'))).toBe(true);
  });
  it('does not treat a global-adopted skill borrowed into a workspace as a legacy workspace adoption', async () => {
    await writeSkill(path.join(box.home, '.claude', 'skills'), 'global-adopted');
    const first = await box.service.scan();
    const skill = first.skills.find((item) => item.name === 'global-adopted')!;
    expect(skill.ownerScope).toBe('global');
    expect(skill.homePath.startsWith(box.data)).toBe(true);
    await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: false,
    });
    const project = path.join(box.root, 'project-borrow-adopted');
    await ensureDir(project);
    const added = await box.service.addWorkspace({ path: project });
    const ws = added.workspaceId;
    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: ws,
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    const rescanned = await box.service.scan();
    const after = rescanned.skills.find((item) => item.id === skill.id)!;
    expect(after.ownerScope).toBe('global');
    expect(after.homePath).toBe(skill.homePath);
    expect(await fs.realpath(path.join(project, '.claude', 'skills', 'global-adopted'))).toBe(skill.homePath);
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
