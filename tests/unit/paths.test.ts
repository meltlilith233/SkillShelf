import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultDataDir, defaultLocalDiscoveryDir, resolveKnownSkillPath } from '../../src/core/paths';
import type { Snapshot } from '../../src/shared/contracts';

describe('default directories', () => {
  it('places data under ~/.skillshelf/data and local discovery under ~/.agents/skills', () => {
    const home = path.join(os.tmpdir(), 'skillshelf-home');
    expect(defaultDataDir(home)).toBe(path.join(home, '.skillshelf', 'data'));
    expect(defaultLocalDiscoveryDir(home)).toBe(path.join(home, '.agents', 'skills'));
  });
});

describe('resolveKnownSkillPath', () => {
  const root = path.join(os.tmpdir(), 'skillshelf-known-test');
  const home = path.join(root, 'shelf', 'get-me');
  const duplicate = path.join(root, 'duplicate', 'get-me');
  const shadowing = path.join(root, 'dsh', 'skills', 'get-me');
  const target = path.join(root, 'claude', 'skills', 'get-me');
  const snapshot = {
    skills: [
      {
        id: 'skill-1',
        name: 'get-me',
        homePath: home,
        duplicates: [{ path: duplicate, displayPath: '~/duplicate/get-me' }],
      },
    ],
    effective: {
      'skill-1': {
        dsh: {
          global: {
            winner: undefined,
            shadowedBy: { path: shadowing },
            presences: [{ kind: 'unmanaged-skill', path: shadowing }],
          },
        },
      },
    },
    activations: [{ skillId: 'skill-1', targets: [{ path: target }] }],
  } as unknown as Snapshot;

  it('accepts only paths that belong to the skill inventory and conflicts', () => {
    expect(resolveKnownSkillPath(snapshot, 'skill-1', home)).toBe(home);
    expect(resolveKnownSkillPath(snapshot, 'skill-1', duplicate)).toBe(duplicate);
    expect(resolveKnownSkillPath(snapshot, 'skill-1', shadowing)).toBe(shadowing);
    expect(resolveKnownSkillPath(snapshot, 'skill-1', target)).toBe(target);
  });

  it('rejects arbitrary, relative, or other-skill paths', () => {
    expect(resolveKnownSkillPath(snapshot, 'skill-1', path.join(root, 'unrelated'))).toBeUndefined();
    expect(resolveKnownSkillPath(snapshot, 'skill-1', 'relative/get-me')).toBeUndefined();
    expect(resolveKnownSkillPath(snapshot, 'other-skill', shadowing)).toBeUndefined();
  });
});
