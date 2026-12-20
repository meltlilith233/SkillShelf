import { expect, test } from '@playwright/test';
import {
  createE2EEnvironment,
  launchApp,
  readSnapshot,
  seedLocalSkill,
  waitForInventory,
  type E2ESession,
} from './helpers/app';
import { openNav } from './helpers/ui';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('frameless window controls work and closing follows the close-to-tray preference', async () => {
  test.skip(
    process.platform !== 'win32',
    'The self-drawn Windows title bar controls and tray close path are verified on Windows.',
  );
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'quiet-notes');
  session = await launchApp(env);
  const { page, app } = session;
  await waitForInventory(page, 1);

  const windowState = (): Promise<{ maximized: boolean; minimized: boolean; visible: boolean }> =>
    app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      return {
        maximized: window?.isMaximized() ?? false,
        minimized: window?.isMinimized() ?? false,
        visible: window?.isVisible() ?? false,
      };
    });

  // Maximize and restore from the custom title bar.
  await page.getByRole('button', { name: '最大化窗口' }).click();
  await expect.poll(async () => (await windowState()).maximized).toBe(true);
  await expect(page.getByRole('button', { name: '还原窗口' })).toBeVisible();
  await page.getByRole('button', { name: '还原窗口' }).click();
  await expect.poll(async () => (await windowState()).maximized).toBe(false);
  await expect(page.getByRole('button', { name: '最大化窗口' })).toBeVisible();

  // Minimize and restore through the real BrowserWindow.
  await page.getByRole('button', { name: '最小化窗口' }).click();
  await expect.poll(async () => (await windowState()).minimized).toBe(true);
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.restore();
  });
  await expect.poll(async () => (await windowState()).minimized).toBe(false);

  // Default preference: closing hides to the tray and the app keeps running.
  // The title-bar button hides the window through the real preload/IPC path;
  // dispatch the DOM click so Playwright does not wait on a hidden page's mouse ack.
  expect((await readSnapshot(page)).settings.closeToTray).toBe(true);
  await page.getByRole('button', { name: '关闭窗口' }).dispatchEvent('click');
  await expect.poll(async () => (await windowState()).visible).toBe(false);
  // The BrowserWindow is hidden; the app process and window stay alive for the tray.
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);

  // Restoring the window (what the tray's "打开 SkillShelf" does) reveals the same UI.
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window?.show();
    window?.focus();
  });
  await expect.poll(async () => (await windowState()).visible).toBe(true);
  await expect(page.locator('.app-shell .display-title')).toHaveText('技能库');

  // Turn the preference off in Settings; closing now quits the application.
  await openNav(page, '设置');
  await page.locator('#setting-tray').click();
  await expect.poll(async () => (await readSnapshot(page)).settings.closeToTray).toBe(false);
  await expect(page.locator('#setting-tray')).toBeEnabled();
  const closed = app.waitForEvent('close', { timeout: 15_000 });
  await page.getByRole('button', { name: '关闭窗口' }).dispatchEvent('click');
  await closed;
  expect(session.errors).toEqual([]);
});
