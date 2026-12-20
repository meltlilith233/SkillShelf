import { expect, test } from '@playwright/test';
import {
  createE2EEnvironment,
  launchApp,
  seedLocalSkill,
  waitForInventory,
  type E2ESession,
} from './helpers/app';
import { skillRow } from './helpers/ui';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('keyboard search, command palette, and the narrow-window inspector drawer work end to end', async () => {
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'quiet-notes', { description: 'Calm meeting notes for focused work.' });
  await seedLocalSkill(env, 'release-checklist', { description: 'A short checklist before every release.' });
  await seedLocalSkill(env, 'proofreading', { description: 'Read a draft closely before it goes out.' });

  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 3);
  await expect(page.locator('.result-count')).toHaveText('共 3 个技能');

  // `/` focuses the inventory search from anywhere outside a typing target.
  await page.locator('.app-main .display-title').click();
  await page.keyboard.press('/');
  await expect(page.locator('#inventory-search')).toBeFocused();
  await page.keyboard.type('release');
  await expect.poll(() => skillRow(page, 'release-checklist').count()).toBe(1);
  await expect(page.locator('.result-count')).toHaveText('显示 1 / 3 个技能');
  await expect(skillRow(page, 'release-checklist')).toBeVisible();
  await expect(skillRow(page, 'quiet-notes')).toHaveCount(0);

  await page.locator('.search-field__clear').click();
  await expect(page.locator('.result-count')).toHaveText('共 3 个技能');
  await expect(page.locator('#inventory-search')).toBeFocused();

  // Ctrl+K searches commands and skills; Enter opens the chosen skill's inspector.
  await page.keyboard.press('Control+K');
  const palette = page.locator('.command-dialog');
  await expect(palette).toBeVisible();
  await expect(page.locator('.command__input')).toBeFocused();
  await page.keyboard.type('proof');
  await expect(page.locator('.command-item').filter({ hasText: 'proofreading' })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();
  await expect(page.locator('.inspector-dock .inspector')).toBeVisible();
  await expect(page.locator('.insp-name')).toHaveText('proofreading');

  await page.keyboard.press('Escape');
  await expect(page.locator('.inspector')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.getAttribute('data-skill-row')))).toBe(
    true,
  );

  // Ctrl+K + Esc closes the palette without disturbing the view.
  await page.keyboard.press('Control+K');
  await expect(palette).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();
  await expect(page.locator('.display-title')).toHaveText('技能库');

  // Below 1250px the inspector becomes a dialog drawer; Escape closes it and
  // returns focus to the skill row that opened it.
  await session.app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setContentSize(1100, 860);
  });
  await expect(page.locator('.app-shell')).toHaveClass(/is-narrow/);

  await skillRow(page, 'quiet-notes').locator('.skill-row__main').click();
  const drawer = page.getByRole('dialog', { name: 'quiet-notes · 详情' });
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('.insp-name')).toHaveText('quiet-notes');
  await expect(page.locator('.inspector-dock')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(page.locator('.drawer-content')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.getAttribute('data-skill-row')))).toBe(
    true,
  );
  expect(session.errors).toEqual([]);
});
