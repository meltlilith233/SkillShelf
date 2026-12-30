import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultDataDir, defaultLocalDiscoveryDir } from '../../src/core/paths';

describe('default directories', () => {
  it('places data under ~/.skillshelf/data and local discovery under ~/.agents/skills', () => {
    const home = path.join(os.tmpdir(), 'skillshelf-home');
    expect(defaultDataDir(home)).toBe(path.join(home, '.skillshelf', 'data'));
    expect(defaultLocalDiscoveryDir(home)).toBe(path.join(home, '.agents', 'skills'));
  });
});
