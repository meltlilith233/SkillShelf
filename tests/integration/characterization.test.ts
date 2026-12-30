import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Snapshot } from '../../src/shared/contracts';
import { SkillshelfService } from '../../src/core/service';
import { createSandbox, ensureDir, writeSkill, type Sandbox } from '../helpers/fixtures';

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

describe('public behaviour baseline', () => {
  it('returns the same inventory and on-disk state when scanning repeatedly', async () => {
    await writeSkill(box.skillsDir, 'stable-skill', {
      description: 'Stable fixture.',
      files: { 'references/notes.md': '# Notes\n' },
    });
    const discovered = await box.service.scan();
    const skill = discovered.skills.find((item) => item.name === 'stable-skill')!;
    await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    const first = await box.service.scan();
    const configAfterFirst = await fs.readFile(path.join(box.data, 'config.json'), 'utf8');
    const second = await box.service.scan();
    const configAfterSecond = await fs.readFile(path.join(box.data, 'config.json'), 'utf8');

    expect(withoutVolatileFields(second)).toEqual(withoutVolatileFields(first));
    expect(configAfterSecond).toBe(configAfterFirst);
  });

  it('keeps the persisted configuration shape after activation and restart', async () => {
    await writeSkill(box.skillsDir, 'persisted-skill');
    const discovered = await box.service.scan();
    const skill = discovered.skills.find((item) => item.name === 'persisted-skill')!;
    const enabled = await box.service.setActivation({
      skillId: skill.id,
      agentId: 'claude-code',
      scopeKey: 'global',
      enabled: true,
    });
    expect(enabled.verified).toBe(true);
    expect(enabled.undoToken).toBeTruthy();

    const raw = JSON.parse(await fs.readFile(path.join(box.data, 'config.json'), 'utf8')) as Record<string, unknown>;
    expect(raw.schemaVersion).toBe(1);
    for (const key of [
      'settings',
      'workspaces',
      'customAgents',
      'sources',
      'remoteSkills',
      'localSkills',
      'managedWorkspaceSkills',
      'activations',
      'issues',
      'trash',
    ]) {
      expect(raw).toHaveProperty(key);
    }
    const [activation] = raw.activations as Array<Record<string, unknown>>;
    expect(Object.keys(activation!).sort()).toEqual([
      'agentId',
      'createdAt',
      'id',
      'scopeKey',
      'skillId',
      'skillName',
      'targets',
    ]);

    const restarted = new SkillshelfService({ homeDir: box.home, dataDir: box.data });
    await restarted.init();
    await expect(restarted.undo({ undoToken: enabled.undoToken! })).rejects.toMatchObject({
      code: 'UNDO_EXPIRED',
    });
    const snapshotAfterRestart = await restarted.getSnapshot();
    expect(snapshotAfterRestart.skills.map((item) => item.name)).toEqual(['persisted-skill']);
    expect(snapshotAfterRestart.activations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ skillId: skill.id, agentId: 'claude-code', scopeKey: 'global', status: 'active' }),
      ]),
    );
  });
});
