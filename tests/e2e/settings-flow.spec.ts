import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  createE2EEnvironment,
  launchApp,
  readSnapshot,
  seedLocalSkill,
  waitForInventory,
  type E2ESession,
} from './helpers/app';
import { openNav, skillRow } from './helpers/ui';
import { writeSkill } from '../helpers/fixtures';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('settings persist theme, manage local discovery, and close the custom-agent loop', async () => {
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'quiet-notes', {
    description: 'Calm meeting notes that stay readable.',
  });
  const extraDir = path.join(env.root, 'extra-skills');
  await writeSkill(extraDir, 'local-extra', {
    description: 'Discovered only after its directory is registered.',
  });
  const atlasGlobal = path.join(env.root, 'atlas', 'skills');
  await fs.mkdir(atlasGlobal, { recursive: true });

  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 1);

  await openNav(page, '设置');
  await expect(page.locator('.app-main .display-title')).toHaveText('设置');
  await expect(page.locator('#settings-appearance')).toBeVisible();

  // Theme is applied immediately and survives a renderer reload.
  await page.locator('.segmented__item', { hasText: '深色' }).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  await expect.poll(async () => (await readSnapshot(page)).settings.theme).toBe('dark');

  await page.reload();
  await page.waitForSelector('.app-shell');
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  await expect.poll(async () => (await readSnapshot(page)).settings.theme).toBe('dark');

  await openNav(page, '设置');
  await page.locator('.segmented__item', { hasText: '浅色' }).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  await expect.poll(async () => (await readSnapshot(page)).settings.theme).toBe('light');

  // Background refresh starts off and can be enabled explicitly.
  await expect(page.locator('#setting-interval')).toHaveValue('0');
  await expect(page.locator('#setting-interval option:checked')).toHaveText('关闭（仅手动刷新）');
  await page.locator('#setting-interval').selectOption('60');
  await expect.poll(async () => (await readSnapshot(page)).settings.refreshIntervalMinutes).toBe(60);
  await page.locator('#setting-tray').click();
  await expect.poll(async () => (await readSnapshot(page)).settings.closeToTray).toBe(false);
  await expect(page.locator('#setting-tray')).toBeEnabled();
  await page.locator('#setting-tray').click();
  await expect.poll(async () => (await readSnapshot(page)).settings.closeToTray).toBe(true);

  // Registering a local discovery directory makes its skill appear without import.
  await page.locator('#settings-local').scrollIntoViewIfNeeded();
  await page.locator('#new-local-dir').fill(extraDir);
  await page.locator('.dir-add button[type="submit"]').click();
  const extraDirRow = page.locator('.dir-row').filter({ hasText: 'extra-skills' });
  await expect(extraDirRow).toBeVisible();
  await expect.poll(async () => (await readSnapshot(page)).skills.some((skill) => skill.name === 'local-extra')).toBe(
    true,
  );
  await expect
    .poll(async () => (await readSnapshot(page)).localDirs.some((dir) => dir.path === (extraDir as string)))
    .toBe(true);

  // Removing a discovery directory never deletes local files or the skill source.
  await extraDirRow.getByRole('button', { name: /移除/ }).click();
  const removeDirDialog = page.getByRole('alertdialog');
  await expect(removeDirDialog).toContainText('不会删除目录');
  await removeDirDialog.getByRole('button', { name: '移除目录', exact: true }).click();
  await expect(removeDirDialog).toBeHidden();
  await expect(extraDirRow).toHaveCount(0);
  await expect.poll(async () => (await readSnapshot(page)).skills.some((skill) => skill.name === 'local-extra')).toBe(
    false,
  );
  await expect(fs.readFile(path.join(extraDir, 'local-extra', 'SKILL.md'), 'utf8')).resolves.toContain(
    'local-extra',
  );

  // Add a custom Agent from Settings with inline validation before submitting.
  await page.locator('#settings-agents').scrollIntoViewIfNeeded();
  await page.getByRole('button', { name: '添加自定义 Agent' }).click();
  const agentDialog = page.getByRole('dialog', { name: '添加自定义 Agent' });
  await expect(agentDialog).toBeVisible();
  await agentDialog.getByRole('button', { name: '添加 Agent', exact: true }).click();
  await expect(agentDialog.locator('.field__error')).toHaveCount(3);
  await agentDialog.locator('#agent-name').fill('Atlas');
  await agentDialog.locator('#agent-global-dir').fill(atlasGlobal);
  await agentDialog.locator('#agent-project-subdir').fill('.atlas/skills');
  await agentDialog.locator('#agent-effective-when').fill('新会话启动时');
  await agentDialog.getByRole('button', { name: '添加 Agent', exact: true }).click();
  await expect(agentDialog).toBeHidden();

  const atlasRow = page.locator('.agent-row').filter({ hasText: 'Atlas' });
  await expect(atlasRow).toBeVisible();
  await expect(atlasRow).toContainText('未验证');
  const atlasId = (await readSnapshot(page)).agents.find((agent) => agent.name === 'Atlas')?.id ?? '';
  expect(atlasId).not.toBe('');

  // The custom Agent appears as a bookmark, activates for real, and shows up in the matrix.
  await openNav(page, '技能库');
  await waitForInventory(page, 1);
  const quietRow = skillRow(page, 'quiet-notes');
  await quietRow.getByRole('button', { name: /Atlas · quiet-notes：未启用/ }).click();
  await expect(quietRow.getByRole('button', { name: /Atlas · quiet-notes：已启用并验证生效/ })).toBeVisible();
  const atlasLink = path.join(atlasGlobal, 'quiet-notes');
  expect(await fs.realpath(atlasLink)).toBe(await fs.realpath(path.join(env.skillsDir, 'quiet-notes')));

  await quietRow.locator('.skill-row__main').click();
  const inspector = page.locator('.inspector-dock .inspector');
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText('Atlas');
  await expect(inspector).not.toContainText('未验证');
  const atlasCell = inspector.getByRole('button', {
    name: /Atlas · 全局：已启用，已验证生效。点击停用/,
  });
  await expect(atlasCell).toBeVisible();
  await expect(inspector.locator('.matrix-help')).toHaveCount(0);
  await inspector.getByRole('button', { name: '图例与说明' }).click();
  const matrixHelp = inspector.locator('.matrix-help');
  await expect(matrixHelp).toBeVisible();
  await expect(matrixHelp).toContainText('Atlas');
  await expect(matrixHelp).toContainText('新会话启动时');
  await page.keyboard.press('Escape');
  await expect(page.locator('.inspector')).toHaveCount(0);

  // Removing the custom Agent cleans its app-created projection but keeps Home.
  await openNav(page, '设置');
  await page.locator('#settings-agents').scrollIntoViewIfNeeded();
  await page.getByRole('button', { name: '移除自定义 Agent Atlas' }).click();
  const removeAgentDialog = page.getByRole('alertdialog');
  await expect(removeAgentDialog).toContainText('不会删除技能本体');
  await removeAgentDialog.getByRole('button', { name: '移除 Agent', exact: true }).click();
  await expect(removeAgentDialog).toBeHidden();
  await expect(page.locator('.agent-row').filter({ hasText: 'Atlas' })).toHaveCount(0);
  await expect(fs.lstat(atlasLink)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.readFile(path.join(env.skillsDir, 'quiet-notes', 'SKILL.md'), 'utf8')).resolves.toContain(
    'quiet-notes',
  );

  const after = await readSnapshot(page);
  expect(after.agents.some((agent) => agent.id === atlasId)).toBe(false);
  expect(after.activations.some((activation) => activation.agentId === atlasId)).toBe(false);
  expect(session.errors).toEqual([]);
});
