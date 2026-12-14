import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { createE2EEnvironment, launchApp, seedLocalSkill, type E2ESession } from './helpers/app';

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
  // The receipt states the actual location written and the declared effective time.
  const receipt = page.locator('[data-sonner-toast]').last();
  await expect(receipt).toContainText('~/.claude/skills/quiet-notes');
  await expect(receipt).toContainText('生效：新会话启动时');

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
