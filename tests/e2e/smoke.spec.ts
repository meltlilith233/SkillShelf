import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { createE2EEnvironment, launchApp, readSnapshot, seedLocalSkill, waitForInventory, type E2ESession } from './helpers/app';
import { addWorkspace, openNav, selectScope, skillRow } from './helpers/ui';
import { writeSkill } from '../helpers/fixtures';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('first run shows one inventory and enables one Agent in one click, with undo', async () => {
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'quiet-notes', {
    description: 'Calm meeting notes for the first run.',
    files: { 'references/guide.md': '# Guide\n\nKeep it short.\n' },
  });
  session = await launchApp(env);
  const { page } = session;
  await page.waitForSelector('.app-shell');
  await waitForInventory(page, 1);
  await expect(page.getByRole('heading', { name: '技能库', exact: true })).toBeVisible();
  await expect(page.locator('.scope-switch__item[aria-pressed="true"]')).toContainText('全局');
  const row = skillRow(page, 'quiet-notes');
  await expect(row).toContainText('原位');
  await expect(page.locator('.result-count')).toHaveText('共 1 个技能');

  // Everything stays in place: no link or copy exists before the user acts.
  const original = path.join(env.skillsDir, 'quiet-notes');
  expect((await fs.lstat(original)).isDirectory()).toBe(true);
  const target = path.join(env.home, '.claude', 'skills', 'quiet-notes');
  await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });

  const bookmark = row.getByRole('button', { name: /Claude · quiet-notes：未启用。点击在「全局」启用/ });
  await expect(bookmark).toBeVisible();
  await expect(row.getByRole('button', { name: /DSH · quiet-notes：原位可见，点击停用并纳入管理/ })).toBeVisible();
  await bookmark.click();
  await expect(row.getByRole('button', { name: /Claude · quiet-notes：已启用并验证生效。点击停用/ })).toBeVisible();
  const toast = page.locator('[data-sonner-toast]').filter({ hasText: '已为 Claude Code 在全局启用「quiet-notes」' });
  await expect(toast).toContainText('~/.claude/skills/quiet-notes');
  const stat = await fs.lstat(target);
  expect(stat.isSymbolicLink()).toBe(true);
  expect(await fs.realpath(target)).toBe(await fs.realpath(original));

  await toast.getByRole('button', { name: '撤销' }).click();
  await expect(row.getByRole('button', { name: /Claude · quiet-notes：未启用。点击在「全局」启用/ })).toBeVisible();
  await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });

  await row.locator('.skill-row__main').click();
  await expect(page.getByRole('complementary', { name: /quiet-notes.*详情/ })).toBeVisible();
  expect(session.errors).toEqual([]);
});

test('removes a local skill into the recycle bin, restores it, and can delete it permanently', async () => {
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'no-longer-needed', { description: 'An unwanted local skill.' });
  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 1);
  const original = path.join(env.skillsDir, 'no-longer-needed');
  let row = skillRow(page, 'no-longer-needed');

  await row.getByRole('button', { name: '移除「no-longer-needed」' }).click();
  const confirm = page.getByRole('alertdialog', { name: /从技能库移除「no-longer-needed」/ });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '移除', exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(skillRow(page, 'no-longer-needed')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '技能库还空着' })).toBeVisible();
  expect((await fs.lstat(original).catch(() => null))).toBeNull();

  // The trash entry survives a reload and the removed directory is not rediscovered.
  await page.reload();
  await waitForInventory(page, 0);
  await expect(skillRow(page, 'no-longer-needed')).toHaveCount(0);
  await openNav(page, '回收站');
  const trashCard = page.locator('.trash-card').filter({ hasText: 'no-longer-needed' });
  await expect(trashCard).toBeVisible();
  await expect(trashCard).toContainText('~/.agents/skills/no-longer-needed');

  await trashCard.getByRole('button', { name: '恢复「no-longer-needed」' }).click();
  await expect(trashCard).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '回收站是空的' })).toBeVisible();
  expect((await fs.lstat(original)).isDirectory()).toBe(true);
  await openNav(page, '技能库');
  await waitForInventory(page, 1);
  row = skillRow(page, 'no-longer-needed');
  await expect(row).toBeVisible();

  // Remove again, then permanently delete from the recycle bin.
  await row.getByRole('button', { name: '移除「no-longer-needed」' }).click();
  await page
    .getByRole('alertdialog', { name: /从技能库移除「no-longer-needed」/ })
    .getByRole('button', { name: '移除', exact: true })
    .click();
  await expect(skillRow(page, 'no-longer-needed')).toHaveCount(0);
  await openNav(page, '回收站');
  await expect(trashCard).toBeVisible();
  await trashCard.getByRole('button', { name: '彻底删除「no-longer-needed」' }).click();
  const deleteConfirm = page.getByRole('alertdialog', { name: '彻底删除「no-longer-needed」？' });
  await expect(deleteConfirm).toBeVisible();
  await deleteConfirm.getByRole('button', { name: '彻底删除', exact: true }).click();
  await expect(deleteConfirm).toBeHidden();
  await expect(trashCard).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '回收站是空的' })).toBeVisible();
  expect((await fs.lstat(original).catch(() => null))).toBeNull();
  expect(session.errors).toEqual([]);
});

test('enables an in-place workspace skill in global scope by adopting it into the managed library first', async () => {
  const env = await createE2EEnvironment();
  const project = path.join(env.root, 'project-film');
  const original = await writeSkill(path.join(project, '.claude', 'skills'), 'film-review', {
    description: 'Workspace-native skill.',
  });
  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 0);
  await addWorkspace(page, project, 'Film');
  await waitForInventory(page, 1);

  const row = skillRow(page, 'film-review');
  await expect(row).toContainText('原位');
  // Claude reads the project skill natively; other Agents see it as disabled.
  await expect(row.getByRole('button', { name: /Claude · film-review：原位可见，点击停用并纳入管理/ })).toBeVisible();
  await expect(row.getByRole('button', { name: /Codex · film-review：未启用。点击在「Film」启用/ })).toBeVisible();

  // Open details: the matrix lists one column per scope; the global Claude cell asks to adopt first.
  await row.locator('.skill-row__main').click();
  const inspector = page.getByRole('complementary', { name: /film-review.*详情/ });
  await expect(inspector).toBeVisible();
  const matrix = inspector.locator('table.matrix');
  await expect(matrix.locator('th.matrix__scope')).toHaveCount(2);
  await expect(matrix.locator('th.matrix__scope').nth(0)).toContainText('全局');
  await expect(matrix.locator('th.matrix__scope').nth(1)).toContainText('Film');
  const claudeGlobalCell = matrix.getByRole('button', { name: /Claude Code · 全局：未启用。点击启用/ });
  await claudeGlobalCell.click();

  const confirm = page.getByRole('alertdialog', { name: /在「全局」启用前先纳入管理「film-review」/ });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '纳入管理并启用' }).click();
  await expect(confirm).toBeHidden();

  // The Home moved from the project root into the managed workspace library.
  await expect(fs.lstat(original)).rejects.toMatchObject({ code: 'ENOENT' });
  const workspaceId = (await readSnapshot(page)).workspaces[0]!.id;
  const managedHome = path.join(env.data, 'library', 'workspaces', workspaceId, 'film-review');
  expect((await fs.lstat(managedHome)).isDirectory()).toBe(true);
  const globalLink = path.join(env.home, '.claude', 'skills', 'film-review');
  expect((await fs.lstat(globalLink)).isSymbolicLink()).toBe(true);
  expect(await fs.realpath(globalLink)).toBe(await fs.realpath(managedHome));
  // Film no longer lists it; the skill now appears on the global shelf where it is enabled.
  await expect(skillRow(page, 'film-review')).toHaveCount(0);
  await expect(page.locator('.workspace-inherit-note')).toContainText('另有 1 个全局启用的技能对所有工作区生效');
  await selectScope(page, '全局');
  await waitForInventory(page, 1);
  const globalRow = skillRow(page, 'film-review');
  await expect(globalRow).toContainText('受管');
  await expect(
    globalRow.getByRole('button', { name: /Claude · film-review：已启用并验证生效。点击停用/ }),
  ).toBeVisible();
  const toast = page.locator('[data-sonner-toast]').filter({
    hasText: '已将「film-review」纳入管理；Claude Code 已在「全局」启用',
  });
  await expect(toast).toContainText('本体');
  await expect(toast).toContainText(/library[\\/]workspaces/);
  expect(session.errors).toEqual([]);
});
