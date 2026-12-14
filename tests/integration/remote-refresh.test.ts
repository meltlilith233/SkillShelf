import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Snapshot } from '../../src/shared/contracts';
import {
  createSandbox,
  ensureDir,
  GitFixture,
  pathExists,
  writeSkill,
  type Sandbox,
} from '../helpers/fixtures';

let box: Sandbox;
let repo: GitFixture;
const SOURCE_REFERENCE = 'demo/skills';

beforeEach(async () => {
  box = await createSandbox();
  await Promise.all(['.claude', '.codex', '.dsh'].map((dir) => ensureDir(path.join(box.home, dir))));
  repo = await GitFixture.create(path.join(box.root, 'remote-origin'));
  await repo.skill('skills', 'alpha', {
    name: 'alpha-skill',
    description: 'Alpha test skill.',
    files: { 'notes.md': 'alpha notes\n', 'references/tips.md': 'tips v1\n' },
  });
  await repo.skill('skills', 'beta', {
    name: 'beta-skill',
    description: 'Beta test skill.',
    files: { 'notes.md': 'beta notes\n' },
  });
  await repo.write('README.md', '# Demo skills\n');
  await repo.commit('initial fixture');
  box.remoteMap[SOURCE_REFERENCE] = repo.dir;
  await box.service.scan();
});

afterEach(async () => {
  await box?.cleanup();
});

async function installAlpha(extra: { enableClaude?: boolean } = {}) {
  const preview = await box.service.previewSource({ reference: SOURCE_REFERENCE });
  const installed = await box.service.installSource({
    reference: SOURCE_REFERENCE,
    selectedNames: ['alpha-skill'],
    commit: preview.commit,
  });
  const sourceId = installed.sourceId;
  const skill = installed.snapshot.skills.find((item) => item.name === 'alpha-skill')!;
  if (extra.enableClaude) {
    const activation = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(activation.verified).toBe(true);
  }
  return { preview, installed, sourceId, skill };
}

function openIssue(snapshot: Snapshot, skillId: string, kind?: string) {
  return snapshot.inbox.issues.find(
    (issue) => issue.status === 'open' && issue.skillId === skillId && (!kind || issue.kind === kind),
  );
}

describe('remote preview and installation', () => {
  it('previews a multi-skill repository, installs only selected skills, and records the source', async () => {
    const preview = await box.service.previewSource({ reference: SOURCE_REFERENCE });
    expect(preview.repositoryLabel).toBe('demo/skills');
    expect(preview.resolvedRef).toBe('main');
    expect(preview.subPath).toBeNull();
    expect(preview.candidates.map((candidate) => candidate.name).sort()).toEqual(['alpha-skill', 'beta-skill']);
    const alpha = preview.candidates.find((candidate) => candidate.name === 'alpha-skill')!;
    expect(alpha.pathInSource).toBe('skills/alpha');
    expect(alpha.installable).toBe(true);
    expect(preview.existingSourceId).toBeUndefined();

    const installed = await box.service.installSource({
      reference: SOURCE_REFERENCE,
      selectedNames: ['beta-skill'],
      commit: preview.commit,
    });
    expect(installed.installedNames).toEqual(['beta-skill']);
    expect(installed.snapshot.skills.map((skill) => skill.name)).toEqual(['beta-skill']);
    const beta = installed.snapshot.skills[0]!;
    expect(beta.origin).toBe('remote');
    expect(beta.remote).toMatchObject({
      label: 'demo/skills',
      refLabel: 'main',
      commit: preview.commit,
      commitShort: preview.commit.slice(0, 7),
    });
    expect(beta.homePath.startsWith(box.data)).toBe(true);
    expect(await fs.readFile(path.join(beta.homePath, 'SKILL.md'), 'utf8')).toContain('name: beta-skill');
    expect(await fs.readFile(path.join(beta.homePath, 'notes.md'), 'utf8')).toBe('beta notes\n');
    expect(await pathExists(path.join(beta.homePath, 'README.md'))).toBe(false);
    const source = installed.snapshot.sources[0]!;
    expect(source.id).toBe(installed.sourceId);
    expect(source.installedSkillNames).toEqual(['beta-skill']);
    expect(source.lastCommit).toBe(preview.commit);
    expect(source.uninstalledUpstreamCount).toBe(1);
    expect(installed.snapshot.inbox.issues).toHaveLength(0);
  });

  it('supports tree URLs and explicit subpaths, including a root-level skill repository', async () => {
    const treePreview = await box.service.previewSource({
      reference: `https://github.com/demo/skills/tree/main/skills/alpha`,
    });
    expect(treePreview.subPath).toBe('skills/alpha');
    expect(treePreview.resolvedRef).toBe('main');
    expect(treePreview.candidates).toHaveLength(1);
    expect(treePreview.candidates[0]).toMatchObject({ name: 'alpha-skill', pathInSource: 'skills/alpha' });

    const rootRepo = await GitFixture.create(path.join(box.root, 'root-skill-origin'));
    await rootRepo.write(
      'SKILL.md',
      '---\nname: root-skill\ndescription: A repository that is itself one skill.\n---\n\n# Root\n',
    );
    await rootRepo.write('references/guide.md', 'root guide\n');
    await rootRepo.write('README.md', 'root readme\n');
    await rootRepo.commit('root skill');
    box.remoteMap['demo/root-skill'] = rootRepo.dir;
    const rootPreview = await box.service.previewSource({ reference: 'demo/root-skill' });
    expect(rootPreview.candidates).toHaveLength(1);
    expect(rootPreview.candidates[0]).toMatchObject({
      name: 'root-skill',
      pathInSource: '.',
      skillFile: 'SKILL.md',
    });
    const installed = await box.service.installSource({
      reference: 'demo/root-skill',
      selectedNames: ['root-skill'],
      commit: rootPreview.commit,
    });
    const rootSkill = installed.snapshot.skills.find((skill) => skill.name === 'root-skill')!;
    expect(await pathExists(path.join(rootSkill.homePath, 'README.md'))).toBe(true);
    expect(await pathExists(path.join(rootSkill.homePath, 'references', 'guide.md'))).toBe(true);
  });

  it('rejects selecting a skill that conflicts with a local skill name', async () => {
    await writeSkill(box.skillsDir, 'alpha', { name: 'alpha-skill', description: 'Local alpha.' });
    await box.service.scan();
    const preview = await box.service.previewSource({ reference: SOURCE_REFERENCE });
    const alpha = preview.candidates.find((candidate) => candidate.name === 'alpha-skill')!;
    expect(alpha.installable).toBe(false);
    expect(alpha.reason).toContain('本地');
    await expect(
      box.service.installSource({ reference: SOURCE_REFERENCE, selectedNames: ['alpha-skill'], commit: preview.commit }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('does not automatically install a newly added upstream skill, but allows installing it later', async () => {
    const { sourceId, installed } = await installAlpha();
    const gamma = await repo.skill('skills', 'gamma', {
      name: 'gamma-skill',
      description: 'New upstream skill.',
    });
    void gamma;
    await repo.commit('add gamma');
    const refreshed = await box.service.refreshSource(sourceId, 'manual');
    const receipt = refreshed.receipts[0]!;
    expect(receipt.changes.some((change) => change.kind === 'new-upstream')).toBe(true);
    expect(receipt.title).toContain('新增');
    expect(refreshed.snapshot.skills.map((skill) => skill.name)).toEqual(['alpha-skill']);
    expect(refreshed.snapshot.sources[0]!.uninstalledUpstreamCount).toBe(2);
    expect(refreshed.snapshot.inbox.issues).toHaveLength(0);
    expect(refreshed.snapshot.skills.some((skill) => skill.name === 'gamma-skill')).toBe(false);

    const preview = await box.service.previewSource({ reference: SOURCE_REFERENCE });
    expect(preview.existingSourceId).toBe(sourceId);
    expect(preview.candidates.find((candidate) => candidate.name === 'alpha-skill')?.alreadyInstalled).toBe(true);
    const gammaPreview = preview.candidates.find((candidate) => candidate.name === 'gamma-skill')!;
    expect(gammaPreview.alreadyInstalled).toBe(false);
    expect(gammaPreview.installable).toBe(true);
    const additional = await box.service.installSource({
      reference: SOURCE_REFERENCE,
      selectedNames: ['gamma-skill'],
      commit: preview.commit,
    });
    expect(additional.sourceId).toBe(sourceId);
    expect(additional.installedNames).toEqual(['gamma-skill']);
    expect(additional.snapshot.skills.map((skill) => skill.name).sort()).toEqual(['alpha-skill', 'gamma-skill']);
    expect(additional.snapshot.sources).toHaveLength(1);
    expect(additional.snapshot.sources[0]!.uninstalledUpstreamCount).toBe(1);
    expect(installed.snapshot.skills).toHaveLength(1);
  });
});

describe('clean refresh, drift protection and conflict resolution', () => {
  it('updates the Home in place, leaves active links intact, and records clean receipts', async () => {
    const { sourceId, skill } = await installAlpha({ enableClaude: true });
    const target = path.join(box.home, '.claude', 'skills', 'alpha-skill');
    const linkBefore = await fs.realpath(target);

    const clean = await box.service.refreshSource(sourceId, 'manual');
    expect(clean.receipts[0]).toMatchObject({ outcome: 'up-to-date', title: '检查完成，无变更' });
    expect(clean.snapshot.inbox.issues.filter((issue) => issue.status === 'open')).toHaveLength(0);
    expect(clean.snapshot.inbox.receipts).toHaveLength(1);
    expect(clean.snapshot.inbox.receipts[0]!.summary).toContain('demo/skills');

    await repo.write('skills/alpha/SKILL.md', (await fs.readFile(path.join(repo.dir, 'skills/alpha/SKILL.md'), 'utf8')).replace('Fixture body', 'Updated body'));
    await repo.write('skills/alpha/references/tips.md', 'tips v2\n');
    await repo.write('skills/alpha/new-file.txt', 'brand new\n');
    const newCommit = await repo.commit('update alpha');
    const refreshed = await box.service.refreshSource(sourceId, 'manual');
    const receipt = refreshed.receipts[0]!;
    expect(receipt.outcome).toBe('updated');
    expect(receipt.title).toBe('1 个技能已更新');
    expect(receipt.changes[0]).toMatchObject({ kind: 'updated', skillName: 'alpha-skill' });
    const updated = refreshed.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(updated.status).toBe('ready');
    expect(updated.remote?.commit).toBe(newCommit);
    expect(await fs.readFile(path.join(updated.homePath, 'references/tips.md'), 'utf8')).toBe('tips v2\n');
    expect(await fs.readFile(path.join(updated.homePath, 'new-file.txt'), 'utf8')).toBe('brand new\n');
    expect(await fs.realpath(target)).toBe(linkBefore);
    expect(await fs.realpath(updated.homePath)).toBe(linkBefore);
    expect(refreshed.snapshot.effective[skill.id]!['claude-code']!.global).toMatchObject({
      visible: true,
      status: 'available',
    });
    expect(refreshed.snapshot.inbox.issues.filter((issue) => issue.status === 'open')).toHaveLength(0);
    expect(refreshed.snapshot.sources[0]!.lastCommit).toBe(newCommit);
  });

  it('protects local edits during refresh and lets the user keep them', async () => {
    const { sourceId, skill } = await installAlpha();
    await fs.writeFile(path.join(skill.homePath, 'notes.md'), 'my local notes\n', 'utf8');
    const scan = await box.service.scan();
    expect(scan.skills.find((item) => item.id === skill.id)?.status).toBe('drifted');
    const driftIssue = openIssue(scan, skill.id, 'drift')!;
    expect(driftIssue.actions.map((action) => action.id)).toEqual(['keep-local', 'adopt-upstream']);

    const refreshed = await box.service.refreshSource(sourceId, 'manual');
    expect(refreshed.receipts[0]!.outcome).toBe('attention');
    expect(refreshed.receipts[0]!.title).toBe('本地改动已保护');
    expect(refreshed.receipts[0]!.changes[0]!.kind).toBe('kept');
    expect(await fs.readFile(path.join(skill.homePath, 'notes.md'), 'utf8')).toBe('my local notes\n');
    expect(openIssue(refreshed.snapshot, skill.id, 'drift')).toBeDefined();

    const kept = await box.service.resolveIssue({ issueId: driftIssue.id, action: 'keep-local' });
    const keptSkill = kept.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(keptSkill.status).toBe('local-retained');
    expect(keptSkill.statusDetail).toContain('自动更新已暂停');
    expect(kept.snapshot.inbox.issues.some((issue) => issue.skillId === skill.id && issue.status === 'open')).toBe(false);
    expect(await fs.readFile(path.join(skill.homePath, 'notes.md'), 'utf8')).toBe('my local notes\n');

    // A future upstream change is skipped while local content is retained.
    await repo.write('skills/alpha/notes.md', 'upstream new notes\n');
    await repo.commit('upstream notes change');
    const skipped = await box.service.refreshSource(sourceId, 'manual');
    expect(skipped.receipts[0]!.changes.some((change) => change.kind === 'skipped')).toBe(true);
    expect(await fs.readFile(path.join(skill.homePath, 'notes.md'), 'utf8')).toBe('my local notes\n');
    expect(skipped.snapshot.skills.find((item) => item.id === skill.id)?.status).toBe('local-retained');
    expect(skipped.snapshot.inbox.issues.some((issue) => issue.skillId === skill.id && issue.status === 'open')).toBe(false);
  });

  it('flags a conflict when upstream and local both changed, then adopts upstream after explicit resolution', async () => {
    const { sourceId, skill } = await installAlpha({ enableClaude: true });
    await fs.writeFile(path.join(skill.homePath, 'notes.md'), 'local competing edit\n', 'utf8');
    await repo.write('skills/alpha/notes.md', 'upstream competing edit\n');
    await repo.write('skills/alpha/references/tips.md', 'tips v3\n');
    await repo.commit('upstream competing edit');
    const refreshed = await box.service.refreshSource(sourceId, 'manual');
    const receipt = refreshed.receipts[0]!;
    expect(receipt.outcome).toBe('attention');
    expect(receipt.changes[0]!.kind).toBe('kept');
    const skillAfter = refreshed.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(skillAfter.status).toBe('conflict');
    expect(await fs.readFile(path.join(skill.homePath, 'notes.md'), 'utf8')).toBe('local competing edit\n');
    const issue = openIssue(refreshed.snapshot, skill.id, 'conflict')!;
    expect(issue.actions.map((action) => action.id)).toEqual(['keep-local', 'adopt-upstream']);

    // Make the remote unavailable and verify "adopt upstream" still uses the cached latest commit.
    await fs.rename(repo.dir, path.join(box.root, 'origin-temporarily-away'));
    const adopted = await box.service.resolveIssue({ issueId: issue.id, action: 'adopt-upstream' });
    const finalSkill = adopted.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(finalSkill.status).toBe('ready');
    expect(await fs.readFile(path.join(skill.homePath, 'notes.md'), 'utf8')).toBe('upstream competing edit\n');
    expect(await fs.readFile(path.join(skill.homePath, 'references/tips.md'), 'utf8')).toBe('tips v3\n');
    expect(adopted.snapshot.inbox.issues.some((item) => item.id === issue.id && item.status === 'open')).toBe(false);
    expect(adopted.message).toContain('缓存');
    expect(adopted.snapshot.inbox.receipts[0]!.title).toBe('已采用上游版本');
    expect(adopted.snapshot.effective[skill.id]!['claude-code']!.global.visible).toBe(true);
  });

  it('restores the baseline from upstream when only local drift exists', async () => {
    const { skill } = await installAlpha();
    await fs.writeFile(path.join(skill.homePath, 'notes.md'), 'local-only edit\n', 'utf8');
    let snapshot = await box.service.scan();
    expect(snapshot.skills.find((item) => item.id === skill.id)?.status).toBe('drifted');
    const issue = openIssue(snapshot, skill.id, 'drift')!;
    const adopted = await box.service.resolveIssue({ issueId: issue.id, action: 'adopt-upstream' });
    snapshot = adopted.snapshot;
    expect(snapshot.skills.find((item) => item.id === skill.id)?.status).toBe('ready');
    expect(await fs.readFile(path.join(skill.homePath, 'notes.md'), 'utf8')).toBe('alpha notes\n');
    expect(snapshot.inbox.issues.some((item) => item.id === issue.id && item.status === 'open')).toBe(false);
  });
});

describe('invalid updates, removals and source failures', () => {
  it('keeps the last good version when an upstream update is invalid, then recovers on a later valid commit', async () => {
    const { sourceId, skill } = await installAlpha({ enableClaude: true });
    const originalSkill = await fs.readFile(path.join(skill.homePath, 'SKILL.md'), 'utf8');
    await repo.write('skills/alpha/SKILL.md', '---\nname: alpha-skill\n---\n\nmissing description\n');
    await repo.commit('invalid update');
    const failed = await box.service.refreshSource(sourceId, 'manual');
    expect(failed.receipts[0]!.outcome).toBe('attention');
    expect(failed.receipts[0]!.changes[0]!.kind).toBe('failed');
    const failedSkill = failed.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(failedSkill.status).toBe('update-failed');
    expect(failedSkill.statusDetail).toContain('上一版本');
    expect(await fs.readFile(path.join(skill.homePath, 'SKILL.md'), 'utf8')).toBe(originalSkill);
    expect(failed.snapshot.effective[skill.id]!['claude-code']!.global.visible).toBe(true);
    const issue = openIssue(failed.snapshot, skill.id, 'update-failed')!;
    expect(issue).toBeDefined();
    expect(issue.actions.map((action) => action.id)).toEqual(['retry-refresh']);

    await repo.write(
      'skills/alpha/SKILL.md',
      '---\nname: alpha-skill\ndescription: Fixed upstream description.\n---\n\n# Fixed\n',
    );
    await repo.commit('fix update');
    const recovered = await box.service.refreshSource(sourceId, 'manual');
    const fixed = recovered.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(fixed.status).toBe('ready');
    expect(fixed.description).toBe('Fixed upstream description.');
    expect(await fs.readFile(path.join(skill.homePath, 'SKILL.md'), 'utf8')).toContain('Fixed upstream description.');
    expect(recovered.snapshot.inbox.issues.some((item) => item.skillId === skill.id && item.status === 'open')).toBe(false);
  });

  it('retains and marks an upstream-removed skill without deleting it, and stays quiet after acknowledgement', async () => {
    const { sourceId, skill } = await installAlpha({ enableClaude: true });
    await repo.remove('skills/alpha');
    await repo.commit('remove alpha upstream');
    const refreshed = await box.service.refreshSource(sourceId, 'manual');
    expect(refreshed.receipts[0]!.changes.some((change) => change.kind === 'removed')).toBe(true);
    expect(refreshed.receipts[0]!.outcome).toBe('attention');
    const removed = refreshed.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(removed.status).toBe('upstream-removed');
    expect(await pathExists(path.join(skill.homePath, 'SKILL.md'))).toBe(true);
    expect(await pathExists(path.join(box.home, '.claude', 'skills', 'alpha-skill'))).toBe(true);
    expect(refreshed.snapshot.effective[skill.id]!['claude-code']!.global.visible).toBe(true);
    const issue = openIssue(refreshed.snapshot, skill.id, 'upstream-removed')!;
    expect(issue.severity).toBe('info');
    expect(issue.actions.map((action) => action.id)).toEqual(['acknowledge']);

    const acknowledged = await box.service.resolveIssue({ issueId: issue.id, action: 'acknowledge' });
    expect(acknowledged.snapshot.inbox.issues.some((item) => item.id === issue.id && item.status === 'open')).toBe(false);
    const rescanned = await box.service.scan();
    expect(rescanned.inbox.issues.some((item) => item.id === issue.id && item.status === 'open')).toBe(false);
    const refreshedAgain = await box.service.refreshSource(sourceId, 'manual');
    expect(refreshedAgain.snapshot.inbox.issues.some((item) => item.skillId === skill.id && item.status === 'open')).toBe(false);

    // Upstream restores the skill with new content: it syncs again and clears the marker.
    await repo.skill('skills', 'alpha', { name: 'alpha-skill', description: 'Restored alpha.' });
    await repo.commit('restore alpha');
    const restored = await box.service.refreshSource(sourceId, 'manual');
    const restoredSkill = restored.snapshot.skills.find((item) => item.id === skill.id)!;
    expect(restoredSkill.status).toBe('ready');
    expect(restoredSkill.description).toBe('Restored alpha.');
  });

  it('records source fetch failures without harming existing inventory or activations, and retries', async () => {
    const { sourceId, skill } = await installAlpha({ enableClaude: true });
    const originalHome = await fs.readFile(path.join(skill.homePath, 'SKILL.md'), 'utf8');
    const originAway = path.join(box.root, 'origin-temporarily-away-failure');
    await fs.rename(repo.dir, originAway);
    const failed = await box.service.refreshSource(sourceId, 'manual');
    expect(failed.receipts[0]).toMatchObject({ outcome: 'failed', title: '无法检查来源' });
    const failedSource = failed.snapshot.sources[0]!;
    expect(failedSource.lastStatus).toBe('failed');
    expect(failedSource.lastError).toBeTruthy();
    expect(failed.snapshot.skills.map((item) => item.name)).toEqual(['alpha-skill']);
    expect(await fs.readFile(path.join(skill.homePath, 'SKILL.md'), 'utf8')).toBe(originalHome);
    expect(failed.snapshot.effective[skill.id]!['claude-code']!.global.visible).toBe(true);
    const issue = failed.snapshot.inbox.issues.find(
      (item) => item.status === 'open' && item.kind === 'source-failed' && item.sourceId === sourceId,
    )!;
    expect(issue.actions.map((action) => action.id)).toEqual(['retry-refresh', 'acknowledge']);

    await fs.rename(originAway, repo.dir);
    const retried = await box.service.resolveIssue({ issueId: issue.id, action: 'retry-refresh' });
    expect(retried.snapshot.sources[0]!.lastStatus).not.toBe('failed');
    expect(retried.snapshot.inbox.issues.some((item) => item.id === issue.id && item.status === 'open')).toBe(false);
    expect(retried.snapshot.skills.find((item) => item.id === skill.id)?.status).toBe('ready');
  });

  it('removes a source only with explicit confirmation when local changes exist, cleaning homes and links', async () => {
    const { sourceId, skill } = await installAlpha({ enableClaude: true });
    await fs.writeFile(path.join(skill.homePath, 'notes.md'), 'local change\n', 'utf8');
    await box.service.scan();
    const target = path.join(box.home, '.claude', 'skills', 'alpha-skill');
    await expect(box.service.removeSource({ sourceId })).rejects.toMatchObject({ code: 'LOCAL_CHANGES_PRESENT' });
    expect(await pathExists(skill.homePath)).toBe(true);
    expect(await pathExists(target)).toBe(true);

    const removed = await box.service.removeSource({ sourceId, force: true });
    expect(removed.snapshot.sources).toHaveLength(0);
    expect(removed.snapshot.skills).toHaveLength(0);
    expect(removed.snapshot.activations).toHaveLength(0);
    expect(await pathExists(skill.homePath)).toBe(false);
    expect(await pathExists(target)).toBe(false);
    expect(removed.snapshot.inbox.issues.some((item) => item.status === 'open' && item.skillId === skill.id)).toBe(false);
  });
});
