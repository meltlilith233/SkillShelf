import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { ensureDir, writeSkill } from '../../helpers/fixtures';
import type { Snapshot } from '../../../src/shared/contracts';

export const projectRoot = path.resolve(__dirname, '../../..');
const electronExecutable =
  process.platform === 'win32'
    ? path.join(projectRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
    : process.platform === 'darwin'
      ? path.join(projectRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
      : path.join(projectRoot, 'node_modules', 'electron', 'dist', 'electron');

export interface E2EEnvironment {
  root: string;
  home: string;
  data: string;
  userData: string;
  skillsDir: string;
  remoteMap: Record<string, string>;
  env: Record<string, string>;
}

export interface E2ESession {
  environment: E2EEnvironment;
  app: ElectronApplication;
  page: Page;
  errors: string[];
  close: () => Promise<void>;
}

export async function createE2EEnvironment(remoteMap: Record<string, string> = {}): Promise<E2EEnvironment> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'skillshelf-e2e-'));
  const root = await fs.realpath(tempRoot);
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  const userData = path.join(root, 'user-data');
  const skillsDir = path.join(home, '.agents', 'skills');
  await ensureDir(home);
  await ensureDir(skillsDir);
  await ensureDir(userData);
  for (const dir of ['.claude', '.codex', '.dsh']) {
    await ensureDir(path.join(home, dir));
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  delete env.ELECTRON_RUN_AS_NODE;
  env.SKILLSHELF_HOME = home;
  env.SKILLSHELF_DATA_DIR = data;
  env.SKILLSHELF_USER_DATA_DIR = userData;
  env.SKILLSHELF_DISABLE_AUTO = '1';
  env.SKILLSHELF_GIT_REMOTE_MAP = JSON.stringify(remoteMap);
  return { root, home, data, userData, skillsDir, remoteMap, env };
}

export async function launchApp(environment: E2EEnvironment): Promise<E2ESession> {
  const launchArgs = [projectRoot];
  // Windows runners can use a 1024x768 display, which clamps the 1380px window
  // below the 1250px wide-layout breakpoint. Scaling keeps the logical viewport
  // identical to the design size regardless of the runner's display size.
  if (process.platform === 'win32') launchArgs.push('--force-device-scale-factor=0.7');
  // CI Linux runners often cannot create Chromium's setuid sandbox; opt out only
  // when the harness asks for it so local/Windows runs keep the sandbox enabled.
  if (process.env.SKILLSHELF_E2E_NO_SANDBOX === '1') launchArgs.push('--no-sandbox');
  // Headless / virtualised Windows runners may lack a usable GPU process.
  if (process.env.SKILLSHELF_E2E_DISABLE_GPU === '1') launchArgs.push('--disable-gpu');
  const app = await electron.launch({
    executablePath: electronExecutable,
    args: launchArgs,
    cwd: projectRoot,
    env: environment.env,
    timeout: 60_000,
  });
  const errors: string[] = [];
  app.on('window', (page) => {
    page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`console: ${message.text()}`);
    });
  });
  const page = await app.firstWindow({ timeout: 30_000 });
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
  await page.waitForSelector('.app-shell, .boot-screen', { timeout: 30_000 });
  await page.waitForLoadState('domcontentloaded');
  return {
    environment,
    app,
    page,
    errors,
    close: async () => {
      try {
        await app.close();
      } catch {
        // fall through to cleanup below
      }
      await fs.rm(environment.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => undefined);
    },
  };
}

export async function seedLocalSkill(environment: E2EEnvironment, slug: string, options: Parameters<typeof writeSkill>[2] = {}): Promise<void> {
  await writeSkill(environment.skillsDir, slug, options);
}

export async function waitForInventory(page: Page, count?: number): Promise<void> {
  await page.waitForSelector('.app-shell');
  if (count !== undefined) {
    await page.waitForFunction(
      (expected) => document.querySelectorAll('.skill-list .skill-row').length === expected,
      count,
      { timeout: 15_000 },
    );
  }
}

/** Read the live snapshot through the same preload bridge the renderer uses. */
export async function readSnapshot(page: Page): Promise<Snapshot> {
  return page.evaluate(async () => {
    const bridge = (
      window as unknown as {
        skillshelf?: {
          getSnapshot: () => Promise<
            | { ok: true; data: Snapshot }
            | { ok: false; error: { message: string } }
          >;
        };
      }
    ).skillshelf;
    if (!bridge) throw new Error('SkillShelf bridge is unavailable');
    const result = await bridge.getSnapshot();
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  });
}
