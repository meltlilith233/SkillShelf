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
import { addWorkspace, openNav, selectScope, skillRow } from './helpers/ui';
import { writeSkill } from '../helpers/fixtures';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('keeps workspace skills on their shelf, enables other scopes through confirmations, and removes local skills into the recycle bin', async () => {
  test.setTimeout(120_000);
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
  await expect(page.locator('.display-title')).toHaveText('技能库');
  await expect(page.locator('.scope-switch__item[aria-pressed="true"]')).toContainText('全局');

  // Adding a workspace validates first, then switches directly into its scope.
  await page.locator('.page-head__actions').getByRole('button', { name: '添加工作区' }).click();
  const dialog = page.getByRole('dialog', { name: '添加工作区' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '添加工作区', exact: true }).click();
  await expect(dialog.locator('.inline-error')).toContainText('请填写');
  await dialog.locator('#workspace-path').fill(alpha);
  await dialog.locator('#workspace-name').fill('阿尔法计划');
  await dialog.getByRole('button', { name: '添加工作区', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.scope-switch__item[aria-pressed="true"]')).toContainText('阿尔法计划');

  // The workspace shelf only shows its own in-place skill; the project directory is untouched.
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
  expect(projectView.placement).toBe('in-place');
  expect(snapshotWithAlpha.skills.find((item) => item.name === 'quiet-notes')?.ownerScope).toBe('global');

  // Enabling for Codex inside its owning workspace writes a workspace link to the in-place skill.
  const projectRow = skillRow(page, 'project-skill');
  await expect(
    projectRow.getByRole('button', { name: /Claude · project-skill：原位可见，点击停用并纳入管理/ }),
  ).toBeVisible();
  await projectRow.getByRole('button', { name: /Codex · project-skill：未启用。点击在「阿尔法计划」启用/ }).click();
  await expect(
    projectRow.getByRole('button', { name: /Codex · project-skill：已启用并验证生效。点击停用/ }),
  ).toBeVisible();
  const alphaProjectCodexLink = path.join(alpha, '.codex', 'skills', 'project-skill');
  expect(await fs.realpath(alphaProjectCodexLink)).toBe(await fs.realpath(alphaSkill));

  // A second workspace stays empty and isolated from the first one.
  await addWorkspace(page, beta, '贝塔实验');
  await waitForInventory(page, 0);
  await expect(page.locator('.empty-state__title')).toContainText('贝塔实验');
  await expect(skillRow(page, 'project-skill')).toHaveCount(0);

  await selectScope(page, '阿尔法计划');
  await waitForInventory(page, 1);
  await expect(
    skillRow(page, 'project-skill').getByRole('button', { name: /Codex · project-skill：已启用并验证生效。点击停用/ }),
  ).toBeVisible();

  // The inspector keeps the full matrix across scopes and reports workspace ownership.
  await skillRow(page, 'project-skill').locator('.skill-row__main').click();
  const inspector = page.locator('.inspector-dock .inspector');
  await expect(inspector).toBeVisible();
  await expect(inspector.locator('.insp-name')).toHaveText('project-skill');
  await expect(inspector.locator('.insp-meta')).toContainText('工作区 · 阿尔法计划');
  const columns = await inspector.locator('.matrix__scope-name').allTextContents();
  expect(columns).toEqual(expect.arrayContaining(['全局', '阿尔法计划', '贝塔实验']));
  const matrix = inspector.locator('table.matrix');
  await expect(matrix.getByRole('button', { name: /Codex · 阿尔法计划：已启用，已验证生效。点击停用/ })).toBeVisible();
  await expect(matrix.getByRole('button', { name: /Codex · 全局：未启用。点击启用/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.inspector')).toHaveCount(0);

  // The global shelf excludes workspace-owned in-place skills and can enable global skills.
  await selectScope(page, '全局');
  await waitForInventory(page, 2);
  await expect(skillRow(page, 'project-skill')).toHaveCount(0);
  const checklistRow = skillRow(page, 'release-checklist');
  await checklistRow.getByRole('button', { name: /Claude · release-checklist：未启用。点击在「全局」启用/ }).click();
  await expect(
    checklistRow.getByRole('button', { name: /Claude · release-checklist：已启用并验证生效。点击停用/ }),
  ).toBeVisible();
  const globalChecklistLink = path.join(env.home, '.claude', 'skills', 'release-checklist');
  expect(await fs.realpath(globalChecklistLink)).toBe(
    await fs.realpath(path.join(env.skillsDir, 'release-checklist')),
  );

  // A workspace shows global inheritance as a notice and borrows another scope's skill via the all-skills picker.
  await selectScope(page, '阿尔法计划');
  await waitForInventory(page, 1);
  await expect(page.locator('.workspace-inherit-note')).toContainText('另有 1 个全局启用的技能对所有工作区生效');
  await expect(skillRow(page, 'release-checklist')).toHaveCount(0);
  await page.locator('.page-head__actions').getByRole('button', { name: '查看全部技能' }).click();
  const picker = page.getByRole('dialog', { name: '从全部技能启用' });
  await expect(picker).toBeVisible();
  await picker.locator('#all-skills-picker-search').fill('quiet-notes');
  const pickerRow = picker.locator('.shelf-picker__item').filter({ hasText: 'quiet-notes' });
  await expect(pickerRow).toHaveCount(1);
  await expect(pickerRow).toContainText('全局书库');
  await pickerRow.getByRole('button', { name: /Claude · quiet-notes：未启用。点击在「阿尔法计划」启用/ }).click();

  // First use outside the original scope asks to adopt the in-place Home into the managed library.
  const adoptConfirm = page.getByRole('alertdialog', {
    name: /在「阿尔法计划」启用前先纳入管理「quiet-notes」？/,
  });
  await expect(adoptConfirm).toBeVisible();
  await expect(adoptConfirm).toContainText('原位置不再保留真实文件夹');
  await adoptConfirm.getByRole('button', { name: '纳入管理并启用' }).click();
  await expect(adoptConfirm).toBeHidden();

  const managedQuietHome = path.join(env.data, 'library', 'local', 'quiet-notes');
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((item) => item.name === 'quiet-notes');
      const activation = snap.activations.find(
        (item) => item.skillId === skill?.id && item.agentId === 'claude-code' && item.scopeKey === alphaWorkspaceId,
      );
      return [skill?.placement, skill?.ownerScope, activation?.status ?? null];
    })
    .toEqual(['managed', 'global', 'active']);
  expect((await fs.lstat(managedQuietHome)).isDirectory()).toBe(true);
  await expect(fs.lstat(path.join(env.skillsDir, 'quiet-notes'))).rejects.toMatchObject({ code: 'ENOENT' });
  const alphaQuietLink = path.join(alpha, '.claude', 'skills', 'quiet-notes');
  expect(await fs.realpath(alphaQuietLink)).toBe(await fs.realpath(managedQuietHome));

  await expect(pickerRow.getByRole('button', { name: /Claude · quiet-notes：已启用并验证生效。点击停用/ })).toBeVisible();
  await picker.getByRole('button', { name: '关闭对话框' }).click();
  await expect(picker).toBeHidden();

  // The borrowed skill now appears on the workspace shelf while retaining its global ownership.
  await waitForInventory(page, 2);
  const quietRow = skillRow(page, 'quiet-notes');
  await expect(quietRow).toBeVisible();
  await expect(quietRow).toContainText('受管');
  await expect(page.locator('.tree-group').filter({ hasText: '本地' })).toBeVisible();
  await expect(page.locator('.workspace-inherit-note')).toContainText('另有 1 个全局启用的技能对所有工作区生效');
  expect((await readSnapshot(page)).skills.find((item) => item.name === 'quiet-notes')?.ownerScope).toBe('global');

  // The inheritance notice jumps back to the global scope, which lists its globally enabled skill.
  await page.locator('.workspace-inherit-note').getByRole('button', { name: '查看全局' }).click();
  await expect(page.locator('.scope-switch__item[aria-pressed="true"]')).toContainText('全局');
  await expect(page.locator('.display-title')).toHaveText('技能库');
  await waitForInventory(page, 2);
  await expect(skillRow(page, 'release-checklist')).toBeVisible();
  await expect(skillRow(page, 'quiet-notes')).toBeVisible();
  await expect(
    skillRow(page, 'quiet-notes').getByRole('button', {
      name: /DSH · quiet-notes：已启用并验证生效。点击停用/,
    }),
  ).toBeVisible();
  await expect(skillRow(page, 'project-skill')).toHaveCount(0);
  await selectScope(page, '阿尔法计划');
  await waitForInventory(page, 2);

  // Stopping Claude's native visibility of the workspace skill requires adopting it first.
  const projectBeforeAdoptStop = skillRow(page, 'project-skill');
  await projectBeforeAdoptStop
    .getByRole('button', { name: /Claude · project-skill：原位可见，点击停用并纳入管理/ })
    .click();
  const stopConfirm = page.getByRole('alertdialog', { name: /停用 Claude Code 对「project-skill」的原位可见？/ });
  await expect(stopConfirm).toBeVisible();
  await expect(stopConfirm).toContainText('原位置不再保留真实文件夹');
  await stopConfirm.getByRole('button', { name: '停用并纳入管理' }).click();
  await expect(stopConfirm).toBeHidden();

  const managedProjectHome = path.join(env.data, 'library', 'workspaces', alphaWorkspaceId, 'project-skill');
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((item) => item.name === 'project-skill');
      const activation = snap.activations.find(
        (item) => item.skillId === skill?.id && item.agentId === 'codex' && item.scopeKey === alphaWorkspaceId,
      );
      return [skill?.placement, skill?.ownerScope, activation?.status ?? null];
    })
    .toEqual(['managed', alphaWorkspaceId, 'active']);
  await expect(fs.lstat(alphaSkill)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await fs.lstat(managedProjectHome)).isDirectory()).toBe(true);
  expect(await fs.realpath(alphaProjectCodexLink)).toBe(await fs.realpath(managedProjectHome));
  expect(await fs.readFile(path.join(alpha, 'notes.md'), 'utf8')).toContain('Unmanaged project notes');
  const projectAfterAdoptStop = skillRow(page, 'project-skill');
  await expect(projectAfterAdoptStop).toContainText('受管');
  await expect(
    projectAfterAdoptStop.getByRole('button', { name: /Claude · project-skill：未启用。点击在「阿尔法计划」启用/ }),
  ).toBeVisible();

  // Removing a local skill moves its managed directory into the recycle bin and cleans up its links.
  await selectScope(page, '全部');
  await waitForInventory(page, 3);
  const quietInAll = skillRow(page, 'quiet-notes');
  await expect(quietInAll.locator('.skill-row__bookmarks')).toHaveCount(0);
  await quietInAll.getByRole('button', { name: '移除「quiet-notes」' }).click();
  const removeConfirm = page.getByRole('alertdialog', { name: /从技能库移除「quiet-notes」/ });
  await expect(removeConfirm).toBeVisible();
  await removeConfirm.getByRole('button', { name: '移除', exact: true }).click();
  await expect(removeConfirm).toBeHidden();

  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      return snap.skills.some((item) => item.name === 'quiet-notes');
    })
    .toBe(false);
  await expect(fs.lstat(managedQuietHome)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.lstat(alphaQuietLink)).rejects.toMatchObject({ code: 'ENOENT' });
  const snapshotAfterRemove = await readSnapshot(page);
  const trashEntry = snapshotAfterRemove.trash.find((entry) => entry.name === 'quiet-notes');
  expect(trashEntry).toBeTruthy();
  expect(trashEntry?.ownerScope).toBe('global');
  await expect(fs.readFile(path.join(trashEntry!.trashPath, 'SKILL.md'), 'utf8')).resolves.toContain('quiet-notes');
  expect(snapshotAfterRemove.skills.map((item) => item.name).sort()).toEqual(['project-skill', 'release-checklist']);
  await expect(fs.readFile(path.join(env.skillsDir, 'release-checklist', 'SKILL.md'), 'utf8')).resolves.toContain(
    'release-checklist',
  );
  expect(await fs.realpath(globalChecklistLink)).toBe(
    await fs.realpath(path.join(env.skillsDir, 'release-checklist')),
  );

  await expect(skillRow(page, 'release-checklist')).toBeVisible();
  await expect(skillRow(page, 'project-skill')).toBeVisible();
  await expect(skillRow(page, 'quiet-notes')).toHaveCount(0);
  await openNav(page, '回收站');
  const trashCard = page.locator('.trash-card').filter({ hasText: 'quiet-notes' });
  await expect(trashCard).toBeVisible();
  await expect(trashCard.locator('.trash-card__title')).toHaveText('quiet-notes');

  // Removing the workspace from Settings clears its scope and app-created links while keeping project files.
  await openNav(page, '设置');
  await page.locator('#settings-workspaces').scrollIntoViewIfNeeded();
  const alphaSettingsItem = page.locator('.registry-item').filter({ hasText: '阿尔法计划' });
  await expect(alphaSettingsItem).toBeVisible();
  await alphaSettingsItem.getByRole('button', { name: '移除…' }).click();
  const removeWorkspaceConfirm = page.getByRole('alertdialog', { name: /移除工作区「阿尔法计划」？/ });
  await expect(removeWorkspaceConfirm).toBeVisible();
  await expect(removeWorkspaceConfirm).toContainText('工作区级启用链接与记录');
  await expect(removeWorkspaceConfirm).toContainText('原样保留在原处');
  await removeWorkspaceConfirm.getByRole('button', { name: '移除工作区', exact: true }).click();
  await expect(removeWorkspaceConfirm).toBeHidden();
  await expect(alphaSettingsItem).toHaveCount(0);

  await openNav(page, '技能库');
  await waitForInventory(page, 1);
  await expect(page.locator('.display-title')).toHaveText('技能库');
  await expect(
    page.locator('.scope-switch__item').filter({
      has: page.locator('.scope-switch__label', { hasText: '阿尔法计划' }),
    }),
  ).toHaveCount(0);
  await expect(
    page.locator('.scope-switch__item').filter({
      has: page.locator('.scope-switch__label', { hasText: '贝塔实验' }),
    }),
  ).toHaveCount(1);

  await expect(fs.lstat(alphaProjectCodexLink)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.lstat(alphaQuietLink)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await fs.lstat(alpha)).isDirectory()).toBe(true);
  await expect(fs.readFile(path.join(alpha, 'notes.md'), 'utf8')).resolves.toContain('Unmanaged project notes');
  await expect(fs.readFile(path.join(beta, 'readme.md'), 'utf8')).resolves.toContain('Unmanaged beta file');
  await expect(fs.readFile(path.join(managedProjectHome, 'SKILL.md'), 'utf8')).resolves.toContain('project-skill');

  const snapshotAfterWorkspaceRemoval = await readSnapshot(page);
  expect(snapshotAfterWorkspaceRemoval.workspaces.some((item) => item.name === '阿尔法计划')).toBe(false);
  expect(snapshotAfterWorkspaceRemoval.workspaces.some((item) => item.name === '贝塔实验')).toBe(true);
  expect(snapshotAfterWorkspaceRemoval.skills.some((item) => item.name === 'project-skill')).toBe(false);
  expect(snapshotAfterWorkspaceRemoval.skills.every((item) => item.ownerScope === 'global')).toBe(true);
  expect(
    snapshotAfterWorkspaceRemoval.activations.some((item) => item.scopeKey === alphaWorkspaceId),
  ).toBe(false);
  expect(snapshotAfterWorkspaceRemoval.activations.some((item) => item.scopeKey === 'global')).toBe(true);
  expect(session.errors).toEqual([]);
});
