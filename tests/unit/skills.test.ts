import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildManifestFromBuffers,
  buildManifestFromDirectory,
  diffManifests,
  manifestEquals,
  parseSkillMarkdown,
  SkillValidationError,
} from '../../src/core/skills';
import {
  displayPath,
  isSameOrInside,
  isSkillName,
  normalizeProjectSubdir,
  validateRepoRelativePath,
} from '../../src/core/paths';

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'skillshelf-unit-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function markdown(frontmatter: string, body = '# Body\n\nInstructions.'): string {
  return `---\n${frontmatter}\n---\n\n${body}\n`;
}

describe('parseSkillMarkdown', () => {
  it('parses name, description and invocation metadata', () => {
    const parsed = parseSkillMarkdown(
      markdown('name: quiet-skill\ndescription: "A calm little skill."\ndisable-model-invocation: true\nuser-invocable: "no"'),
    );
    expect(parsed.name).toBe('quiet-skill');
    expect(parsed.description).toBe('A calm little skill.');
    expect(parsed.invocation).toMatchObject({
      readOnly: true,
      modelInvocable: false,
      userInvocable: false,
    });
    expect(parsed.invocation.note).toContain('只读');
  });

  it('keeps invocation fields unknown when omitted and treats them as metadata only', () => {
    const parsed = parseSkillMarkdown(markdown('name: plain\ndescription: Plain.'));
    expect(parsed.invocation.modelInvocable).toBeNull();
    expect(parsed.invocation.userInvocable).toBeNull();
    expect(parsed.invocation.note).toContain('与是否激活无关');
  });

  it('tolerates CRLF, BOM and extra frontmatter fields', () => {
    const parsed = parseSkillMarkdown(
      `\uFEFF---\r\nname: crlf-skill\r\ndescription: Works.\r\nmetadata:\r\n  owner: test\r\n---\r\n\r\n# Hi\r\n`,
    );
    expect(parsed.name).toBe('crlf-skill');
    expect(parsed.description).toBe('Works.');
  });

  it.each([
    ['missing frontmatter', '# Just markdown'],
    ['unclosed frontmatter', '---\nname: x\ndescription: y\n'],
    ['missing name', markdown('description: No name.')],
    ['invalid name', markdown('name: Not_Kebab\ndescription: Bad name.')],
    ['oversized name', markdown(`name: ${'a'.repeat(65)}\ndescription: Long.`)],
    ['missing description', markdown('name: no-desc')],
    ['empty description', markdown('name: empty-desc\ndescription: "   "')],
    ['invalid boolean', markdown('name: bad-bool\ndescription: Bad.\ndisable-model-invocation: maybe')],
    ['array frontmatter', '---\n- a\n- b\n---\n'],
    ['malformed YAML', markdown('name: [broken')],
  ])('rejects %s', (_label, source) => {
    expect(() => parseSkillMarkdown(source)).toThrow(SkillValidationError);
  });
});

describe('skill name and path guards', () => {
  it.each(['a', 'my-skill', 'skill-2', 'a-b-c', 'x1'])('accepts %s', (name) => {
    expect(isSkillName(name)).toBe(true);
  });
  it.each(['', '-a', 'a-', 'a--b', 'UPPER', 'snake_case', 'a/b', 'a b', '技能'])('rejects %j', (name) => {
    expect(isSkillName(name)).toBe(false);
  });

  it('validates relative paths and rejects traversal', () => {
    expect(validateRepoRelativePath('/skills/alpha')).toBe('skills/alpha');
    expect(validateRepoRelativePath('assets/logo.svg')).toBe('assets/logo.svg');
    for (const bad of ['../secret', 'a/../b', 'a//b', '.git', 'a/.git/config', 'a\\b', 'C:\\x']) {
      expect(() => validateRepoRelativePath(bad)).toThrow();
    }
  });

  it('normalizes project subdirectories but requires relative safe paths', () => {
    expect(normalizeProjectSubdir('.myagent/skills')).toBe('.myagent/skills');
    expect(() => normalizeProjectSubdir('/absolute/path')).toThrow();
    expect(() => normalizeProjectSubdir('../escape')).toThrow();
    expect(() => normalizeProjectSubdir('')).toThrow();
  });

  it('compacts home paths for display and checks containment', () => {
    const home = path.resolve('/home/alice');
    expect(displayPath(path.join(home, 'Skills', 'x'), home)).toBe('~/Skills/x');
    expect(displayPath(home, home)).toBe('~');
    expect(isSameOrInside(home, path.join(home, 'Skills'))).toBe(true);
    expect(isSameOrInside(home, path.join(path.dirname(home), 'other'))).toBe(false);
  });
});

describe('manifests and drift', () => {
  it('builds deterministic sorted manifests and excludes OS/tool metadata', async () => {
    const dir = await tempDir();
    await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), 'skill');
    await fs.writeFile(path.join(dir, 'assets', 'b.txt'), 'b');
    await fs.writeFile(path.join(dir, 'assets', 'a.txt'), 'a');
    await fs.writeFile(path.join(dir, '.DS_Store'), 'junk');
    await fs.mkdir(path.join(dir, 'node_modules'), { recursive: true });
    await fs.writeFile(path.join(dir, 'node_modules', 'ignored.js'), 'ignored');
    const manifest = await buildManifestFromDirectory(dir);
    expect(manifest.map((entry) => entry.path)).toEqual(['SKILL.md', 'assets/a.txt', 'assets/b.txt']);
    const again = await buildManifestFromDirectory(dir);
    expect(manifestEquals(manifest, again)).toBe(true);
  });

  it('detects additions, edits and removals', async () => {
    const before = buildManifestFromBuffers([
      { path: 'SKILL.md', content: Buffer.from('one') },
      { path: 'notes.md', content: Buffer.from('old') },
      { path: 'removed.txt', content: Buffer.from('gone') },
    ]);
    const after = buildManifestFromBuffers([
      { path: 'SKILL.md', content: Buffer.from('two') },
      { path: 'notes.md', content: Buffer.from('old') },
      { path: 'added.txt', content: Buffer.from('new') },
    ]);
    expect(diffManifests(before, after)).toEqual({
      added: ['added.txt'],
      changed: ['SKILL.md'],
      removed: ['removed.txt'],
    });
    expect(manifestEquals(before, after)).toBe(false);
  });

  it('rejects symlinks inside a skill directory', async () => {
    const dir = await tempDir();
    const target = path.join(dir, 'skill');
    const outside = path.join(dir, 'outside');
    await fs.mkdir(target);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(target, 'SKILL.md'), 'skill');
    await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
    await fs.symlink(outside, path.join(target, 'linked'), 'junction');
    await expect(buildManifestFromDirectory(target)).rejects.toThrow(/符号链接/);
  });

  it('enforces file count and total size limits', () => {
    const files = Array.from({ length: 1001 }, (_, index) => ({
      path: `f${index}.txt`,
      content: Buffer.from('x'),
    }));
    expect(() => buildManifestFromBuffers(files)).toThrow(/文件数超过上限/);
  });
});
