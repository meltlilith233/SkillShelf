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
import { ensureDir, pathExists, writeSkill } from '../helpers/fixtures';
import { SkillshelfService } from '../../src/core/service';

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
    page.locator('[data-sonner-toast]').filter({
      hasText: '已将「shared-kit」纳入管理；WorkBuddy 已在「Film」启用',
    }),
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
  await expect(
    bookmark(sharedRowInFilm, /DSH · shared-kit：继承全局启用。点击改为在此作用域启用/),
  ).toBeVisible();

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
  await expect(matrix.getByRole('button', { name: /Codex · 全局：已启用，已验证生效。点击停用/ })).toBeVisible();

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
  await expect(bookmark(row, /Claude · film-review：原位可见，点击停用并纳入管理/)).toBeVisible();

  // Stopping the native visibility of Claude requires adopting the Home; undo restores the original folder.
  await bookmark(row, /Claude · film-review：原位可见，点击停用并纳入管理/).click();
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
  await expect(bookmark(row, /Claude · film-review：原位可见，点击停用并纳入管理/)).toBeVisible();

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
  expect(await lstatKind(originalHome)).toBe('link');
  const managedReal = await fs.realpath(managedHome);
  expect(await fs.realpath(originalHome)).toBe(managedReal);
  expect(await fs.realpath(globalCodexLink)).toBe(managedReal);
  expect(await lstatKind(filmCodexLink)).toBe('missing');

  const movedToast = page.locator('[data-sonner-toast]').filter({
    hasText: '已将「film-review」纳入管理；Codex 已从「Film」改到「全局」启用',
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
  await expect(bookmark(globalSharedRow, /Codex · shared-kit：已启用并验证生效。点击停用/)).toBeVisible();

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
  await waitForInventory(page, 2);
  await expect(skillRow(page, 'shared-kit')).toBeVisible();
  await expect(
    bookmark(skillRow(page, 'film-review'), /Claude · film-review：已启用并验证生效。点击停用/),
  ).toBeVisible();
  await expect(page.locator('.workspace-inherit-note')).toHaveCount(0);
  expect(session.errors).toEqual([]);
});


test('adopt-enable lists other readers, keeps them by default, and requires a second confirmation to drop them', async () => {
  test.setTimeout(120_000);
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'shared-pick', { description: 'A shared skill read natively by DSH and Codex.' });
  const demo = path.join(env.root, 'project-demo-pick');
  await ensureDir(demo);
  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 1);
  await addWorkspace(page, demo, 'Demo');
  await waitForInventory(page, 0);

  const openPicker = async (): Promise<void> => {
    await page.locator('.page-head__actions').getByRole('button', { name: '查看全部技能' }).click();
  };
  const picker = page.getByRole('dialog', { name: '从全部技能启用' });
  const originalHome = path.join(env.skillsDir, 'shared-pick');
  const managedHome = path.join(env.data, 'library', 'local', 'shared-pick');
  const demoLink = path.join(demo, '.claude', 'skills', 'shared-pick');
  const dshLink = path.join(env.home, '.dsh', 'skills', 'shared-pick');
  const codexLink = path.join(env.home, '.codex', 'skills', 'shared-pick');

  await openPicker();
  await expect(picker).toBeVisible();
  const pickerItem = picker.locator('.shelf-picker__item').filter({ hasText: 'shared-pick' });
  await bookmark(pickerItem, /Claude · shared-pick：未启用。点击在「Demo」启用/).click();

  const adoptConfirm = page.getByRole('alertdialog', {
    name: /在「Demo」启用前先纳入管理「shared-pick」？/,
  });
  await expect(adoptConfirm).toBeVisible();
  await expect(adoptConfirm).toContainText('目标Claude Code');
  await expect(adoptConfirm).toContainText('其他读取者DSH、Codex');
  const keepBox = adoptConfirm.getByRole('checkbox', { name: /保留 DSH、Codex 在「全局」的访问/ });
  await expect(keepBox).toBeChecked();
  await adoptConfirm.getByRole('button', { name: '纳入管理并启用' }).click();
  await expect(adoptConfirm).toBeHidden();

  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((item) => item.name === 'shared-pick');
      if (!skill) return null;
      const relations = snap.activations.filter((item) => item.skillId === skill.id);
      return [
        skill.placement,
        relations.find((item) => item.agentId === 'claude-code' && item.scopeKey === snap.workspaces[0]!.id)?.status ?? null,
        relations.find((item) => item.agentId === 'dsh' && item.scopeKey === 'global')?.status ?? null,
        relations.find((item) => item.agentId === 'codex' && item.scopeKey === 'global')?.status ?? null,
      ];
    })
    .toEqual(['managed', 'active', 'active', 'active']);
  expect(await lstatKind(originalHome)).toBe('missing');
  expect(await lstatKind(managedHome)).toBe('dir');
  const managedReal = await fs.realpath(managedHome);
  expect(await fs.realpath(demoLink)).toBe(managedReal);
  expect(await fs.realpath(dshLink)).toBe(managedReal);
  expect(await fs.realpath(codexLink)).toBe(managedReal);
  await picker.getByRole('button', { name: '关闭对话框' }).click();
  await expect(picker).toBeHidden();
  const keptToast = page.locator('[data-sonner-toast]').filter({
    hasText: '已将「shared-pick」纳入管理；Claude Code 已在「Demo」启用',
  });
  await expect(keptToast).toBeVisible();
  await expect(keptToast).toContainText('DSH、Codex 仍可在「全局」使用');
  await keptToast.getByRole('button', { name: '撤销' }).click();
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((item) => item.name === 'shared-pick');
      return [skill?.placement ?? null, snap.activations.filter((item) => item.skillId === skill?.id).length];
    })
    .toEqual(['in-place', 0]);
  expect(await lstatKind(originalHome)).toBe('dir');
  expect(await lstatKind(managedHome)).toBe('missing');
  expect(await lstatKind(demoLink)).toBe('missing');
  expect(await lstatKind(dshLink)).toBe('missing');
  expect(await lstatKind(codexLink)).toBe('missing');

  await openPicker();
  await expect(picker).toBeVisible();
  const pickerItemAgain = picker.locator('.shelf-picker__item').filter({ hasText: 'shared-pick' });
  await bookmark(pickerItemAgain, /Claude · shared-pick：未启用。点击在「Demo」启用/).click();
  await expect(adoptConfirm).toBeVisible();
  const keepBoxAgain = adoptConfirm.getByRole('checkbox', { name: /保留 DSH、Codex 在「全局」的访问/ });
  await keepBoxAgain.click();
  await expect(adoptConfirm).toContainText('不会建立链接，迁移后 DSH、Codex 将在「全局」失去可见');
  await adoptConfirm.getByRole('button', { name: '纳入管理并启用' }).click();
  const dropConfirm = page.getByRole('alertdialog', {
    name: /确认让 DSH、Codex 失去「shared-pick」的原范围可见？/,
  });
  await expect(dropConfirm).toBeVisible();
  await expect(dropConfirm).toContainText('将不能再在「全局」看到该技能');
  await expect(dropConfirm.getByRole('button', { name: '确认不保留并启用' })).toBeVisible();
  expect((await readSnapshot(page)).skills.find((item) => item.name === 'shared-pick')?.placement).toBe('in-place');
  await dropConfirm.getByRole('button', { name: '确认不保留并启用' }).click();
  await expect(dropConfirm).toBeHidden();
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((item) => item.name === 'shared-pick');
      if (!skill) return null;
      return [
        skill.placement,
        snap.activations.filter((item) => item.skillId === skill.id && item.agentId !== 'claude-code').length,
        snap.effective[skill.id]!['dsh']!.global.visible,
        snap.effective[skill.id]!['codex']!.global.visible,
      ];
    })
    .toEqual(['managed', 0, false, false]);
  expect(await lstatKind(dshLink)).toBe('missing');
  expect(await lstatKind(codexLink)).toBe('missing');
  await picker.getByRole('button', { name: '关闭对话框' }).click();
  await expect(picker).toBeHidden();
  const dropToast = page.locator('[data-sonner-toast]').filter({
    hasText: '已将「shared-pick」纳入管理；Claude Code 已在「Demo」启用',
  });
  await expect(dropToast).toContainText('DSH、Codex 不再在「全局」可见');
  await dropToast.getByRole('button', { name: '撤销' }).click();
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((item) => item.name === 'shared-pick');
      return [skill?.placement ?? null, snap.effective[skill?.id ?? '']?.['dsh']?.global.visible ?? false];
    })
    .toEqual(['in-place', true]);
  expect(await lstatKind(originalHome)).toBe('dir');
  expect(await lstatKind(managedHome)).toBe('missing');
  expect(await lstatKind(demoLink)).toBe('missing');
  expect(session.errors).toEqual([]);
});

test('shows the failed restore in the move dialog when the old scope is verified active again', async () => {
  test.setTimeout(120_000);
  const env = await createE2EEnvironment();
  const seed = new SkillshelfService({ homeDir: env.home, dataDir: env.data });
  await seed.init();
  await writeSkill(env.skillsDir, 'move-restore-ok');
  const initial = await seed.scan();
  const seedSkill = initial.skills.find((item) => item.name === 'move-restore-ok')!;
  await seed.adoptSkill({ skillId: seedSkill.id });
  const enabled = await seed.setActivation({
    skillId: seedSkill.id,
    agentId: 'claude-code',
    scopeKey: 'global',
    enabled: true,
  });
  expect(enabled.verified).toBe(true);
  const film = path.join(env.root, 'project-move-restore-ok');
  await ensureDir(film);
  const blocker = path.join(film, '.claude', 'skills', 'move-restore-ok');
  await ensureDir(blocker);
  await fs.writeFile(path.join(blocker, 'notes.txt'), 'stay\n', 'utf8');
  await seed.addWorkspace({ path: film, name: 'Film' });

  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 1);
  await selectScope(page, 'Film');
  await waitForInventory(page, 0);
  await page.locator('.page-head__actions').getByRole('button', { name: '查看全部技能' }).click();
  const picker = page.getByRole('dialog', { name: '从全部技能启用' });
  await expect(picker).toBeVisible();
  const item = picker.locator('.shelf-picker__item').filter({ hasText: 'move-restore-ok' });
  await bookmark(item, /Claude · move-restore-ok：继承全局启用。点击改为在此作用域启用/).click();

  const moveConfirm = page.getByRole('alertdialog', {
    name: /把 Claude Code 从「全局」移到「Film」启用？/,
  });
  await expect(moveConfirm).toBeVisible();
  await moveConfirm.getByRole('button', { name: '停用原范围并在此启用' }).click();
  await expect(moveConfirm.locator('.inline-error')).toContainText('没有迁移');
  await expect(moveConfirm.locator('.inline-error')).toContainText('全局');
  await expect(moveConfirm.locator('.inline-error')).toContainText('仍然可用');
  const snapAfterFailure = await readSnapshot(page);
  const failedSkill = snapAfterFailure.skills.find((item) => item.name === 'move-restore-ok')!;
  const filmId = snapAfterFailure.workspaces.find((workspace) => workspace.name === 'Film')!.id;
  expect(
    snapAfterFailure.activations.find(
      (item) => item.skillId === failedSkill.id && item.agentId === 'claude-code' && item.scopeKey === 'global',
    )?.status,
  ).toBe('active');
  expect(
    snapAfterFailure.activations.find(
      (item) => item.skillId === failedSkill.id && item.agentId === 'claude-code' && item.scopeKey === filmId,
    ),
  ).toBeUndefined();
  expect(snapAfterFailure.effective[failedSkill.id]!['claude-code']!.global).toMatchObject({
    visible: true,
    status: 'available',
  });

  // Removing the blocker lets the user retry from the same dialog.
  await fs.rm(blocker, { recursive: true, force: true });
  await moveConfirm.getByRole('button', { name: '停用原范围并在此启用' }).click();
  await expect(moveConfirm).toBeHidden();
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const skill = snap.skills.find((item) => item.name === 'move-restore-ok')!;
      return [
        snap.activations.some(
          (item) => item.skillId === skill.id && item.agentId === 'claude-code' && item.scopeKey === 'global',
        ),
        snap.activations.find(
          (item) => item.skillId === skill.id && item.agentId === 'claude-code' && item.scopeKey === filmId,
        )?.status ?? null,
      ];
    })
    .toEqual([false, 'active']);
  expect(session.errors).toEqual([]);
});

test('keeps a persistent recovery dialog when a move fails and restoring the old scope also fails, then retries', async () => {
  test.setTimeout(120_000);
  const env = await createE2EEnvironment();
  const seed = new SkillshelfService({ homeDir: env.home, dataDir: env.data });
  await seed.init();
  await writeSkill(env.skillsDir, 'dsh-recover');
  const initial = await seed.scan();
  const seedSkill = initial.skills.find((item) => item.name === 'dsh-recover')!;
  const adopted = await seed.adoptSkill({ skillId: seedSkill.id });
  const managedHome = adopted.managedHomePath;
  await fs.symlink(
    managedHome,
    path.join(env.skillsDir, 'dsh-recover'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const demo = path.join(env.root, 'project-dsh-recover');
  await ensureDir(demo);
  await seed.addWorkspace({ path: demo, name: 'Demo' });
  await ensureDir(path.join(env.home, '.dsh', 'skills'));
  const globalBlocker = path.join(env.home, '.dsh', 'skills', 'dsh-recover');
  await ensureDir(globalBlocker);
  await ensureDir(path.join(demo, '.dsh', 'skills'));
  const demoBlocker = path.join(demo, '.dsh', 'skills', 'dsh-recover');
  await ensureDir(demoBlocker);
  const before = await seed.scan();
  const skill = before.skills.find((item) => item.name === 'dsh-recover')!;
  expect(
    before.activations.find(
      (item) => item.skillId === skill.id && item.agentId === 'dsh' && item.scopeKey === 'global',
    )?.status,
  ).toBe('active');

  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 1);
  await selectScope(page, 'Demo');
  await waitForInventory(page, 0);
  await page.locator('.page-head__actions').getByRole('button', { name: '查看全部技能' }).click();
  const picker = page.getByRole('dialog', { name: '从全部技能启用' });
  await expect(picker).toBeVisible();
  const item = picker.locator('.shelf-picker__item').filter({ hasText: 'dsh-recover' });
  await bookmark(item, /DSH · dsh-recover：继承全局启用。点击改为在此作用域启用/).click();
  const moveConfirm = page.getByRole('alertdialog', {
    name: /把 DSH 从「全局」移到「Demo」启用？/,
  });
  await expect(moveConfirm).toBeVisible();
  await moveConfirm.getByRole('button', { name: '停用原范围并在此启用' }).click();

  const recoveryDialog = page.getByRole('dialog', {
    name: /原范围没有恢复：DSH · 「dsh-recover」/,
  });
  await expect(recoveryDialog).toBeVisible();
  await expect(moveConfirm).toBeHidden();
  const facts = recoveryDialog.getByRole('list', { name: '各范围实际状态' });
  await expect(facts).toContainText('Demo未生效');
  await expect(facts).toContainText('全局未生效');
  await expect(recoveryDialog.getByRole('button', { name: '重试恢复原范围' })).toBeVisible();
  await expect(recoveryDialog.getByRole('button', { name: '查看详情' })).toBeVisible();
  const snapAfterFailure = await readSnapshot(page);
  const failedSkill = snapAfterFailure.skills.find((entry) => entry.name === 'dsh-recover')!;
  const demoId = snapAfterFailure.workspaces.find((workspace) => workspace.name === 'Demo')!.id;
  expect(snapAfterFailure.effective[failedSkill.id]!['dsh']!.global.visible).toBe(false);
  expect(snapAfterFailure.effective[failedSkill.id]!['dsh']![demoId].visible).toBe(false);

  await recoveryDialog.getByRole('button', { name: '重试恢复原范围' }).click();
  await expect(recoveryDialog.locator('.inline-error')).toContainText('原范围仍未恢复');
  await expect(recoveryDialog).toBeVisible();

  await fs.rm(globalBlocker, { recursive: true, force: true });
  await recoveryDialog.getByRole('button', { name: '重试恢复原范围' }).click();
  await expect(recoveryDialog).toBeHidden();
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const current = snap.skills.find((entry) => entry.name === 'dsh-recover')!;
      const globalRelation = snap.activations.find(
        (entry) => entry.skillId === current.id && entry.agentId === 'dsh' && entry.scopeKey === 'global',
      );
      const demoRelation = snap.activations.find(
        (entry) => entry.skillId === current.id && entry.agentId === 'dsh' && entry.scopeKey === demoId,
      );
      return [globalRelation?.status ?? null, Boolean(demoRelation)];
    })
    .toEqual(['active', false]);
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: '已恢复原范围' })).toBeVisible();
  expect(await pathExists(path.join(env.home, '.dsh', 'skills', 'dsh-recover'))).toBe(true);
  expect(await pathExists(demoBlocker)).toBe(true);
  expect(session.errors).toEqual([]);
});
