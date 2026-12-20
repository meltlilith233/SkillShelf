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
import { openNav, selectScope, skillRow } from './helpers/ui';
import { GitFixture } from '../helpers/fixtures';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('complete source catalog: add one skill, install more from the source, and run batch actions in the grouped inventory', async () => {
  test.setTimeout(120_000);
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'local-one', { description: 'A local skill for batch operations.' });
  await seedLocalSkill(env, 'local-two', { description: 'Another local skill.' });

  const fixture = await GitFixture.create(path.join(env.root, 'remotes', 'library'));
  await fixture.skill('skills/engineering', 'alpha', { description: 'Alpha upstream skill.' });
  await fixture.skill('skills/engineering', 'beta', { description: 'Beta upstream skill.' });
  await fixture.skill('skills/design', 'gamma', { description: 'Gamma upstream skill.' });
  await fixture.commit('seed the whole repository');
  env.remoteMap['acme/library'] = fixture.dir;
  env.env.SKILLSHELF_GIT_REMOTE_MAP = JSON.stringify(env.remoteMap);

  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 2);

  // Inventory is grouped by origin: source groups plus a local group, without repository subdirectories.
  await expect(page.locator('.tree-group').filter({ hasText: '本地' })).toBeVisible();
  await expect(page.locator('.tree-dir')).toHaveCount(0);

  // Add a source; candidates are flat, start unchecked, and only collect into the shelf.
  await page.locator('.page-head .btn--primary').click();
  const dialog = page.locator('.dialog-content');
  await expect(dialog).toBeVisible();
  await dialog.locator('#source-reference').fill('acme/library');
  await dialog.getByRole('button', { name: '扫描仓库' }).click();
  await expect(dialog.locator('.source-review')).toBeVisible({ timeout: 30_000 });
  await expect(dialog.locator('.candidate-head__title')).toHaveText('扫描到 3 个技能');
  await expect(dialog.locator('.candidate')).toHaveCount(3);
  await expect(dialog.locator('.catalog-group, .candidate__meta')).toHaveCount(0);
  await expect(dialog).not.toContainText('skills/engineering');
  await expect(dialog).not.toContainText('作用域');
  await expect(dialog).not.toContainText('仅纳入');
  await expect(dialog.locator('.candidate button.checkbox[aria-checked="true"]')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '仅添加来源' })).toBeEnabled();

  await dialog.locator('.candidate').filter({ hasText: 'alpha' }).locator('label.candidate__name').click();
  await expect(dialog.getByRole('button', { name: '收录 1 个技能' })).toBeEnabled();
  await dialog.getByRole('button', { name: '收录 1 个技能' }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });

  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      return snap.skills.some((skill) => skill.name === 'alpha');
    })
    .toBe(true);
  let snapshot = await readSnapshot(page);
  const alpha = snapshot.skills.find((skill) => skill.name === 'alpha')!;
  expect(alpha.homePath).toBe(path.join(env.data, 'library', 'acme--library', 'alpha'));
  expect(snapshot.skills.some((skill) => skill.name === 'beta')).toBe(false);
  expect(snapshot.activations).toHaveLength(0);
  expect(snapshot.sources[0]!.skills.map((skill) => [skill.name, skill.state])).toEqual([
    ['gamma', 'available'],
    ['alpha', 'installed'],
    ['beta', 'available'],
  ]);

  // The source page exposes the whole repository as a flat list and collects more later.
  await openNav(page, '来源');
  const sourceCard = page.locator('.source-card').filter({ hasText: 'acme/library' });
  await expect(sourceCard).toContainText('共 3 个技能 · 已在书架 1 · 未收录 2');
  await sourceCard.locator('.source-catalog__toggle').click();
  await expect(sourceCard.locator('.catalog-item')).toHaveCount(3);
  await expect(sourceCard.locator('.catalog-group__path, .catalog-item .candidate__meta')).toHaveCount(0);
  await expect(sourceCard).not.toContainText('skills/engineering');
  await expect(sourceCard).not.toContainText('作用域');
  await expect(sourceCard.locator('.catalog-item').filter({ hasText: 'alpha' })).toContainText('已在书架');
  await sourceCard.locator('.catalog-item').filter({ hasText: 'beta' }).locator('label.candidate__name').click();
  await expect(sourceCard.getByRole('button', { name: '收录 1 个技能' })).toBeEnabled();
  await sourceCard.getByRole('button', { name: '收录 1 个技能' }).click();
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      return snap.skills.some((skill) => skill.name === 'beta');
    })
    .toBe(true);
  snapshot = await readSnapshot(page);
  expect(snapshot.activations).toHaveLength(0);

  // Inventory groups remote skills by source only; there are no directory rows.
  // Collected but never enabled skills live in 全部, not on a scope shelf.
  await openNav(page, '技能库');
  await selectScope(page, '全部');
  await waitForInventory(page, 4);
  await expect(page.locator('.tree-group').filter({ hasText: 'acme/library' })).toBeVisible();
  await expect(page.locator('.tree-group').filter({ hasText: 'acme/library' })).toContainText('2 个技能');
  await expect(page.locator('.tree-group').filter({ hasText: '本地' })).toBeVisible();
  await expect(page.locator('.tree-dir')).toHaveCount(0);

  // Batch enable beta and the first local skill across all detected Agents.
  await skillRow(page, 'beta').getByRole('checkbox', { name: '选择「beta」' }).click();
  await skillRow(page, 'local-one').getByRole('checkbox', { name: '选择「local-one」' }).click();
  await expect(page.locator('.batch-bar')).toContainText('已选 2 个技能');
  // Batch Agent choice starts empty; selecting an Agent is explicit.
  const batchAgentChips = page.getByRole('group', { name: '批量操作的 Agent' }).getByRole('button');
  await expect(batchAgentChips.first()).toBeVisible();
  for (const chip of await batchAgentChips.all()) {
    await expect(chip).toHaveAttribute('aria-pressed', 'false');
  }
  await expect(page.getByRole('button', { name: '批量启用', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '批量停用', exact: true })).toBeDisabled();
  for (const chip of await batchAgentChips.all()) {
    await chip.click();
  }
  await page.getByRole('button', { name: '批量启用', exact: true }).click();
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const beta = snap.skills.find((skill) => skill.name === 'beta')!;
      const local = snap.skills.find((skill) => skill.name === 'local-one')!;
      return snap.activations.filter((item) => item.skillId === beta.id || item.skillId === local.id).length;
    })
    .toBeGreaterThanOrEqual(2);
  await expect(page.locator('.batch-result')).toContainText('成功');

  // Batch disable the same selection (re-select since a completed batch clears it).
  await skillRow(page, 'beta').getByRole('checkbox', { name: '选择「beta」' }).click();
  await skillRow(page, 'local-one').getByRole('checkbox', { name: '选择「local-one」' }).click();
  await page.getByRole('button', { name: '批量停用', exact: true }).click();
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const beta = snap.skills.find((skill) => skill.name === 'beta')!;
      const local = snap.skills.find((skill) => skill.name === 'local-one')!;
      return snap.activations.filter((item) => item.skillId === beta.id || item.skillId === local.id).length;
    })
    .toBe(0);

  // Batch remove: the remote copy is deleted and the local directory moves into the recycle bin.
  await skillRow(page, 'beta').getByRole('checkbox', { name: '选择「beta」' }).click();
  await skillRow(page, 'local-one').getByRole('checkbox', { name: '选择「local-one」' }).click();
  await page.getByRole('button', { name: '批量移除…' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '移除 2 个技能' }).click();
  await expect(confirm).toBeHidden({ timeout: 30_000 });
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      return snap.skills.some((skill) => skill.name === 'beta') || snap.skills.some((skill) => skill.name === 'local-one');
    })
    .toBe(false);
  await expect(fs.lstat(path.join(env.data, 'library', 'acme--library', 'beta'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.lstat(path.join(env.skillsDir, 'local-one'))).rejects.toMatchObject({ code: 'ENOENT' });
  const trash = (await readSnapshot(page)).trash;
  expect(trash.map((entry) => entry.name)).toEqual(['local-one']);
  await expect(fs.readFile(path.join(trash[0]!.trashPath, 'SKILL.md'), 'utf8')).resolves.toContain('local-one');
  await expect(skillRow(page, 'local-two')).toBeVisible();
  await expect(skillRow(page, 'gamma')).toHaveCount(0);
  await expect(page.locator('.tree-group').filter({ hasText: 'acme/library' })).toContainText('1 个技能');
  expect(session.errors).toEqual([]);
});
