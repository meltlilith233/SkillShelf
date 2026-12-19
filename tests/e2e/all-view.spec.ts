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
  await row.getByRole('button', { name: /DSH · quiet-notes：原位可见，尚无激活记录/ }).click();
  const stopConfirm = page.getByRole('alertdialog', { name: /停用 DSH 对「quiet-notes」的原位可见？/ });
  await expect(stopConfirm).toBeVisible();
  await stopConfirm.getByRole('button', { name: '停用并纳入管理' }).click();
  await expect(stopConfirm).toBeHidden();

  // The global shelf holds nothing and points at the view that still has the skill.
  await expect(skillRow(page, 'quiet-notes')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '全局还没有启用任何技能' })).toBeVisible();
  await page.locator('.empty-state').getByRole('button', { name: '查看全部技能' }).click();

  // 全部 lists it with its scopes, without bookmarks, and it can be selected or removed here.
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
