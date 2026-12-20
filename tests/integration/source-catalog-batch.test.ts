import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
const REF = 'demo/catalog';

beforeEach(async () => {
  box = await createSandbox();
  await Promise.all(['.claude', '.codex', '.dsh'].map((dir) => ensureDir(path.join(box.home, dir))));
  repo = await GitFixture.create(path.join(box.root, 'catalog-origin'));
  await repo.skill('skills/engineering', 'alpha', { description: 'Alpha skill.' });
  await repo.skill('skills/engineering', 'beta', { description: 'Beta skill.' });
  await repo.skill('skills/design', 'gamma', { description: 'Gamma skill.' });
  await repo.commit('initial catalog');
  box.remoteMap[REF] = repo.dir;
  await box.service.scan();
});

afterEach(async () => {
  await box?.cleanup();
});

describe('complete source repository and readable naming', () => {
  it('keeps the whole repository, uses readable names, and allows adding skills later', async () => {
    const preview = await box.service.previewSource({ reference: `${REF}` });
    expect(preview.candidates.map((candidate) => candidate.name).sort()).toEqual(['alpha', 'beta', 'gamma']);

    // Zero-skill source addition is allowed and exposes the whole catalog.
    const added = await box.service.installSource({
      reference: REF,
      selectedNames: [],
      commit: preview.commit,
    });
    expect(added.installedNames).toEqual([]);
    expect(added.snapshot.skills).toHaveLength(0);
    const source = added.snapshot.sources[0]!;
    expect(
      source.skills
        .map((skill) => [skill.name, skill.pathInSource, skill.state])
        .sort((a, b) => a[0]!.localeCompare(b[0]!)),
    ).toEqual([
      ['alpha', 'skills/engineering/alpha', 'available'],
      ['beta', 'skills/engineering/beta', 'available'],
      ['gamma', 'skills/design/gamma', 'available'],
    ]);
    // Mirror directory uses a readable slug instead of a hash.
    expect(await pathExists(path.join(box.data, 'cache', 'repos', 'demo--catalog', 'HEAD'))).toBe(true);

    // Add one skill later from the cached snapshot.
    const first = await box.service.installSourceSkills({ sourceId: source.id, selectedNames: ['alpha'] });
    expect(first.installedNames).toEqual(['alpha']);
    const alpha = first.snapshot.skills.find((skill) => skill.name === 'alpha')!;
    expect(alpha.homePath).toBe(path.join(box.data, 'library', 'demo--catalog', 'alpha'));
    expect(alpha.remote?.pathInSource).toBe('skills/engineering/alpha');
    expect(await fs.readFile(path.join(alpha.homePath, 'SKILL.md'), 'utf8')).toContain('Alpha skill.');

    // Adding a second skill uses its own readable sibling directory; repeat is idempotent.
    const second = await box.service.installSourceSkills({ sourceId: source.id, selectedNames: ['gamma'] });
    expect(second.installedNames).toEqual(['gamma']);
    expect(second.snapshot.skills.find((skill) => skill.name === 'gamma')?.homePath).toBe(
      path.join(box.data, 'library', 'demo--catalog', 'gamma'),
    );
    const states = second.snapshot.sources[0]!.skills
      .map((skill) => [skill.name, skill.state])
      .sort((a, b) => a[0]!.localeCompare(b[0]!));
    expect(states).toEqual([
      ['alpha', 'installed'],
      ['beta', 'available'],
      ['gamma', 'installed'],
    ]);
    const repeat = await box.service.installSourceSkills({ sourceId: source.id, selectedNames: ['alpha'] });
    expect(repeat.installedNames).toEqual([]);
    expect(repeat.snapshot.skills).toHaveLength(2);
  });

  it('merges a second add of the same repository instead of creating a duplicate source', async () => {
    const preview = await box.service.previewSource({ reference: REF });
    const first = await box.service.installSource({ reference: REF, selectedNames: ['alpha'], commit: preview.commit });
    const mergedPreview = await box.service.previewSource({ reference: 'https://github.com/demo/catalog/tree/main/skills/design' });
    expect(mergedPreview.existingSourceId).toBe(first.sourceId);
    // Even with a tree subpath, the preview lists the whole repository.
    expect(mergedPreview.candidates.map((candidate) => candidate.name).sort()).toEqual(['alpha', 'beta', 'gamma']);
    const second = await box.service.installSource({
      reference: REF,
      selectedNames: ['beta'],
      commit: preview.commit,
    });
    expect(second.sourceId).toBe(first.sourceId);
    expect(second.snapshot.sources).toHaveLength(1);
    expect(second.snapshot.skills.map((skill) => skill.name).sort()).toEqual(['alpha', 'beta']);
    expect(second.snapshot.sources[0]!.installedSkillNames.sort()).toEqual(['alpha', 'beta']);
    expect(second.snapshot.sources[0]!.subPath).toBeNull();
  });
});

describe('batch activation and removal', () => {
  it('enables several skills for several agents, reports each item, and disables them again', async () => {
    const preview = await box.service.previewSource({ reference: REF });
    const installed = await box.service.installSource({
      reference: REF,
      selectedNames: ['alpha', 'beta', 'gamma'],
      commit: preview.commit,
    });
    const ids = installed.snapshot.skills.map((skill) => skill.id);
    const enabled = await box.service.setBatchActivation({
      skillIds: ids.slice(0, 2),
      agentIds: ['claude-code', 'codex'],
      scopeKey: 'global',
      enabled: true,
    });
    expect(enabled.summary).toEqual({ ok: 4, skipped: 0, failed: 0 });
    expect(enabled.results.every((item) => item.verified)).toBe(true);
    expect(enabled.snapshot.activations).toHaveLength(4);
    expect(await fs.realpath(path.join(box.home, '.claude', 'skills', 'alpha'))).toContain(
      path.join('library', 'demo--catalog', 'alpha'),
    );

    const partial = await box.service.setBatchActivation({
      skillIds: ids,
      agentIds: ['claude-code'],
      scopeKey: 'global',
      enabled: true,
    });
    expect(partial.summary).toEqual({ ok: 1, skipped: 2, failed: 0 });

    const disabled = await box.service.setBatchActivation({
      skillIds: ids,
      agentIds: ['claude-code', 'codex'],
      scopeKey: 'global',
      enabled: false,
    });
    // Gamma had one claude-code relation from the partial batch; the others had two each.
    expect(disabled.summary).toEqual({ ok: 5, skipped: 1, failed: 0 });
    expect(disabled.snapshot.activations).toHaveLength(0);
    expect(await pathExists(path.join(box.home, '.claude', 'skills', 'alpha'))).toBe(false);
  });

  it('removes managed copies in batch, protects local changes, and moves local skills into the recycle bin', async () => {
    const preview = await box.service.previewSource({ reference: REF });
    const installed = await box.service.installSource({
      reference: REF,
      selectedNames: ['alpha', 'beta', 'gamma'],
      commit: preview.commit,
    });
    const alpha = installed.snapshot.skills.find((skill) => skill.name === 'alpha')!;
    const beta = installed.snapshot.skills.find((skill) => skill.name === 'beta')!;
    const gamma = installed.snapshot.skills.find((skill) => skill.name === 'gamma')!;

    // Enable gamma, then make a local edit in alpha and scan so its drift is known.
    await box.service.setActivation({ skillId: gamma.id, agentId: 'claude-code', scopeKey: 'global', enabled: true });
    await fs.appendFile(path.join(alpha.homePath, 'SKILL.md'), '\nlocal change\n', 'utf8');
    await box.service.scan();

    const localDir = path.join(box.home, '.agents', 'skills', 'local-note');
    await writeSkill(box.skillsDir, 'local-note', { description: 'Local note skill.' });
    const scanned = await box.service.scan();
    const local = scanned.skills.find((skill) => skill.name === 'local-note')!;
    expect(local).toBeTruthy();

    const blocked = await box.service.removeSkills({ skillIds: [alpha.id, beta.id, local.id] });
    expect(blocked.summary).toEqual({ ok: 2, skipped: 1, failed: 0 });
    const alphaResult = blocked.results.find((item) => item.skillId === alpha.id)!;
    expect(alphaResult.outcome).toBe('skipped');
    expect(alphaResult.message).toContain('本地改动');
    expect(blocked.results.find((item) => item.skillId === beta.id)?.outcome).toBe('ok');
    expect(await pathExists(beta.homePath)).toBe(false);
    expect(await pathExists(alpha.homePath)).toBe(true);
    // Local removal moves the directory into the recycle bin; scans no longer rediscover it.
    const localResult = blocked.results.find((item) => item.skillId === local.id)!;
    expect(localResult.outcome).toBe('ok');
    expect(localResult.trashId).toBeTruthy();
    expect(await pathExists(localDir)).toBe(false);
    const trashEntry = blocked.snapshot.trash.find((entry) => entry.id === localResult.trashId)!;
    expect(trashEntry).toMatchObject({
      skillId: local.id,
      name: 'local-note',
      originalHomePath: local.homePath,
      ownerScope: 'global',
    });
    expect(await fs.readFile(path.join(trashEntry.trashPath, 'SKILL.md'), 'utf8')).toContain('local-note');
    const rescanned = await box.service.scan();
    expect(rescanned.skills.some((skill) => skill.name === 'local-note')).toBe(false);

    // Gamma's link is removed and its home deleted.
    expect(await pathExists(gamma.homePath)).toBe(true);
    const cleaned = await box.service.removeSkills({ skillIds: [gamma.id, alpha.id], includeLocalChanges: true });
    expect(cleaned.summary).toEqual({ ok: 2, skipped: 0, failed: 0 });
    expect(await pathExists(gamma.homePath)).toBe(false);
    expect(await pathExists(alpha.homePath)).toBe(false);
    expect(await pathExists(path.join(box.home, '.claude', 'skills', 'gamma'))).toBe(false);
    expect(cleaned.snapshot.skills).toHaveLength(0);
    // Remote removals never enter the recycle bin.
    expect(cleaned.snapshot.trash.map((entry) => entry.name)).toEqual(['local-note']);
  });
});
