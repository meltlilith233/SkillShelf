import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { SkillshelfService } from '../../src/core/service';

export interface Sandbox {
  root: string;
  home: string;
  data: string;
  skillsDir: string;
  service: SkillshelfService;
  remoteMap: Record<string, string>;
  cleanup: () => Promise<void>;
}

export async function createSandbox(options: { remoteMap?: Record<string, string> } = {}): Promise<Sandbox> {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'skillshelf-test-'));
  const root = await fs.realpath(temporaryRoot);
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  await fs.mkdir(path.join(home, '.agents', 'skills'), { recursive: true });
  const remoteMap = options.remoteMap ?? {};
  const service = new SkillshelfService({
    homeDir: home,
    dataDir: data,
    remoteUrl: (parsed) => {
      const mapped = remoteMap[`${parsed.owner}/${parsed.repo}`];
      return mapped ? pathToFileURL(mapped).href : parsed.canonicalUrl;
    },
  });
  await service.init();
  return {
    root,
    home,
    data,
    skillsDir: path.join(home, '.agents', 'skills'),
    service,
    remoteMap,
    cleanup: async () => {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => undefined);
    },
  };
}

export interface SkillFixtureOptions {
  name?: string;
  description?: string;
  invocation?: string;
  files?: Record<string, string>;
}

export async function writeSkill(directory: string, slug: string, options: SkillFixtureOptions = {}): Promise<string> {
  const target = path.join(directory, slug);
  const name = options.name ?? slug;
  await fs.mkdir(target, { recursive: true });
  const lines = ['---', `name: ${name}`, `description: ${options.description ?? `Test skill ${name}.`}`];
  if (options.invocation) lines.push(options.invocation);
  lines.push('---', '', `# ${name}`, '', 'A fixture skill used by SkillShelf tests.', '');
  await fs.writeFile(path.join(target, 'SKILL.md'), lines.join('\n'), 'utf8');
  for (const [relative, content] of Object.entries(options.files ?? {})) {
    const destination = path.join(target, ...relative.split('/'));
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, content, 'utf8');
  }
  return target;
}

export async function ensureDir(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true });
}

export class GitFixture {
  readonly dir: string;
  readonly url: string;

  constructor(dir: string) {
    this.dir = dir;
    this.url = pathToFileURL(path.resolve(dir)).href;
  }

  static async create(dir: string): Promise<GitFixture> {
    await fs.mkdir(dir, { recursive: true });
    const fixture = new GitFixture(dir);
    fixture.git(['init', '-b', 'main']);
    fixture.git(['config', 'user.email', 'skillshelf-tests@example.invalid']);
    fixture.git(['config', 'user.name', 'SkillShelf Tests']);
    fixture.git(['config', 'commit.gpgsign', 'false']);
    return fixture;
  }

  git(args: string[]): string {
    return execFileSync('git', ['-C', this.dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
  }

  async write(relative: string, content: string): Promise<void> {
    const target = path.join(this.dir, ...relative.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }

  async remove(relative: string): Promise<void> {
    await fs.rm(path.join(this.dir, ...relative.split('/')), { recursive: true, force: true });
  }

  async commit(message: string): Promise<string> {
    this.git(['add', '-A']);
    this.git(['commit', '-m', message, '--allow-empty']);
    return this.git(['rev-parse', 'HEAD']);
  }

  async skill(
    area: string,
    slug: string,
    options: SkillFixtureOptions = {},
  ): Promise<void> {
    const prefix = area ? `${area}/` : '';
    const name = options.name ?? slug;
    const lines = ['---', `name: ${name}`, `description: ${options.description ?? `Test skill ${name}.`}`];
    if (options.invocation) lines.push(options.invocation);
    lines.push('---', '', `# ${name}`, '', `Fixture body for ${name}.`, '');
    await this.write(`${prefix}${slug}/SKILL.md`, lines.join('\n'));
    for (const [relative, content] of Object.entries(options.files ?? {})) {
      await this.write(`${prefix}${slug}/${relative}`, content);
    }
  }
}

export async function readText(file: string): Promise<string> {
  return fs.readFile(file, 'utf8');
}

export async function readLinkTarget(linkPath: string): Promise<string> {
  return fs.realpath(linkPath);
}

export async function pathExists(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch {
    return false;
  }
}
