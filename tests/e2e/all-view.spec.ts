import { expect, test } from '@playwright/test';
import {
  createE2EEnvironment,
  launchApp,
  seedLocalSkill,
  waitForInventory,
  type E2ESession,
} from './helpers/app';
import { selectScope, skillRow } from './helpers/ui';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('keeps a disabled skill in 全部 only, and enables it from the detail matrix', async () => {
  test.setTimeout(120_000);
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'quiet-notes', { description: 'A local skill that starts out disabled.' });

  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 1);

  // Adopt the native skill and stop its native visibility: nothing is enabled anywhere now.
  const row = skillRow(page, 'quiet-notes');
  await row.getByRole('button', { name: /DSH · quiet-notes：原位可见，点击停用并纳入管理/ }).click();
  const stopConfirm = page.getByRole('alertdialog', { name: /停用 DSH 对「quiet-notes」的原位可见？/ });
  await expect(stopConfirm).toBeVisible();
  await stopConfirm.getByRole('button', { name: '停用并纳入管理' }).click();
  await expect(stopConfirm).toBeHidden();

  // The global shelf holds nothing; 查看全部技能 opens the picker for every collected skill instead.
  await expect(skillRow(page, 'quiet-notes')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '全局还没有启用任何技能' })).toBeVisible();
  await page.locator('.empty-state').getByRole('button', { name: '查看全部技能' }).click();
  const picker = page.getByRole('dialog', { name: '从全部技能启用' });
  await expect(picker).toBeVisible();
  await expect(picker.locator('.shelf-picker__item').filter({ hasText: 'quiet-notes' })).toBeVisible();
  await picker.getByRole('button', { name: '关闭对话框' }).click();
  await expect(picker).toBeHidden();

  // The 全部 tab still lists disabled skills with their scopes, without bookmarks; they can be selected or removed there.
  await selectScope(page, '全部');
  await expect(page.locator('.scope-switch__item[aria-pressed="true"]')).toContainText('全部');
  const allRow = skillRow(page, 'quiet-notes');
  await expect(allRow).toBeVisible();
  await expect(allRow).toContainText('启用范围：未启用');
  await expect(allRow.locator('.skill-row__bookmarks')).toHaveCount(0);
  await expect(allRow.getByRole('checkbox', { name: '选择「quiet-notes」' })).toBeVisible();
  await expect(allRow.getByRole('button', { name: '移除「quiet-notes」' })).toBeVisible();

  // Enabling happens in the detail matrix.
  await allRow.locator('.skill-row__main').click();
  const inspector = page.getByRole('complementary', { name: /quiet-notes.*详情/ });
  await expect(inspector).toBeVisible();
  await inspector
    .locator('table.matrix')
    .getByRole('button', { name: /Claude Code · 全局：未启用。点击启用/ })
    .click();
  await expect(allRow).toContainText('启用范围：全局');

  // The skill now sits on the global shelf as well.
  await selectScope(page, '全局');
  await expect(skillRow(page, 'quiet-notes')).toBeVisible();
  expect(session.errors).toEqual([]);
});
