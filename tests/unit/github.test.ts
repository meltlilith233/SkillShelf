import { describe, expect, it } from 'vitest';
import {
  parseGithubReference,
  resolveLocator,
  validateRefName,
} from '../../src/core/github';
import { AppError } from '../../src/core/errors';

describe('parseGithubReference', () => {
  it('accepts owner/repo shorthand', () => {
    const parsed = parseGithubReference('acme/skills');
    expect(parsed).toMatchObject({
      owner: 'acme',
      repo: 'skills',
      label: 'acme/skills',
      canonicalUrl: 'https://github.com/acme/skills.git',
      treeSegments: null,
    });
  });

  it('accepts full HTTPS, bare github.com, SSH and .git URLs', () => {
    for (const input of [
      'https://github.com/acme/skills',
      'https://github.com/acme/skills.git',
      'http://github.com/acme/skills/',
      'github.com/acme/skills',
      'www.github.com/acme/skills',
      'git@github.com:acme/skills.git',
      'ssh://git@github.com/acme/skills.git',
    ]) {
      const parsed = parseGithubReference(input);
      expect(parsed.owner).toBe('acme');
      expect(parsed.repo).toBe('skills');
      expect(parsed.canonicalUrl).toBe('https://github.com/acme/skills.git');
    }
  });

  it('extracts tree URL segments while preserving slash-containing ref candidates', () => {
    const parsed = parseGithubReference('https://github.com/acme/skills/tree/feature/search/skills/alpha');
    expect(parsed.treeSegments).toEqual(['feature', 'search', 'skills', 'alpha']);
  });

  it.each([
    '',
    'https://gitlab.com/acme/skills',
    'https://github.com/acme',
    'https://github.com/acme/skills/blob/main/SKILL.md',
    'https://user:token@github.com/acme/skills',
    'acme/skills/tree/main',
    'not a reference',
    'https://github.com/../skills',
  ])('rejects invalid input %j', (input) => {
    expect(() => parseGithubReference(input)).toThrow(AppError);
  });
});

describe('resolveLocator', () => {
  const parsed = (reference: string) => parseGithubReference(reference);

  it('follows the default branch when no ref is given', () => {
    const result = resolveLocator(parsed('acme/skills'), {}, ['main', 'dev'], 'main');
    expect(result).toEqual({ ref: null, resolvedRef: 'main', refLabel: 'main', subPath: null });
  });

  it('splits a standard tree URL into ref and subpath', () => {
    const result = resolveLocator(
      parsed('https://github.com/acme/skills/tree/main/skills/alpha'),
      {},
      ['main'],
      'main',
    );
    expect(result.ref).toBe('main');
    expect(result.subPath).toBe('skills/alpha');
  });

  it('chooses the longest matching branch name for slash-containing refs', () => {
    const result = resolveLocator(
      parsed('https://github.com/acme/skills/tree/feature/search/skills/alpha'),
      {},
      ['feature', 'feature/search'],
      'main',
    );
    expect(result.ref).toBe('feature/search');
    expect(result.subPath).toBe('skills/alpha');
  });

  it('falls back to the first segment when no remote ref matches', () => {
    const result = resolveLocator(
      parsed('https://github.com/acme/skills/tree/unknown/skills/alpha'),
      {},
      ['main'],
      'main',
    );
    expect(result.ref).toBe('unknown');
    expect(result.subPath).toBe('skills/alpha');
  });

  it('honours explicit ref and subpath overrides', () => {
    const result = resolveLocator(
      parsed('https://github.com/acme/skills/tree/main/skills/alpha'),
      { ref: 'feature/x', subPath: 'catalog' },
      ['main', 'feature/x'],
      'main',
    );
    expect(result.ref).toBe('feature/x');
    expect(result.subPath).toBe('catalog');
  });

  it('keeps the URL subpath when an explicit ref overrides only the branch', () => {
    const result = resolveLocator(
      parsed('https://github.com/acme/skills/tree/main/skills/alpha'),
      { ref: 'dev' },
      ['main', 'dev'],
      'main',
    );
    expect(result.ref).toBe('dev');
    expect(result.subPath).toBe('skills/alpha');
  });

  it('accepts an explicit subpath without a tree URL', () => {
    const result = resolveLocator(parsed('acme/skills'), { ref: 'v1.2.3', subPath: 'packages' }, ['v1.2.3'], 'main');
    expect(result.ref).toBe('v1.2.3');
    expect(result.subPath).toBe('packages');
  });

  it('rejects traversal in an explicit subpath', () => {
    expect(() => resolveLocator(parsed('acme/skills'), { subPath: '../secret' }, [], 'main')).toThrow();
  });
});

describe('validateRefName', () => {
  it.each(['main', 'feature/search', 'release-1.2.3', 'v1.0.0'])('accepts %s', (ref) => {
    expect(validateRefName(ref)).toBe(ref);
  });

  it.each(['-upload-pack=evil', 'a..b', 'a b', 'a~b', 'a^b', 'a?b', 'a:b', 'a\\b', '/main', 'main/', 'main.lock'])(
    'rejects %s',
    (ref) => {
      expect(() => validateRefName(ref)).toThrow(AppError);
    },
  );
});
