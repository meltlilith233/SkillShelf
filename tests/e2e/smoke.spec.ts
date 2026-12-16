import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { createE2EEnvironment, launchApp, seedLocalSkill, waitForInventory, type E2ESession } from './helpers/app';
import { addWorkspace, skillRow } from './helpers/ui';
import { writeSkill } from '../helpers/fixtures';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('first run shows the real local inventory and enables a skill in one step', async () => {
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'quiet-notes', {
    description: 'Calm meeting notes for the first run.',
    files: { 'references/guide.md': '# Guide\n\nKeep it short.\n' },
  });
  session = await launchApp(env);
  const { page } = session;
  await page.waitForSelector('.app-shell');
  await expect(page.getByRole('heading', { name: '技能库存' })).toBeVisible();
  await expect(page.getByText('quiet-notes', { exact: true })).toBeVisible();
  await expect(page.locator('.result-count')).toHaveText('共 1 个技能');

  const bookmark = page.getByRole('button', { name: /Claude · quiet-notes：未启用/ });
  await expect(bookmark).toBeVisible();
  await bookmark.click();
  await expect(page.getByRole('button', { name: /Claude · quiet-notes：已启用并验证生效/ })).toBeVisible();
  await expect(page.getByText(/已为 Claude Code 在全局启用/)).toBeVisible();
  // The toast states the actual location written and the declared effective time.
  const toast = page.locator('[data-sonner-toast]').filter({ hasText: '已为 Claude Code 在全局启用' });
  await expect(toast).toContainText('~/.claude/skills/quiet-notes');
  await expect(toast).toContainText('生效：新会话启动时');

  // The link must really exist on disk between the isolated home and the managed Home.
  const target = path.join(env.home, '.claude', 'skills', 'quiet-notes');
  const stat = await fs.lstat(target);
  expect(stat.isSymbolicLink()).toBe(true);
  expect(await fs.realpath(target)).toBe(path.join(env.skillsDir, 'quiet-notes'));
  expect(await fs.readFile(path.join(env.skillsDir, 'quiet-notes', 'SKILL.md'), 'utf8')).toContain('quiet-notes');

  // Undo from the toast reverses both the UI relation and the real link.
  await page.getByRole('button', { name: '撤销' }).click();
  await expect(page.getByRole('button', { name: /Claude · quiet-notes：未启用/ })).toBeVisible();
  await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });

  // Selecting the row opens the adaptive inspector with its activation matrix.
  await page.locator('.skill-row__main').click();
  await expect(page.getByRole('complementary', { name: /quiet-notes.*检查器/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /quiet-notes/ })).toBeVisible();
  expect(session.errors).toEqual([]);
});

test('explains a same-name skill that takes precedence in plain language', async () => {
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'get-me', { description: 'A local copy of the get-me skill.' });
  await writeSkill(path.join(env.home, '.dsh', 'skills'), 'get-me', {
    description: 'An existing copy that DSH reads first.',
  });
  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 1);

  await expect(skillRow(page, 'get-me').locator('.skill-row__flags')).toContainText('DSH 的同名技能会先被读取');
  await skillRow(page, 'get-me').locator('.skill-row__main').click();
  const attention = page.locator('.inspector-dock .attention');
  await expect(attention).toContainText('DSH · 全局：DSH 自己的 get-me 会先被读取');
  await expect(attention).toContainText('~/.dsh/skills/get-me');
  await expect(attention).toContainText('SkillShelf 里的 get-me');
  await expect(attention).toContainText('改名或移走');
  await expect(attention.getByRole('button', { name: '打开要移走的 get-me 文件夹' })).toBeVisible();
  await expect(attention.getByRole('button', { name: '打开 SkillShelf 里的 get-me 文件夹' })).toBeVisible();
  await expect(page.locator('.inspector')).not.toContainText('更高优先级');
  await expect(page.locator('.inspector')).not.toContainText('这份');
  await expect(page.locator('.inspector')).not.toContainText('那份');

  // Removing the DSH copy outside the app and rechecking updates the panel.
  const shadowingCopy = path.join(env.home, '.dsh', 'skills', 'get-me');
  await fs.rename(shadowingCopy, `${shadowingCopy}.moved`);
  await attention.getByRole('button', { name: '重新检查' }).click();
  await expect(page.locator('.inspector-dock .attention')).toHaveCount(0);
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: '现在没有阻塞了' })).toBeVisible();
  expect(session.errors).toEqual([]);
});

test('shows an Agent-owned same-name project copy as a usable built-in copy', async () => {
  const env = await createE2EEnvironment();
  const project = path.join(env.root, 'project-copies');
  await writeSkill(path.join(project, '.agents', 'skills'), 'acestep', {
    description: 'Shared project copy.',
  });
  await writeSkill(path.join(project, '.claude', 'skills'), 'acestep', {
    description: 'Claude project copy.',
  });
  await writeSkill(path.join(project, '.agents', 'skills'), 'shared-only', {
    description: 'Only in the shared project root.',
  });
  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 0);
  await addWorkspace(page, project, 'OpenMontage');
  await waitForInventory(page, 2);

  const row = skillRow(page, 'acestep');
  await expect(row).toBeVisible();
  await expect(row.locator('.row-flag')).toHaveCount(0);
  await expect(page.locator('.inventory-foot')).toContainText('共 2 个技能 · 一切安静');

  const claudeBookmark = row.getByRole('button', {
    name: /Claude · acestep：Claude 自带同名技能，可直接使用/,
  });
  await expect(claudeBookmark).toBeVisible();
  await expect(claudeBookmark).toContainText('自带');
  await expect(row.getByRole('button', { name: /DSH · acestep：原生可见/ })).toBeVisible();
  await expect(row.getByRole('button', { name: /Codex · acestep：未启用/ })).toBeVisible();

  // Clicking the bookmark explains the built-in copy in the inspector without a warning.
  await claudeBookmark.click();
  await expect(page.getByRole('complementary', { name: /acestep.*检查器/ })).toBeVisible();
  await expect(page.locator('.inspector')).not.toContainText('需要留意');
  await expect(page.locator('.inspector')).toContainText('2 个可用');
  const claudeCell = page.locator('.inspector .matrix__cell button[aria-label*="读取项目自带副本"]');
  await expect(claudeCell).toBeVisible();
  await claudeCell.click();
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: '读取项目自带副本' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.inspector')).toHaveCount(0);

  // A skill that exists only in the shared root stays off for Claude and enables through a real link.
  const onlyRow = skillRow(page, 'shared-only');
  await onlyRow.getByRole('button', { name: /Claude · shared-only：未启用/ }).click();
  await expect(
    onlyRow.getByRole('button', { name: /Claude · shared-only：已启用并验证生效/ }),
  ).toBeVisible();
  const link = path.join(project, '.claude', 'skills', 'shared-only');
  expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
  expect(session.errors).toEqual([]);
});
