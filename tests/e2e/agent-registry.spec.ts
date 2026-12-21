import path from 'node:path';
import { expect, test } from '@playwright/test';
import { createE2EEnvironment, launchApp, waitForInventory, type E2ESession } from './helpers/app';
import { agentRow, openNav } from './helpers/ui';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('agent registry starts as compact rows and expands details on demand', async () => {
  const env = await createE2EEnvironment();
  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 0);
  await openNav(page, '设置');

  const section = page.locator('section[aria-labelledby="settings-agents"]');
  const builtinList = section.locator('.agent-list').first();
  const builtinRows = builtinList.locator('.agent-row');
  await expect(builtinRows).toHaveCount(5);
  await expect(section.locator('.registry-head').first()).toContainText('已探测 3 / 5');

  const toggles = builtinList.locator('.agent-row__toggle');
  for (let index = 0; index < 5; index += 1) {
    await expect(toggles.nth(index)).toHaveAttribute('aria-expanded', 'false');
  }
  await expect(section.locator('.agent-row__details')).toHaveCount(0);
  await expect(section.getByText('物化方式')).toHaveCount(0);
  await expect(section.locator('.agent-footnote')).toContainText(/目录联接|符号链接/);
  await expect(section.locator('.agent-footnote')).toContainText('一份副本');

  const dsh = agentRow(page, section, 'DSH');
  const dshToggle = dsh.locator('.agent-row__toggle');
  await expect(dshToggle).toContainText('已探测');
  await expect(dshToggle).toContainText('已验证');
  await expect(dshToggle).toContainText('4 个目录');

  await dshToggle.click();
  await expect(dshToggle).toHaveAttribute('aria-expanded', 'true');
  const details = dsh.locator('.agent-row__details');
  await expect(details).toBeVisible();
  await expect(details).toContainText('DeepSeek Harness。');
  await expect(details).toContainText('已通过真实读取验证 Agent 的解析结果');
  await expect(details).toContainText('下一次技能目录读取或文件监听刷新时');
  await expect(details).toContainText('~/.dsh/skills');
  await expect(details).toContainText('<workspace>/.dsh/skills');

  await dshToggle.click();
  await expect(dshToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(dsh.locator('.agent-row__details')).toHaveCount(0);

  const codex = agentRow(page, section, 'Codex');
  const codexToggle = codex.locator('.agent-row__toggle');
  await expect(codexToggle).toContainText('4 个目录');
  await codexToggle.click();
  const codexDetails = codex.locator('.agent-row__details');
  await expect(codexDetails).toContainText('~/.codex/skills');
  await expect(codexDetails).toContainText('~/.agents/skills');
  await expect(codexDetails).toContainText('<workspace>/.codex/skills');
  await expect(codexDetails).toContainText('<workspace>/.agents/skills');
  await codexToggle.click();

  const workbuddy = agentRow(page, section, 'WorkBuddy');
  await expect(workbuddy).toHaveClass(/agent-row--undetected/);
  await expect(workbuddy.locator('.agent-row__toggle')).toContainText('未探测');
  await workbuddy.locator('.agent-row__toggle').click();
  await expect(workbuddy.locator('.agent-row__details')).toContainText('暂不可启用');

  await section.getByRole('button', { name: '添加自定义 Agent' }).click();
  const dialog = page.getByRole('dialog', { name: '添加自定义 Agent' });
  await expect(dialog).toBeVisible();
  await dialog.locator('#agent-name').fill('My Agent');
  await dialog.locator('#agent-global-dir').fill(path.join(env.home, '.myagent', 'skills'));
  await dialog.locator('#agent-project-subdir').fill('.myagent/skills');
  await dialog.getByRole('button', { name: '添加 Agent' }).click();
  await expect(dialog).toBeHidden();

  const customList = section.locator('.agent-list').nth(1);
  const custom = customList.locator('.agent-row');
  await expect(custom).toHaveCount(1);
  const customToggle = custom.locator('.agent-row__toggle');
  await expect(customToggle).toContainText('My Agent');
  await expect(customToggle).toContainText('2 个目录');
  await expect(customToggle).toContainText('未验证');
  await expect(customToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(custom.getByRole('button', { name: '移除自定义 Agent My Agent' })).toBeVisible();

  await customToggle.click();
  const customDetails = custom.locator('.agent-row__details');
  await expect(customDetails).toContainText('只依据你填写的目录');
  await expect(customDetails).toContainText('.myagent/skills');
  await expect(customDetails).toContainText('新会话启动时');
  await expect(custom.getByRole('button', { name: '移除自定义 Agent My Agent' })).toBeVisible();

  expect(session.errors).toEqual([]);
});
