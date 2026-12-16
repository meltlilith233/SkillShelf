/* global window */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

// Smoke-test a packaged (or installed) SkillShelf executable in an isolated
// home/data sandbox. It never touches the real user data directory.
//
//   npm run verify:packaged
//   node scripts/verify-packaged.mjs "C:\path\to\installed\SkillShelf.exe"
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const executablePath = path.resolve(
  process.argv[2] ?? path.join(projectRoot, 'release', 'win-unpacked', 'SkillShelf.exe'),
);

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

await fs.access(executablePath);
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'skillshelf-packaged-')));
const home = path.join(root, 'home');
const skillsDir = path.join(home, '.agents', 'skills');
const data = path.join(root, 'data');
const userData = path.join(root, 'user-data');
await fs.mkdir(skillsDir, { recursive: true });
await fs.mkdir(userData, { recursive: true });
for (const dir of ['.claude', '.codex', '.dsh']) await fs.mkdir(path.join(home, dir), { recursive: true });
await fs.mkdir(path.join(skillsDir, 'packaged-smoke'), { recursive: true });
await fs.writeFile(
  path.join(skillsDir, 'packaged-smoke', 'SKILL.md'),
  '---\nname: packaged-smoke\ndescription: A first-run skill inside the packaged smoke sandbox.\n---\n\n# packaged-smoke\n\nPackaged verification fixture.\n',
  'utf8',
);

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.SKILLSHELF_HOME = home;
env.SKILLSHELF_DATA_DIR = data;
env.SKILLSHELF_USER_DATA_DIR = userData;
env.SKILLSHELF_DISABLE_AUTO = '1';

let app = null;
let exitCode = 0;
try {
  const resourcesDir = path.join(path.dirname(executablePath), 'resources', 'resources');
  for (const asset of ['icon.png', 'tray.png', 'trayTemplate.png']) {
    await fs.access(path.join(resourcesDir, asset));
  }

  const launchArgs = [];
  if (process.env.SKILLSHELF_E2E_NO_SANDBOX === '1') launchArgs.push('--no-sandbox');
  if (process.env.SKILLSHELF_E2E_DISABLE_GPU === '1') launchArgs.push('--disable-gpu');
  app = await electron.launch({ executablePath, args: launchArgs, env, timeout: 60_000 });
  const errors = [];
  app.on('window', (page) => {
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
  });
  const page = await app.firstWindow({ timeout: 30_000 });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.waitForSelector('.app-shell', { timeout: 30_000 });
  await page.waitForSelector('.skill-row__name');

  const info = await page.evaluate(async () => {
    const result = await window.skillshelf.getBootstrap();
    if (!result.ok) throw new Error(result.error.message);
    return result.data.app;
  });
  assert(info.isPackaged === true, 'Packaged app did not report app.isPackaged=true');
  assert(info.version === '0.2.0', `Unexpected app version: ${info.version}`);
  assert(await page.getByText('packaged-smoke', { exact: true }).isVisible(), 'First-run inventory is missing');

  const bookmark = page.getByRole('button', { name: /Claude · packaged-smoke：未启用/ });
  await bookmark.click();
  await page.getByRole('button', { name: /Claude · packaged-smoke：已启用并验证生效/ }).waitFor({ timeout: 15_000 });
  const link = path.join(home, '.claude', 'skills', 'packaged-smoke');
  const stat = await fs.lstat(link);
  assert(stat.isSymbolicLink(), 'Packaged activation did not create a directory link');
  assert(
    (await fs.realpath(link)) === (await fs.realpath(path.join(skillsDir, 'packaged-smoke'))),
    'Packaged activation link does not point at the skill Home',
  );

  // Closing to the tray proves the packaged tray icon loaded and the close hook ran.
  await page.getByRole('button', { name: '关闭窗口' }).dispatchEvent('click');
  await page.waitForTimeout(400);
  const visible = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? true);
  assert(visible === false, 'Close-to-tray did not hide the packaged window');
  assert(errors.length === 0, `Renderer errors: ${errors.join(' | ')}`);

  console.log(`PACKAGED_OK ${executablePath}`);
  console.log(`  version=${info.version} isPackaged=${info.isPackaged} skill link verified, close-to-tray hidden`);
} catch (error) {
  exitCode = 1;
  console.error('PACKAGED_FAILED', error);
} finally {
  try {
    if (app) await app.close();
  } catch {
    // app.close() may fail if it already exited; cleanup below still runs.
  }
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => undefined);
}
process.exit(exitCode);
