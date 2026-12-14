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
import { addWorkspace, selectScope, skillRow } from './helpers/ui';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('workspace scope activates only its project, inherits global, and removes only its own projection', async () => {
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'quiet-notes', {
    description: 'Calm meeting notes that stay readable.',
  });
  await seedLocalSkill(env, 'release-checklist', {
    description: 'A short checklist before every release.',
  });

  const alpha = path.join(env.root, 'project-alpha');
  const beta = path.join(env.root, 'project-beta');
  await fs.mkdir(alpha, { recursive: true });
  await fs.mkdir(beta, { recursive: true });
  await fs.writeFile(path.join(alpha, 'notes.md'), 'Unmanaged project notes.\n', 'utf8');
  await fs.writeFile(path.join(beta, 'readme.md'), 'Unmanaged beta file.\n', 'utf8');

  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 2);
  await expect(page.locator('.display-title')).toHaveText('技能库存');

  // Adding a workspace validates first, then switches directly into its scope.
  await page.locator('.scope-add').click();
  const dialog = page.getByRole('dialog', { name: '添加工作区' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '添加工作区', exact: true }).click();
  await expect(dialog.locator('.inline-error')).toContainText('请填写');
  await dialog.locator('#workspace-path').fill(alpha);
  await dialog.locator('#workspace-name').fill('阿尔法计划');
  await dialog.getByRole('button', { name: '添加工作区', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.display-title')).toHaveText('阿尔法计划');
  await waitForInventory(page, 2);

  let alphaId = '';
  await expect
    .poll(async () => {
      alphaId = (await readSnapshot(page)).workspaces.find((item) => item.name === '阿尔法计划')?.id ?? '';
      return alphaId;
    })
    .not.toBe('');
  expect(alphaId).not.toBe('');

  const quietRow = skillRow(page, 'quiet-notes');
  await quietRow.getByRole('button', { name: /Claude · quiet-notes：未启用/ }).click();
  await expect(quietRow.getByRole('button', { name: /Claude · quiet-notes：已启用并验证生效/ })).toBeVisible();

  const alphaQuietLink = path.join(alpha, '.claude', 'skills', 'quiet-notes');
  const betaQuietLink = path.join(beta, '.claude', 'skills', 'quiet-notes');
  const homeQuietLink = path.join(env.home, '.claude', 'skills', 'quiet-notes');
  expect((await fs.lstat(alphaQuietLink)).isSymbolicLink()).toBe(true);
  expect(await fs.realpath(alphaQuietLink)).toBe(await fs.realpath(path.join(env.skillsDir, 'quiet-notes')));
  await expect(fs.lstat(betaQuietLink)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.lstat(homeQuietLink)).rejects.toMatchObject({ code: 'ENOENT' });

  // A second workspace is isolated from the first one's activation.
  await addWorkspace(page, beta, '贝塔实验');
  await waitForInventory(page, 2);
  await expect(
    skillRow(page, 'quiet-notes').getByRole('button', { name: /Claude · quiet-notes：未启用/ }),
  ).toBeVisible();
  await expect(fs.lstat(betaQuietLink)).rejects.toMatchObject({ code: 'ENOENT' });

  await selectScope(page, '阿尔法计划');
  await expect(
    skillRow(page, 'quiet-notes').getByRole('button', { name: /Claude · quiet-notes：已启用并验证生效/ }),
  ).toBeVisible();

  // The inspector shows the real matrix with both workspace columns.
  await skillRow(page, 'quiet-notes').locator('.skill-row__main').click();
  await expect(page.locator('.inspector-dock .inspector')).toBeVisible();
  await expect(page.locator('.insp-name')).toHaveText('quiet-notes');
  const columns = await page.locator('.inspector .matrix__scope-name').allTextContents();
  expect(columns).toEqual(expect.arrayContaining(['全局', '阿尔法计划', '贝塔实验']));
  await expect(
    page.locator('.inspector .cell[aria-label^="Claude Code · 阿尔法计划："]'),
  ).toHaveAttribute('aria-label', /已启用，已验证生效/);
  await page.keyboard.press('Escape');
  await expect(page.locator('.inspector')).toHaveCount(0);

  // Enabling in Global writes the user-level root, not a workspace root.
  await selectScope(page, '全局');
  const checklistRow = skillRow(page, 'release-checklist');
  await checklistRow.getByRole('button', { name: /Claude · release-checklist：未启用/ }).click();
  await expect(
    checklistRow.getByRole('button', { name: /Claude · release-checklist：已启用并验证生效/ }),
  ).toBeVisible();
  const homeChecklistLink = path.join(env.home, '.claude', 'skills', 'release-checklist');
  expect(await fs.realpath(homeChecklistLink)).toBe(
    await fs.realpath(path.join(env.skillsDir, 'release-checklist')),
  );

  // In a workspace the global relation is shown as inherited and jumps to Global.
  await selectScope(page, '阿尔法计划');
  const inherited = skillRow(page, 'release-checklist').getByRole('button', {
    name: /Claude · release-checklist：继承全局启用/,
  });
  await expect(inherited).toBeVisible();
  await expect(inherited).not.toHaveAttribute('aria-pressed');
  await inherited.click();
  await expect(page.locator('.scope-item', { hasText: '全局' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.display-title')).toHaveText('技能库存');

  await selectScope(page, '阿尔法计划');
  const alphaScopeRow = page.locator('.scope-row').filter({ hasText: '阿尔法计划' });
  await alphaScopeRow.hover();
  await alphaScopeRow.getByRole('button', { name: '「阿尔法计划」的更多操作' }).click();
  await page.getByRole('menuitem', { name: '移除工作区…' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('不会删除技能本体');
  await expect(confirm).toContainText('不会触碰未纳管文件');
  await confirm.getByRole('button', { name: '移除工作区', exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(page.locator('.scope-item', { hasText: '阿尔法计划' })).toHaveCount(0);
  await expect(page.locator('.display-title')).toHaveText('技能库存');

  // Only the app-created workspace projection disappears; Home, global link,
  // and unmanaged files in the project all stay.
  await expect(fs.lstat(alphaQuietLink)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.readFile(path.join(alpha, 'notes.md'), 'utf8')).resolves.toContain('Unmanaged project notes');
  await expect(fs.readFile(path.join(env.skillsDir, 'quiet-notes', 'SKILL.md'), 'utf8')).resolves.toContain(
    'quiet-notes',
  );
  await expect(fs.readFile(path.join(homeChecklistLink, 'SKILL.md'), 'utf8')).resolves.toContain(
    'release-checklist',
  );

  const snapshot = await readSnapshot(page);
  expect(snapshot.workspaces.some((item) => item.name === '阿尔法计划')).toBe(false);
  expect(snapshot.workspaces.some((item) => item.name === '贝塔实验')).toBe(true);
  expect(snapshot.activations.some((item) => item.scopeKey === alphaId)).toBe(false);
  expect(
    snapshot.activations.some(
      (item) => item.skillId === snapshot.skills.find((skill) => skill.name === 'release-checklist')?.id &&
        item.scopeKey === 'global',
    ),
  ).toBe(true);
  expect(session.errors).toEqual([]);
});
