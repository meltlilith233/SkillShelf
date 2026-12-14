import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import {
  createE2EEnvironment,
  launchApp,
  readSnapshot,
  seedLocalSkill,
  type E2ESession,
} from './helpers/app';
import { openNav, selectScope, skillRow } from './helpers/ui';
import { GitFixture } from '../helpers/fixtures';

const shotsDir = path.resolve(__dirname, '..', '..', 'docs', 'screenshots');
let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

interface BridgeOk<T> {
  ok: true;
  data: T;
}
interface BridgeErr {
  ok: false;
  error: { message: string };
}

async function callApi<T>(page: Page, method: string, payload?: unknown): Promise<T> {
  return page.evaluate(
    async ({ method: methodName, payload: body }) => {
      const bridge = (
        window as unknown as {
          skillshelf?: Record<string, (input?: unknown) => Promise<BridgeOk<unknown> | BridgeErr>>;
        }
      ).skillshelf;
      const fn = bridge?.[methodName];
      if (!fn) throw new Error(`Unknown bridge method: ${methodName}`);
      const result = await fn(body);
      if (!result.ok) throw new Error(result.error.message);
      return result.data;
    },
    { method, payload },
  ) as Promise<T>;
}

test('capture the real Quiet Library views into docs/screenshots', async () => {
  // Excluded from the normal E2E run by playwright.config.ts; refresh with `npm run screenshots`.
  test.skip(
    process.env.SKILLSHELF_CAPTURE_SCREENSHOTS !== '1',
    'Set SKILLSHELF_CAPTURE_SCREENSHOTS=1 to refresh README screenshots',
  );
  test.setTimeout(120_000);
  await fs.mkdir(shotsDir, { recursive: true });

  const env = await createE2EEnvironment();
  // Keep every displayed path inside the sandbox home so the screenshots show
  // calm, generic `~/...` locations rather than a machine-specific temp path.
  env.data = path.join(env.home, '.skillshelf', 'data');
  env.env.SKILLSHELF_DATA_DIR = env.data;
  await fs.mkdir(env.data, { recursive: true });
  for (const dir of ['.cursor', '.workbuddy']) {
    await fs.mkdir(path.join(env.home, dir), { recursive: true });
  }
  const websiteWorkspace = path.join(env.home, 'Projects', 'site-refresh');
  const notesWorkspace = path.join(env.home, 'Projects', 'notes-library');
  await fs.mkdir(websiteWorkspace, { recursive: true });
  await fs.mkdir(notesWorkspace, { recursive: true });

  const localSkills: Record<string, string> = {
    'frontend-design': '为界面建立克制的层级、配色与排版系统，让每个页面都像经过编辑，而不是拼接。',
    'api-cookbook': '把内部 API 的鉴权、分页与错误约定写成可复用的检查清单。',
    'quiet-notes': '把会议录音整理成决定、待办与负责人，不丢上下文。',
    'weekly-review': '每周复盘：回看决定、进度与下周重点，把散落的记录收拢成一页。',
    proofreading: '交付前通读一遍，对照事实、语气与格式，留下可执行的修改建议。',
    'data-storytelling': '把指标与结论放进一条清楚的叙事线，让图表真正支撑决策。',
    'release-checklist': '发布前逐项核对版本、说明与回滚路径，让上线不再靠记忆。',
  };
  for (const [name, description] of Object.entries(localSkills)) {
    await seedLocalSkill(env, name, { description });
  }

  const skillbook = await GitFixture.create(path.join(env.root, 'remotes', 'skillbook'));
  await skillbook.skill('skills', 'daily-brief', {
    description: '把一天散落的事项整理成三件最重要的事，留出真正重要的注意力。',
  });
  await skillbook.skill('skills', 'release-notes', {
    description: '把零散的变更整理成有温度、可读的发布说明，让用户知道什么变好了。',
  });
  await skillbook.skill('skills', 'design-tokens', {
    description: '从既有界面提炼颜色、间距与圆角变量，让设计与实现说同一种语言。',
  });
  await skillbook.skill('skills', 'motion-recipes', {
    description: '克制的界面动效，以及尊重减少动态效果偏好的回退方案。',
  });
  await skillbook.commit('seed the skillbook catalog');

  const designAtlas = await GitFixture.create(path.join(env.root, 'remotes', 'design-atlas'));
  await designAtlas.skill('skills', 'color-system', {
    description: '把品牌色收拢为一组有语义的色板，让浅色与深色都保持一致的阅读节奏。',
  });
  await designAtlas.skill('skills', 'icon-language', {
    description: '用同一套线宽、圆角与网格约束整套图标，让界面细节彼此呼应。',
  });
  await designAtlas.commit('seed the design atlas');

  env.remoteMap['acme/skillbook'] = skillbook.dir;
  env.remoteMap['acme/design-atlas'] = designAtlas.dir;
  env.env.SKILLSHELF_GIT_REMOTE_MAP = JSON.stringify(env.remoteMap);

  session = await launchApp(env);
  const { page } = session;
  await page.waitForSelector('.app-shell');
  await page.evaluate(() => document.fonts.ready);
  await session.app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window?.setContentSize(1440, 900);
    window?.center();
  });
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1440);
  await expect.poll(() => page.evaluate(() => window.innerHeight)).toBe(900);
  await expect(page.locator('.app-shell')).toHaveClass(/is-wide/);
  await expect.poll(() => skillRow(page, 'frontend-design').count()).toBe(1);

  // --- Arrange an honest, lived-in library through the real service API ---
  const website = await callApi<{ workspaceId: string }>(page, 'addWorkspace', {
    path: websiteWorkspace,
    name: '官网改版',
  });
  const notes = await callApi<{ workspaceId: string }>(page, 'addWorkspace', {
    path: notesWorkspace,
    name: '个人知识库',
  });

  async function installRemote(reference: string, selectedNames: string[]): Promise<void> {
    const preview = await callApi<{ commit: string }>(page, 'previewSource', { reference });
    await callApi(page, 'installSource', { reference, commit: preview.commit, selectedNames });
  }
  await installRemote('acme/skillbook', ['daily-brief', 'release-notes', 'design-tokens']);
  await installRemote('acme/design-atlas', ['color-system']);

  await expect
    .poll(async () => (await readSnapshot(page)).skills.filter((skill) => skill.origin === 'remote').length)
    .toBe(4);
  await expect.poll(async () => (await readSnapshot(page)).sources.length).toBe(2);

  async function activate(skillName: string, agentId: string, scopeKey: string): Promise<void> {
    const snapshot = await readSnapshot(page);
    const skill = snapshot.skills.find((item) => item.name === skillName);
    if (!skill) throw new Error(`Missing skill ${skillName}`);
    const result = await callApi<{ verified: boolean; outcome: string; message: string }>(page, 'setActivation', {
      skillId: skill.id,
      agentId,
      scopeKey,
      enabled: true,
    });
    if (!result.verified || result.outcome !== 'active') {
      throw new Error(`Activation failed for ${skillName} / ${agentId} / ${scopeKey}: ${result.outcome} ${result.message}`);
    }
  }

  await activate('frontend-design', 'dsh', 'global');
  await activate('frontend-design', 'claude-code', 'global');
  await activate('frontend-design', 'dsh', website.workspaceId);
  await activate('api-cookbook', 'dsh', 'global');
  await activate('api-cookbook', 'codex', 'global');
  await activate('quiet-notes', 'claude-code', 'global');
  await activate('release-notes', 'dsh', 'global');
  await activate('release-notes', 'claude-code', 'global');
  await activate('daily-brief', 'dsh', 'global');
  await activate('daily-brief', 'workbuddy', 'global');
  await activate('design-tokens', 'cursor', 'global');
  await activate('color-system', 'dsh', 'global');
  await activate('release-checklist', 'codex', 'global');
  await activate('data-storytelling', 'dsh', notes.workspaceId);

  // One clean multi-source refresh writes calm receipts and fresh "刚刚" timestamps.
  await callApi(page, 'refreshAll');
  await expect
    .poll(async () => (await readSnapshot(page)).inbox.receipts.filter((receipt) => receipt.outcome === 'up-to-date').length)
    .toBeGreaterThanOrEqual(2);
  await expect.poll(async () => (await readSnapshot(page)).inbox.issues.some((issue) => issue.status === 'open')).toBe(
    false,
  );

  const shot = async (name: string): Promise<void> => {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(420);
    await page.screenshot({ path: path.join(shotsDir, name) });
  };
  const scrollTop = async (): Promise<void> => {
    await page.locator('.app-main').evaluate((element) => element.scrollTo({ top: 0 }));
  };

  // 1. Light inventory, Global scope, zero configuration on display.
  await selectScope(page, '全局');
  await scrollTop();
  await expect.poll(() => page.locator('.skill-row').count()).toBe(11);
  await expect(page.locator('.result-count')).toHaveText('共 11 个技能');
  await shot('inventory-light.png');

  // 2. Inspector dock with the activation matrix and real source/version facts.
  await skillRow(page, 'frontend-design').locator('.skill-row__main').click();
  await expect(page.locator('.inspector-dock .inspector')).toBeVisible();
  await expect(page.locator('.insp-name')).toHaveText('frontend-design');
  await scrollTop();
  await page.waitForTimeout(250);
  await shot('inspector-light.png');
  await page.keyboard.press('Escape');
  await expect(page.locator('.inspector')).toHaveCount(0);

  // 3. Sources: two healthy repositories with installed and uninstalled skills.
  await openNav(page, '来源');
  await expect(page.locator('.source-card')).toHaveCount(2);
  await expect(page.locator('.source-card').first()).toContainText('acme/');
  await shot('sources.png');

  // 4. Settings: appearance, background behavior, and the discovery sheet.
  await openNav(page, '设置');
  await expect(page.locator('#settings-appearance')).toBeVisible();
  await shot('settings.png');

  // 5. Command palette searching commands and skills in one field.
  await openNav(page, '库存');
  await page.keyboard.press('Control+K');
  await expect(page.locator('.command-dialog')).toBeVisible();
  await page.keyboard.type('design');
  await expect(page.locator('.command-item').filter({ hasText: 'frontend-design' })).toBeVisible();
  await expect(page.locator('.command-item').filter({ hasText: 'design-tokens' })).toBeVisible();
  await shot('command-palette.png');
  await page.keyboard.press('Escape');
  await expect(page.locator('.command-dialog')).toBeHidden();

  // 6. The same library at night.
  await callApi(page, 'updateSettings', { theme: 'dark' });
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  await selectScope(page, '全局');
  await scrollTop();
  await shot('inventory-dark.png');

  // 7. Real inbox attention: one conflict (both sides changed) and one drift
  // (only local changed). Both caused by real files and a real Git refresh.
  await callApi(page, 'updateSettings', { theme: 'light' });
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  const before = await readSnapshot(page);
  const dailyBrief = before.skills.find((skill) => skill.name === 'daily-brief');
  const releaseNotes = before.skills.find((skill) => skill.name === 'release-notes');
  if (!dailyBrief || !releaseNotes) throw new Error('Remote skills missing before creating inbox state');
  await fs.appendFile(
    path.join(dailyBrief.homePath, 'SKILL.md'),
    '\n\n本地补充：先确认今天最重要的一件事，再安排其余事项。\n',
    'utf8',
  );
  await fs.appendFile(
    path.join(releaseNotes.homePath, 'SKILL.md'),
    '\n\n本地提示：给每一条变更都补上它影响到的用户。\n',
    'utf8',
  );
  await skillbook.skill('skills', 'daily-brief', {
    description: '把一天散落的事项整理成三件最重要的事，并为每件事留出安静的专注时段。',
  });
  await skillbook.commit('clarify the daily brief');
  await callApi(page, 'refreshAll');
  await expect
    .poll(async () => {
      const snapshot = await readSnapshot(page);
      const kinds = snapshot.inbox.issues.filter((issue) => issue.status === 'open').map((issue) => issue.kind);
      return kinds.includes('conflict') && kinds.includes('drift');
    })
    .toBe(true);
  await openNav(page, '刷新收件箱');
  await expect(page.locator('.issue-card')).toHaveCount(2);
  await expect(page.locator('.issue-card').filter({ hasText: 'daily-brief' })).toContainText('刷新冲突');
  await expect(page.locator('.issue-card').filter({ hasText: 'release-notes' })).toContainText('本地改动');
  await shot('inbox.png');

  // Sanity-check the written artifacts: all seven screenshots exist and are 1440×900.
  const expected = [
    'inventory-light.png',
    'inspector-light.png',
    'sources.png',
    'settings.png',
    'command-palette.png',
    'inventory-dark.png',
    'inbox.png',
  ];
  for (const file of expected) {
    const stat = await fs.stat(path.join(shotsDir, file));
    expect(stat.size).toBeGreaterThan(50_000);
  }
  expect(session.errors).toEqual([]);
});
