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
import { writeSkill } from '../helpers/fixtures';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('workspace skills stay in their workspace shelf, borrow global skills explicitly, and remove cleanly', async () => {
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
  const alphaSkill = await writeSkill(path.join(alpha, '.claude', 'skills'), 'project-skill', {
    description: 'Only belongs to the alpha project.',
  });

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

  // The workspace shelf only shows project-owned skills; the skill directory is untouched.
  await waitForInventory(page, 1);
  await expect(skillRow(page, 'project-skill')).toBeVisible();
  await expect(skillRow(page, 'quiet-notes')).toHaveCount(0);
  expect((await fs.lstat(alphaSkill)).isSymbolicLink()).toBe(false);

  let alphaWorkspaceId = '';
  await expect
    .poll(async () => {
      alphaWorkspaceId = (await readSnapshot(page)).workspaces.find((item) => item.name === '阿尔法计划')?.id ?? '';
      return alphaWorkspaceId;
    })
    .not.toBe('');
  const snapshotWithAlpha = await readSnapshot(page);
  const projectView = snapshotWithAlpha.skills.find((item) => item.name === 'project-skill')!;
  expect(projectView.ownerScope).toBe(alphaWorkspaceId);
  expect(snapshotWithAlpha.skills.some((item) => item.name === 'project-skill' && item.ownerScope === 'global')).toBe(
    false,
  );

  // Enabling for another Agent writes a project-level link to the in-place skill.
  const projectRow = skillRow(page, 'project-skill');
  await expect(
    projectRow.getByRole('button', { name: /Claude · project-skill：原生可见/ }),
  ).toBeVisible();
  await projectRow.getByRole('button', { name: /Codex · project-skill：未启用/ }).click();
  await expect(
    projectRow.getByRole('button', { name: /Codex · project-skill：已启用并验证生效/ }),
  ).toBeVisible();
  const alphaCodexLink = path.join(alpha, '.codex', 'skills', 'project-skill');
  expect(await fs.realpath(alphaCodexLink)).toBe(await fs.realpath(alphaSkill));

  // A second workspace stays empty and isolated from the first one.
  await addWorkspace(page, beta, '贝塔实验');
  await expect(page.locator('.empty-state__title')).toContainText('贝塔实验');
  await expect(skillRow(page, 'project-skill')).toHaveCount(0);

  await selectScope(page, '阿尔法计划');
  await expect(
    skillRow(page, 'project-skill').getByRole('button', { name: /Codex · project-skill：已启用并验证生效/ }),
  ).toBeVisible();

  // The inspector keeps the full matrix and marks other scopes unavailable for a workspace skill.
  await skillRow(page, 'project-skill').locator('.skill-row__main').click();
  await expect(page.locator('.inspector-dock .inspector')).toBeVisible();
  await expect(page.locator('.insp-name')).toHaveText('project-skill');
  const columns = await page.locator('.inspector .matrix__scope-name').allTextContents();
  expect(columns).toEqual(expect.arrayContaining(['全局', '阿尔法计划', '贝塔实验']));
  await expect(page.locator('.inspector .cell--unavailable').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.inspector')).toHaveCount(0);

  // Global shelf excludes workspace skills and still enables global skills in the user-level root.
  await selectScope(page, '全局');
  await expect(skillRow(page, 'project-skill')).toHaveCount(0);
  const checklistRow = skillRow(page, 'release-checklist');
  await checklistRow.getByRole('button', { name: /Claude · release-checklist：未启用/ }).click();
  await expect(
    checklistRow.getByRole('button', { name: /Claude · release-checklist：已启用并验证生效/ }),
  ).toBeVisible();
  const homeChecklistLink = path.join(env.home, '.claude', 'skills', 'release-checklist');
  expect(await fs.realpath(homeChecklistLink)).toBe(
    await fs.realpath(path.join(env.skillsDir, 'release-checklist')),
  );

  // A workspace shows global inheritance as a notice, and borrows a global skill via the picker.
  await selectScope(page, '阿尔法计划');
  await expect(page.locator('.workspace-inherit-note')).toContainText('1 个全局启用');
  await expect(skillRow(page, 'release-checklist')).toHaveCount(0);
  await page.locator('.page-head__actions').getByRole('button', { name: /从全局书库启用/ }).click();
  const picker = page.getByRole('dialog', { name: '从全局书库启用' });
  await expect(picker).toBeVisible();
  await picker.locator('#global-shelf-picker-search').fill('quiet-notes');
  const pickerRow = picker.locator('.shelf-picker__item').filter({ hasText: 'quiet-notes' });
  await expect(pickerRow).toHaveCount(1);
  await pickerRow.getByRole('button', { name: /Claude · quiet-notes：未启用/ }).click();
  await expect(
    pickerRow.getByRole('button', { name: /Claude · quiet-notes：已启用并验证生效/ }),
  ).toBeVisible();
  await picker.getByRole('button', { name: '关闭对话框' }).click();
  await expect(picker).toBeHidden();

  const borrowedRow = skillRow(page, 'quiet-notes');
  await expect(borrowedRow).toBeVisible();
  await expect(page.locator('.tree-group', { hasText: '来自全局书库' })).toBeVisible();
  const alphaQuietLink = path.join(alpha, '.claude', 'skills', 'quiet-notes');
  expect(await fs.realpath(alphaQuietLink)).toBe(await fs.realpath(path.join(env.skillsDir, 'quiet-notes')));
  expect(
    (await readSnapshot(page)).skills.find((item) => item.name === 'quiet-notes')?.ownerScope,
  ).toBe('global');

  // The inheritance notice jumps back to the global scope.
  await page.locator('.workspace-inherit-note').getByRole('button', { name: '查看全局' }).click();
  await expect(page.locator('.scope-item', { hasText: '全局' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.display-title')).toHaveText('技能库存');
  await expect(skillRow(page, 'quiet-notes')).toHaveCount(1);

  // Removing the workspace only removes app-created links and workspace records.
  await selectScope(page, '阿尔法计划');
  const alphaScopeRow = page.locator('.scope-row').filter({ hasText: '阿尔法计划' });
  await alphaScopeRow.hover();
  await alphaScopeRow.getByRole('button', { name: '「阿尔法计划」的更多操作' }).click();
  await page.getByRole('menuitem', { name: '移除工作区…' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('原样保留在原处');
  await confirm.getByRole('button', { name: '移除工作区', exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(page.locator('.scope-item', { hasText: '阿尔法计划' })).toHaveCount(0);
  await expect(page.locator('.display-title')).toHaveText('技能库存');

  await expect(fs.lstat(alphaCodexLink)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.lstat(alphaQuietLink)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.readFile(path.join(alpha, 'notes.md'), 'utf8')).resolves.toContain('Unmanaged project notes');
  await expect(fs.readFile(path.join(alphaSkill, 'SKILL.md'), 'utf8')).resolves.toContain('project-skill');
  await expect(fs.readFile(path.join(env.skillsDir, 'quiet-notes', 'SKILL.md'), 'utf8')).resolves.toContain(
    'quiet-notes',
  );
  await expect(fs.readFile(path.join(homeChecklistLink, 'SKILL.md'), 'utf8')).resolves.toContain(
    'release-checklist',
  );

  const snapshot = await readSnapshot(page);
  expect(snapshot.workspaces.some((item) => item.name === '阿尔法计划')).toBe(false);
  expect(snapshot.workspaces.some((item) => item.name === '贝塔实验')).toBe(true);
  expect(snapshot.activations.some((item) => item.scopeKey === 'global')).toBe(true);
  expect(snapshot.skills.some((item) => item.name === 'project-skill')).toBe(false);
  expect(snapshot.skills.every((item) => item.ownerScope === 'global')).toBe(true);
  expect(session.errors).toEqual([]);
});
