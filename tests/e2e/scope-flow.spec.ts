import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  createE2EEnvironment,
  launchApp,
  readSnapshot,
  seedLocalSkill,
  waitForInventory,
  type E2ESession,
} from './helpers/app';
import { addWorkspace, selectScope, skillRow } from './helpers/ui';
import { ensureDir, writeSkill } from '../helpers/fixtures';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

async function lstatKind(target: string): Promise<'missing' | 'dir' | 'link' | 'file'> {
  const stat = await fs.lstat(target).catch(() => null);
  if (!stat) return 'missing';
  if (stat.isSymbolicLink()) return 'link';
  if (stat.isDirectory()) return 'dir';
  return 'file';
}

function bookmark(row: Locator, name: RegExp): Locator {
  return row.getByRole('button', { name });
}

async function clickToastAction(page: Page, toastText: string, action: string): Promise<void> {
  const toast = page.locator('[data-sonner-toast]').filter({ hasText: toastText });
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: action }).click();
}

test('keeps scopes independent: shelves by enabled scope, inherited move with undo, and a per-scope matrix', async () => {
  test.setTimeout(120_000);
  const env = await createE2EEnvironment();
  await ensureDir(path.join(env.home, '.cursor'));
  await ensureDir(path.join(env.home, '.workbuddy'));
  await seedLocalSkill(env, 'shared-kit', { description: 'A global skill shared across scopes.' });
  const film = path.join(env.root, 'project-film');
  await writeSkill(path.join(film, '.claude', 'skills'), 'film-review', { description: 'Workspace-native skill.' });
  const design = path.join(env.root, 'project-design');
  await ensureDir(design);

  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 1);

  // The shelf opens on the global scope; workspace skills never leak into it.
  await expect(page.locator('.scope-switch__item[aria-pressed="true"]')).toContainText('全局');
  await expect(page.locator('.tree-group').filter({ hasText: '本地' })).toBeVisible();
  await expect(skillRow(page, 'film-review')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /从全局书库启用/ })).toHaveCount(0);

  // Enable the shared skill for Claude globally; DSH sees it natively from the shared root.
  const sharedRow = skillRow(page, 'shared-kit');
  await bookmark(sharedRow, /Claude · shared-kit：未启用。点击在「全局」启用/).click();
  await expect(bookmark(sharedRow, /Claude · shared-kit：已启用并验证生效。点击停用/)).toBeVisible();
  const originalHome = path.join(env.skillsDir, 'shared-kit');
  const globalClaudeLink = path.join(env.home, '.claude', 'skills', 'shared-kit');
  expect((await fs.lstat(globalClaudeLink)).isSymbolicLink()).toBe(true);
  expect(await fs.realpath(globalClaudeLink)).toBe(await fs.realpath(originalHome));

  // Adding a workspace switches the view to that workspace.
  await addWorkspace(page, film, 'Film');
  await waitForInventory(page, 1);
  await expect(skillRow(page, 'film-review')).toBeVisible();
  await expect(skillRow(page, 'shared-kit')).toHaveCount(0);
  const filmScope = page.locator('.scope-switch__item').filter({
    has: page.locator('.scope-switch__label', { hasText: 'Film' }),
  });
  await expect(filmScope.locator('.scope-switch__count')).toHaveText('1');
  await expect(page.locator('.tree-group').filter({ hasText: '本地' })).toBeVisible();
  await expect(page.locator('.tree-group').filter({ hasText: '来自全局书库' })).toHaveCount(0);
  await expect(page.locator('.tree-group').filter({ hasText: '项目技能' })).toHaveCount(0);
  await expect(page.locator('.workspace-inherit-note')).toContainText('另有 1 个全局启用的技能对所有工作区生效');

  // Enable any collected skill in Film from the all-skills picker.
  await page.locator('.page-head__actions').getByRole('button', { name: '查看全部技能' }).click();
  const picker = page.getByRole('dialog', { name: '从全部技能启用' });
  await expect(picker).toBeVisible();
  const pickerItem = picker.locator('.shelf-picker__item').filter({ hasText: 'shared-kit' });
  await expect(pickerItem).toBeVisible();
  await expect(picker.locator('.shelf-picker__item').filter({ hasText: 'film-review' })).toBeVisible();
  await expect(bookmark(pickerItem, /Claude · shared-kit：继承全局启用。点击改为在此作用域启用/)).toBeVisible();
  await bookmark(pickerItem, /WorkBuddy · shared-kit：未启用。点击在「Film」启用/).click();

  const adoptConfirm = page.getByRole('alertdialog', { name: /在「Film」启用前先纳入管理「shared-kit」/ });
  await expect(adoptConfirm).toBeVisible();
  await adoptConfirm.getByRole('button', { name: '纳入管理并启用' }).click();
  await expect(adoptConfirm).toBeHidden();

  const workspaceId = (await readSnapshot(page)).workspaces[0]!.id;
  const managedHome = path.join(env.data, 'library', 'local', 'shared-kit');
  expect(await lstatKind(managedHome)).toBe('dir');
  expect(await lstatKind(originalHome)).toBe('missing');
  const managedReal = await fs.realpath(managedHome);
  expect(await fs.realpath(globalClaudeLink)).toBe(managedReal);
  const filmWorkBuddyLink = path.join(film, '.workbuddy', 'skills', 'shared-kit');
  expect(await fs.realpath(filmWorkBuddyLink)).toBe(managedReal);
  await expect(
    page.locator('[data-sonner-toast]').filter({ hasText: '已为 WorkBuddy 在Film启用「shared-kit」' }),
  ).toBeVisible();

  // Close the picker; the skill it enabled now appears on Film's shelf like any other local skill.
  await picker.getByRole('button', { name: '关闭对话框' }).click();
  await expect(picker).toBeHidden();
  await expect(filmScope.locator('.scope-switch__count')).toHaveText('2');
  await expect(page.locator('.tree-group').filter({ hasText: '本地' })).toBeVisible();
  await expect(page.locator('.tree-group').filter({ hasText: '来自全局书库' })).toHaveCount(0);
  await expect(page.locator('.workspace-inherit-note')).toHaveCount(0);
  const sharedRowInFilm = skillRow(page, 'shared-kit');
  await expect(sharedRowInFilm).toBeVisible();
  await expect(bookmark(sharedRowInFilm, /WorkBuddy · shared-kit：已启用并验证生效。点击停用/)).toBeVisible();
  await expect(bookmark(sharedRowInFilm, /DSH · shared-kit：未启用。点击在「Film」启用/)).toBeVisible();

  // Clicking the inherited Claude bookmark asks to move it from global to Film in one step.
  await bookmark(sharedRowInFilm, /Claude · shared-kit：继承全局启用。点击改为在此作用域启用/).click();
  const moveConfirm = page.getByRole('alertdialog', { name: /把 Claude Code 从「全局」移到「Film」启用？/ });
  await expect(moveConfirm).toBeVisible();
  await moveConfirm.getByRole('button', { name: '停用原范围并在此启用' }).click();
  await expect(moveConfirm).toBeHidden();

  const filmClaudeLink = path.join(film, '.claude', 'skills', 'shared-kit');
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const claudeGlobal = snap.activations.find(
        (item) => item.skillId === snap.skills.find((s) => s.name === 'shared-kit')!.id && item.agentId === 'claude-code' && item.scopeKey === 'global',
      );
      const claudeFilm = snap.activations.find(
        (item) => item.skillId === snap.skills.find((s) => s.name === 'shared-kit')!.id && item.agentId === 'claude-code' && item.scopeKey === workspaceId,
      );
      return [Boolean(claudeGlobal), claudeFilm?.status ?? null, snap.skills.find((s) => s.name === 'shared-kit')?.placement ?? null];
    })
    .toEqual([false, 'active', 'managed']);
  expect(await lstatKind(globalClaudeLink)).toBe('missing');
  expect(await fs.realpath(filmClaudeLink)).toBe(managedReal);
  expect(await fs.realpath(filmWorkBuddyLink)).toBe(managedReal);
  const movedToast = page.locator('[data-sonner-toast]').filter({
    hasText: '已将 Claude Code 从「全局」移到「Film」启用「shared-kit」',
  });
  await expect(movedToast).toBeVisible();
  await movedToast.getByRole('button', { name: '撤销' }).click();

  // Undo puts Claude back in global and removes the Film projection, leaving WorkBuddy in Film untouched.
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((s) => s.name === 'shared-kit')!;
      const claudeGlobal = snap.activations.find((item) => item.skillId === skill.id && item.agentId === 'claude-code' && item.scopeKey === 'global');
      const claudeFilm = snap.activations.find((item) => item.skillId === skill.id && item.agentId === 'claude-code' && item.scopeKey === workspaceId);
      const workbuddyFilm = snap.activations.find((item) => item.skillId === skill.id && item.agentId === 'workbuddy' && item.scopeKey === workspaceId);
      return [claudeGlobal?.status ?? null, Boolean(claudeFilm), workbuddyFilm?.status ?? null];
    })
    .toEqual(['active', false, 'active']);
  expect(await fs.realpath(globalClaudeLink)).toBe(managedReal);
  expect(await lstatKind(filmClaudeLink)).toBe('missing');
  await expect(bookmark(skillRow(page, 'shared-kit'), /Claude · shared-kit：继承全局启用。点击改为在此作用域启用/)).toBeVisible();

  // The detail matrix manages each scope separately: WorkBuddy Film can be disabled without touching Claude global.
  await skillRow(page, 'shared-kit').locator('.skill-row__main').click();
  const inspector = page.getByRole('complementary', { name: /shared-kit.*详情/ });
  await expect(inspector).toBeVisible();
  const matrix = inspector.locator('table.matrix');
  await expect(matrix.locator('th.matrix__scope')).toHaveCount(2);
  await expect(matrix.getByRole('button', { name: /Claude Code · 全局：已启用，已验证生效。点击停用/ })).toBeVisible();
  await expect(matrix.getByRole('button', { name: /Claude Code · Film：继承全局启用。点击改为仅在「Film」启用/ })).toBeVisible();
  await expect(matrix.getByRole('button', { name: /WorkBuddy · Film：已启用，已验证生效。点击停用/ })).toBeVisible();
  await expect(matrix.getByRole('button', { name: /Codex · 全局：未启用。点击启用/ })).toBeVisible();

  await matrix.getByRole('button', { name: /WorkBuddy · Film：已启用，已验证生效。点击停用/ }).click();
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((s) => s.name === 'shared-kit')!;
      const claudeGlobal = snap.activations.find((item) => item.skillId === skill.id && item.agentId === 'claude-code' && item.scopeKey === 'global');
      const workbuddyFilm = snap.activations.find((item) => item.skillId === skill.id && item.agentId === 'workbuddy' && item.scopeKey === workspaceId);
      return [claudeGlobal?.status ?? null, Boolean(workbuddyFilm)];
    })
    .toEqual(['active', false]);
  expect(await lstatKind(filmWorkBuddyLink)).toBe('missing');
  expect(await fs.realpath(globalClaudeLink)).toBe(managedReal);

  // Add a second workspace: Cursor can use the same managed skill there while Claude stays global.
  await addWorkspace(page, design, 'Design');
  await waitForInventory(page, 0);
  await expect(page.getByRole('heading', { name: '「Design」还没有启用任何技能' })).toBeVisible();
  await expect(page.locator('.page-head__actions').getByRole('button', { name: '查看全部技能' })).toBeVisible();
  await page.locator('.empty-state').getByRole('button', { name: '查看全部技能' }).click();
  const designPicker = page.getByRole('dialog', { name: '从全部技能启用' });
  await expect(designPicker).toBeVisible();
  await expect(designPicker.locator('.shelf-picker__item').filter({ hasText: 'film-review' })).toBeVisible();
  // The managed skill no longer needs adoption, so the bookmark enables it directly.
  await bookmark(
    designPicker.locator('.shelf-picker__item').filter({ hasText: 'shared-kit' }),
    /Cursor · shared-kit：未启用。点击在「Design」启用/,
  ).click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((s) => s.name === 'shared-kit')!;
      const cursorDesign = snap.activations.find(
        (item) => item.skillId === skill.id && item.agentId === 'cursor' && item.scopeKey === snap.workspaces.find((w) => w.name === 'Design')!.id,
      );
      const claudeGlobal = snap.activations.find(
        (item) => item.skillId === skill.id && item.agentId === 'claude-code' && item.scopeKey === 'global',
      );
      return [cursorDesign?.status ?? null, claudeGlobal?.status ?? null];
    })
    .toEqual(['active', 'active']);
  await designPicker.getByRole('button', { name: '关闭对话框' }).click();
  await expect(designPicker).toBeHidden();

  const designCursorLink = path.join(design, '.cursor', 'skills', 'shared-kit');
  expect(await fs.realpath(designCursorLink)).toBe(managedReal);
  await expect(skillRow(page, 'shared-kit')).toBeVisible();
  await expect(page.locator('.tree-group').filter({ hasText: '本地' })).toBeVisible();
  await expect(page.locator('.tree-group').filter({ hasText: '来自全局书库' })).toHaveCount(0);
  expect(session.errors).toEqual([]);
});

test('adopts a workspace in-place skill when stopping native visibility or enabling it in another scope, with undo', async () => {
  test.setTimeout(120_000);
  const env = await createE2EEnvironment();
  const film = path.join(env.root, 'project-film');
  const originalHome = await writeSkill(path.join(film, '.claude', 'skills'), 'film-review', {
    description: 'Workspace-native skill.',
  });

  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 0);
  await addWorkspace(page, film, 'Film');
  await waitForInventory(page, 1);

  const workspaceId = (await readSnapshot(page)).workspaces[0]!.id;
  const managedHome = path.join(env.data, 'library', 'workspaces', workspaceId, 'film-review');
  const row = skillRow(page, 'film-review');
  await expect(row).toContainText('原位');
  await expect(bookmark(row, /Claude · film-review：原位可见，尚无激活记录。打开详情查看/)).toBeVisible();

  // Stopping the native visibility of Claude requires adopting the Home; undo restores the original folder.
  await bookmark(row, /Claude · film-review：原位可见，尚无激活记录。打开详情查看/).click();
  const stopConfirm = page.getByRole('alertdialog', { name: /停用 Claude Code 对「film-review」的原位可见？/ });
  await expect(stopConfirm).toBeVisible();
  await stopConfirm.getByRole('button', { name: '停用并纳入管理' }).click();
  await expect(stopConfirm).toBeHidden();
  await expect.poll(async () => await lstatKind(managedHome)).toBe('dir');
  expect(await lstatKind(originalHome)).toBe('missing');
  // Nothing is enabled and the files left the project, so the skill waits in 全部 instead of Film's shelf.
  await expect(skillRow(page, 'film-review')).toHaveCount(0);
  await clickToastAction(page, '已纳入管理并停用 Claude Code 对「film-review」的原位可见', '撤销');
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      return snap.skills.find((skill) => skill.name === 'film-review')?.placement ?? null;
    })
    .toBe('in-place');
  expect(await lstatKind(originalHome)).toBe('dir');
  expect(await lstatKind(managedHome)).toBe('missing');
  await expect(row).toContainText('原位');
  await expect(bookmark(row, /Claude · film-review：原位可见，尚无激活记录。打开详情查看/)).toBeVisible();

  // Enable the in-place skill for Codex inside its owning workspace: a plain link to the original Home.
  await bookmark(row, /Codex · film-review：未启用。点击在「Film」启用/).click();
  await expect(bookmark(row, /Codex · film-review：已启用并验证生效。点击停用/)).toBeVisible();
  const filmCodexLink = path.join(film, '.codex', 'skills', 'film-review');
  expect(await fs.realpath(filmCodexLink)).toBe(await fs.realpath(originalHome));

  // Enabling the same Agent globally now asks to adopt the Home; adoption also moves the skill from Film to global.
  await row.locator('.skill-row__main').click();
  const inspector = page.getByRole('complementary', { name: /film-review.*详情/ });
  await expect(inspector).toBeVisible();
  const matrix = inspector.locator('table.matrix');
  await expect(matrix.locator('th.matrix__scope')).toHaveCount(2);
  await matrix.getByRole('button', { name: /Codex · 全局：未启用。点击启用/ }).click();
  const moveAdoptConfirm = page.getByRole('alertdialog', { name: /在「全局」启用前先纳入管理「film-review」/ });
  await expect(moveAdoptConfirm).toBeVisible();
  await expect(moveAdoptConfirm).toContainText('同时会停用「Film」的 Codex');
  await moveAdoptConfirm.getByRole('button', { name: '纳入管理并启用' }).click();
  await expect(moveAdoptConfirm).toBeHidden();

  const globalCodexLink = path.join(env.home, '.codex', 'skills', 'film-review');
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((item) => item.name === 'film-review')!;
      const codexGlobal = snap.activations.find((item) => item.skillId === skill.id && item.agentId === 'codex' && item.scopeKey === 'global');
      const codexFilm = snap.activations.find((item) => item.skillId === skill.id && item.agentId === 'codex' && item.scopeKey === workspaceId);
      return [skill.placement, skill.ownerScope, codexGlobal?.status ?? null, Boolean(codexFilm)];
    })
    .toEqual(['managed', workspaceId, 'active', false]);
  expect(await lstatKind(managedHome)).toBe('dir');
  expect(await lstatKind(originalHome)).toBe('missing');
  const managedReal = await fs.realpath(managedHome);
  expect(await fs.realpath(globalCodexLink)).toBe(managedReal);
  expect(await lstatKind(filmCodexLink)).toBe('missing');

  const movedToast = page.locator('[data-sonner-toast]').filter({
    hasText: '已将 Codex 从「Film」移到「全局」启用「film-review」',
  });
  await expect(movedToast).toContainText('本体');
  await movedToast.getByRole('button', { name: '撤销' }).click();

  // Undo disables global, moves the Home back to the project, and restores the Codex Film link.
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((item) => item.name === 'film-review')!;
      const codexGlobal = snap.activations.find((item) => item.skillId === skill.id && item.agentId === 'codex' && item.scopeKey === 'global');
      const codexFilm = snap.activations.find((item) => item.skillId === skill.id && item.agentId === 'codex' && item.scopeKey === workspaceId);
      return [skill.placement, skill.ownerScope, Boolean(codexGlobal), codexFilm?.status ?? null];
    })
    .toEqual(['in-place', workspaceId, false, 'active']);
  expect(await lstatKind(originalHome)).toBe('dir');
  expect(await lstatKind(managedHome)).toBe('missing');
  expect(await lstatKind(globalCodexLink)).toBe('missing');
  expect(await fs.realpath(filmCodexLink)).toBe(await fs.realpath(originalHome));
  expect(session.errors).toEqual([]);
});

test('shows a skill on every shelf where it is enabled, keeping ownership out of shelf placement', async () => {
  test.setTimeout(120_000);
  const env = await createE2EEnvironment();
  await ensureDir(path.join(env.home, '.cursor'));
  await seedLocalSkill(env, 'shared-kit', { description: 'A global skill used in more than one scope.' });
  const film = path.join(env.root, 'project-film');
  await writeSkill(path.join(film, '.claude', 'skills'), 'film-review', { description: 'Workspace-native skill.' });

  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 1);

  // Global shelf lists only the skill owned there.
  await expect(skillRow(page, 'shared-kit')).toBeVisible();
  await expect(skillRow(page, 'film-review')).toHaveCount(0);
  await bookmark(skillRow(page, 'shared-kit'), /Claude · shared-kit：未启用。点击在「全局」启用/).click();
  await expect(
    bookmark(skillRow(page, 'shared-kit'), /Claude · shared-kit：已启用并验证生效。点击停用/),
  ).toBeVisible();

  // Film starts with its own skill; the global one is not shown until it is enabled there.
  await addWorkspace(page, film, 'Film');
  await waitForInventory(page, 1);
  await expect(skillRow(page, 'film-review')).toBeVisible();
  await expect(skillRow(page, 'shared-kit')).toHaveCount(0);
  await expect(page.locator('.tree-group').filter({ hasText: '来自全局书库' })).toHaveCount(0);
  await expect(page.locator('.workspace-inherit-note')).toContainText('另有 1 个全局启用的技能对所有工作区生效');

  // Enable any collected skill in Film from the all-skills picker.
  await page.locator('.page-head__actions').getByRole('button', { name: '查看全部技能' }).click();
  const picker = page.getByRole('dialog', { name: '从全部技能启用' });
  await expect(picker).toBeVisible();
  await expect(picker.locator('.shelf-picker__item').filter({ hasText: 'film-review' })).toBeVisible();
  await bookmark(
    picker.locator('.shelf-picker__item').filter({ hasText: 'shared-kit' }),
    /Cursor · shared-kit：未启用。点击在「Film」启用/,
  ).click();
  const adoptConfirm = page.getByRole('alertdialog', { name: /在「Film」启用前先纳入管理「shared-kit」/ });
  await expect(adoptConfirm).toBeVisible();
  await adoptConfirm.getByRole('button', { name: '纳入管理并启用' }).click();
  await expect(adoptConfirm).toBeHidden();
  await picker.getByRole('button', { name: '关闭对话框' }).click();
  await expect(picker).toBeHidden();

  await waitForInventory(page, 2);
  const filmSharedRow = skillRow(page, 'shared-kit');
  await expect(filmSharedRow).toBeVisible();
  await expect(filmSharedRow.locator('.skill-row__check')).toHaveCount(0);
  await expect(filmSharedRow.locator('.skill-row__remove')).toHaveCount(0);
  await expect(page.locator('.tree-group').filter({ hasText: '本地' })).toBeVisible();
  await expect(page.locator('.tree-group').filter({ hasText: '来自全局书库' })).toHaveCount(0);
  await expect(page.locator('.tree-group').filter({ hasText: '项目技能' })).toHaveCount(0);
  await expect(page.locator('.workspace-inherit-note')).toHaveCount(0);
  await expect(bookmark(filmSharedRow, /Cursor · shared-kit：已启用并验证生效。点击停用/)).toBeVisible();
  await expect(bookmark(filmSharedRow, /Claude · shared-kit：继承全局启用。点击改为在此作用域启用/)).toBeVisible();

  // Global shelf still lists shared-kit; Cursor is enabled only in Film.
  await selectScope(page, '全局');
  await waitForInventory(page, 1);
  const globalSharedRow = skillRow(page, 'shared-kit');
  await expect(globalSharedRow).toBeVisible();
  await expect(skillRow(page, 'film-review')).toHaveCount(0);
  await expect(bookmark(globalSharedRow, /Claude · shared-kit：已启用并验证生效。点击停用/)).toBeVisible();
  await expect(bookmark(globalSharedRow, /Codex · shared-kit：未启用。点击在「全局」启用/)).toBeVisible();

  // Enable the workspace-owned skill for Codex in the global scope; adoption keeps it owned by Film.
  await selectScope(page, 'Film');
  await waitForInventory(page, 2);
  await skillRow(page, 'film-review').locator('.skill-row__main').click();
  const inspector = page.getByRole('complementary', { name: /film-review.*详情/ });
  await expect(inspector).toBeVisible();
  const matrix = inspector.locator('table.matrix');
  await matrix.getByRole('button', { name: /Codex · 全局：未启用。点击启用/ }).click();
  const globalAdoptConfirm = page.getByRole('alertdialog', { name: /在「全局」启用前先纳入管理「film-review」/ });
  await expect(globalAdoptConfirm).toBeVisible();
  await globalAdoptConfirm.getByRole('button', { name: '纳入管理并启用' }).click();
  await expect(globalAdoptConfirm).toBeHidden();

  const workspaceId = (await readSnapshot(page)).workspaces[0]!.id;
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((item) => item.name === 'film-review')!;
      const codexGlobal = snap.activations.find(
        (item) => item.skillId === skill.id && item.agentId === 'codex' && item.scopeKey === 'global',
      );
      return [skill.ownerScope, skill.placement, codexGlobal?.status ?? null];
    })
    .toEqual([workspaceId, 'managed', 'active']);

  // Global shelf now lists film-review with its own Codex activation, but it cannot be removed from here.
  await selectScope(page, '全局');
  await waitForInventory(page, 2);
  const globalFilmRow = skillRow(page, 'film-review');
  await expect(globalFilmRow).toBeVisible();
  await expect(bookmark(globalFilmRow, /Codex · film-review：已启用并验证生效。点击停用/)).toBeVisible();
  await expect(globalFilmRow.locator('.skill-row__check')).toHaveCount(0);
  await expect(globalFilmRow.locator('.skill-row__remove')).toHaveCount(0);
  await expect(skillRow(page, 'shared-kit').locator('.skill-row__check')).toHaveCount(1);
  await globalFilmRow.locator('.skill-row__main').click();
  const globalFilmInspector = page.getByRole('complementary', { name: /film-review.*详情/ });
  await expect(globalFilmInspector).toBeVisible();
  await expect(globalFilmInspector.getByRole('button', { name: '移除技能…' })).toHaveCount(0);

  // Film keeps showing the skill enabled there; film-review moved to the global shelf and is reported as inherited.
  await expect(globalFilmInspector).toBeVisible();
  await selectScope(page, 'Film');
  await waitForInventory(page, 1);
  await expect(skillRow(page, 'shared-kit')).toBeVisible();
  await expect(skillRow(page, 'film-review')).toHaveCount(0);
  await expect(page.locator('.workspace-inherit-note')).toContainText('另有 1 个全局启用的技能对所有工作区生效');
  expect(session.errors).toEqual([]);
});
