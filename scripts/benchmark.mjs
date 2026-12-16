/* global document, HTMLInputElement, requestAnimationFrame */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

// Measures the real Electron app with a 500-skill sandbox:
//   npm run benchmark
// Times cover process launch → inventory rows painted, plus in-page search
// response. Nothing here touches the real home directory or user data.
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const countArg = process.argv.find((arg) => arg.startsWith('--count='));
const skillCount = countArg ? Number(countArg.split('=')[1]) : 500;
if (!Number.isInteger(skillCount) || skillCount < 1) throw new Error('Use --count=<positive integer>');

const electronExecutable =
  process.platform === 'win32'
    ? path.join(projectRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
    : process.platform === 'darwin'
      ? path.join(projectRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
      : path.join(projectRoot, 'node_modules', 'electron', 'dist', 'electron');

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'skillshelf-bench-')));
const home = path.join(root, 'home');
const skillsDir = path.join(home, '.agents', 'skills');
const data = path.join(root, 'data');
const userData = path.join(root, 'user-data');
await fs.mkdir(skillsDir, { recursive: true });
await fs.mkdir(userData, { recursive: true });
for (const dir of ['.claude', '.codex', '.dsh', '.cursor', '.workbuddy']) {
  await fs.mkdir(path.join(home, dir), { recursive: true });
}
const topics = ['release', 'review', 'design', 'notes', 'research', 'writing', 'testing', 'planning'];
await Promise.all(
  Array.from({ length: skillCount }, async (_, index) => {
    const name = `bench-skill-${String(index + 1).padStart(3, '0')}`;
    const topic = topics[index % topics.length];
    const dir = path.join(skillsDir, name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${topic} helper number ${index + 1} for a large, quiet bookshelf.\n---\n\n# ${name}\n\nA benchmark fixture.\n`,
      'utf8',
    );
  }),
);

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.SKILLSHELF_HOME = home;
env.SKILLSHELF_DATA_DIR = data;
env.SKILLSHELF_USER_DATA_DIR = userData;
env.SKILLSHELF_DISABLE_AUTO = '1';

async function measureSearch(page, query, expectedResult) {
  const result = await page.evaluate(async ({ value, expected }) => {
    const input = document.querySelector('#inventory-search');
    if (!(input instanceof HTMLInputElement)) throw new Error('Search input not found');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('Native input setter unavailable');
    const start = performance.now();
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const syncMs = performance.now() - start;
    await new Promise((resolve, reject) => {
      const deadline = performance.now() + 5000;
      const check = () => {
        const text = document.querySelector('.result-count')?.textContent?.trim() ?? '';
        if (text === expected) {
          resolve();
        } else if (performance.now() > deadline) {
          reject(new Error(`Search result did not become "${expected}" (got "${text}")`));
        } else {
          requestAnimationFrame(check);
        }
      };
      requestAnimationFrame(check);
    });
    const resultSeenMs = performance.now() - start;
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const firstFrameMs = performance.now() - start;
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const secondFrameMs = performance.now() - start;
    return {
      elapsedMs: Number(secondFrameMs.toFixed(1)),
      syncMs: Number(syncMs.toFixed(1)),
      resultSeenMs: Number(resultSeenMs.toFixed(1)),
      firstFrameMs: Number(firstFrameMs.toFixed(1)),
      rows: document.querySelectorAll('.skill-row').length,
      resultText: document.querySelector('.result-count')?.textContent?.trim() ?? '',
    };
  }, { value: query, expected: expectedResult });
  await page.waitForTimeout(140);
  return result;
}

async function launchAndMeasure(label) {
  const started = performance.now();
  const app = await electron.launch({
    executablePath: electronExecutable,
    args: [
      projectRoot,
      ...(process.env.SKILLSHELF_E2E_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
      ...(process.env.SKILLSHELF_E2E_DISABLE_GPU === '1' ? ['--disable-gpu'] : []),
    ],
    cwd: projectRoot,
    env,
    timeout: 60_000,
  });
  const page = await app.firstWindow({ timeout: 30_000 });
  await page.waitForSelector('.app-shell', { timeout: 30_000 });
  const shellMs = performance.now() - started;
  await page.waitForFunction(
    (expected) =>
      document.querySelector('.result-count')?.textContent?.trim() === expected &&
      document.querySelectorAll('.skill-row').length > 0,
    `共 ${skillCount} 个技能`,
    { timeout: 45_000 },
  );
  const domMs = performance.now() - started;
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const paintedMs = performance.now() - started;
  // Let the initial paint and idle effects settle before timing interaction.
  await page.waitForTimeout(700);
  return {
    app,
    page,
    label,
    shellMs: Number(shellMs.toFixed(0)),
    domMs: Number(domMs.toFixed(0)),
    inventoryMs: Number(paintedMs.toFixed(0)),
  };
}

const report = {
  measuredAt: new Date().toISOString(),
  platform: `${process.platform} ${os.release()}`,
  cpus: os.cpus()[0]?.model ?? 'unknown',
  totalMemoryGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
  electron: '40.10.6',
  skillCount,
  agentsDetected: 5,
  starts: [],
  searches: [],
};

try {
  const cold = await launchAndMeasure('fresh process, fresh data directory');
  report.starts.push({ kind: 'cold-start', ...cold });
  const queries = [
    ['bench-skill-417', '显示 1 / 500 个技能'],
    ['bench-skill-41', '显示 10 / 500 个技能'],
    ['bench-skill-4', '显示 100 / 500 个技能'],
    ['review', '显示 63 / 500 个技能'],
  ];
  for (const [query, expected] of queries) {
    report.searches.push({ query, ...(await measureSearch(cold.page, query, expected)) });
  }
  report.searches.push({ query: '(clear)', ...(await measureSearch(cold.page, '', '共 500 个技能')) });
  await cold.app.close();

  await new Promise((resolve) => setTimeout(resolve, 1200));
  const warm = await launchAndMeasure('second launch, same data directory and warm caches');
  report.starts.push({ kind: 'warm-start', ...warm });
  for (const [query, expected] of queries) {
    report.searches.push({ query: `warm:${query}`, ...(await measureSearch(warm.page, query, expected)) });
  }
  await warm.app.close();
} finally {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => undefined);
}

// Object properties contain app/page handles; print only the measurements.
const output = {
  ...report,
  starts: report.starts.map(({ kind, label, shellMs, domMs, inventoryMs }) => ({
    kind,
    label,
    shellMs,
    domMs,
    inventoryMs,
  })),
};
console.log(JSON.stringify(output, null, 2));
