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
import { GitFixture } from '../helpers/fixtures';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('remote source: preview, install, refresh, conflict resolution, drift protection, and safe removal', async () => {
  test.setTimeout(120_000);
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'local-notebook', {
    description: 'A local skill that must never be touched by remote operations.',
  });

  const fixture = await GitFixture.create(path.join(env.root, 'remotes', 'skillbook'));
  await fixture.skill('skills', 'daily-brief', { description: 'A calm daily brief from upstream.' });
  await fixture.skill('skills', 'release-notes', { description: 'Release notes worth reading.' });
  const commit1 = await fixture.commit('initial skill shelf');
  env.remoteMap['acme/skillbook'] = fixture.dir;
  env.env.SKILLSHELF_GIT_REMOTE_MAP = JSON.stringify(env.remoteMap);

  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 1);

  await openNav(page, '来源');
  await expect(page.locator('.app-main .display-title')).toHaveText('远端来源');
  await expect(page.locator('.empty-state--sources')).toContainText('还没有远端来源');

  // Invalid references are explainable inline and do not open a dialog or network call.
  await page.locator('.page-head .btn--primary').click();
  let dialog = page.locator('.dialog-content');
  await expect(dialog).toBeVisible();
  await dialog.locator('#source-reference').fill('https://gitlab.com/acme/skillbook');
  await dialog.getByRole('button', { name: '扫描仓库' }).click();
  await expect(dialog.locator('.inline-error--block')).toBeVisible();
  await expect(dialog.locator('.inline-error--block')).toContainText('扫描没有完成');

  await dialog.locator('#source-reference').fill('acme/skillbook');
  await dialog.getByRole('button', { name: '扫描仓库' }).click();
  await expect(dialog.locator('.source-review')).toBeVisible({ timeout: 30_000 });
  await expect(dialog.locator('.candidate-head__title')).toHaveText('扫描到 2 个技能');
  await expect(dialog.locator('.candidate')).toHaveCount(2);
  await expect(dialog).not.toContainText('作用域');
  await expect(dialog).not.toContainText('仅纳入');
  await expect(dialog.locator('.candidate button.checkbox[aria-checked="true"]')).toHaveCount(0);

  const dailyCandidate = dialog.locator('.candidate').filter({ hasText: 'daily-brief' });
  await dailyCandidate.locator('label.candidate__name').click();
  await expect(dialog.getByRole('button', { name: '收录 1 个技能' })).toBeEnabled();
  await dialog.getByRole('button', { name: '收录 1 个技能' }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });

  await expect
    .poll(async () => {
      const snapshot = await readSnapshot(page);
      return snapshot.sources.length === 1 && snapshot.skills.some((skill) => skill.name === 'daily-brief');
    })
    .toBe(true);
  let snapshot = await readSnapshot(page);
  const source = snapshot.sources[0]!;
  const dailyBrief = snapshot.skills.find((skill) => skill.name === 'daily-brief')!;
  expect(snapshot.skills.some((skill) => skill.name === 'release-notes')).toBe(false);
  expect(source.installedSkillNames).toEqual(['daily-brief']);
  expect(source.lastCommit).toBe(commit1);
  expect(source.uninstalledUpstreamCount).toBe(1);
  expect(dailyBrief.remote?.commit).toBe(commit1);
  const dailyBriefHome = dailyBrief.homePath;

  // The source card tells the truth about what is installed and what is not.
  let sourceCard = page.locator('.source-card').filter({ hasText: 'acme/skillbook' });
  await expect(sourceCard).toBeVisible();
  await expect(sourceCard).toContainText('daily-brief');
  await expect(sourceCard).toContainText('共 2 个技能 · 已在书架 1 · 未收录 1');
  // Expanding the source directory reveals every skill in the complete repository.
  await sourceCard.locator('.source-catalog__toggle').click();
  await expect(sourceCard.locator('.catalog-item')).toHaveCount(2);
  await expect(sourceCard.locator('.catalog-item .candidate__meta')).toHaveCount(0);
  await expect(sourceCard.locator('.catalog-item').filter({ hasText: 'daily-brief' })).toContainText('已在书架');
  await expect(sourceCard.locator('.catalog-item').filter({ hasText: 'release-notes' })).toBeVisible();

  await openNav(page, '库存');
  await waitForInventory(page, 2);
  await expect(skillRow(page, 'daily-brief').locator('.origin-tag')).toHaveText('远端');
  await expect(skillRow(page, 'daily-brief')).toContainText('acme/skillbook');
  await expect(skillRow(page, 'release-notes')).toHaveCount(0);
  await expect(skillRow(page, 'local-notebook')).toBeVisible();

  // Activate the remote skill; the link must point at its managed Home.
  await skillRow(page, 'daily-brief').getByRole('button', { name: /DSH · daily-brief：未启用/ }).click();
  await expect(
    skillRow(page, 'daily-brief').getByRole('button', { name: /DSH · daily-brief：已启用并验证生效/ }),
  ).toBeVisible();
  const dshLink = path.join(env.home, '.dsh', 'skills', 'daily-brief');
  expect(await fs.realpath(dshLink)).toBe(await fs.realpath(dailyBriefHome));

  // Upstream changes: update an installed skill and add a new one. The refresh
  // updates the Home behind the existing activation but never auto-installs the newcomer.
  await fixture.skill('skills', 'daily-brief', { description: 'Updated daily brief from upstream.' });
  await fixture.skill('skills', 'weekly-digest', { description: 'A weekly digest, new upstream.' });
  const commit2 = await fixture.commit('update daily brief and add weekly digest');
  await page.getByRole('button', { name: '立即刷新全部来源' }).click();
  await expect
    .poll(async () => (await readSnapshot(page)).skills.find((skill) => skill.name === 'daily-brief')?.remote?.commit)
    .toBe(commit2);
  await expect
    .poll(async () => (await readSnapshot(page)).skills.some((skill) => skill.name === 'weekly-digest'))
    .toBe(false);
  await expect.poll(async () => (await readSnapshot(page)).sources[0]?.uninstalledUpstreamCount).toBe(2);
  await expect(fs.readFile(path.join(dailyBriefHome, 'SKILL.md'), 'utf8')).resolves.toContain(
    'Updated daily brief from upstream.',
  );
  expect(await fs.realpath(dshLink)).toBe(await fs.realpath(dailyBriefHome));

  await openNav(page, '库存');
  await expect(skillRow(page, 'daily-brief')).toContainText('Updated daily brief from upstream.');
  await expect(skillRow(page, 'weekly-digest')).toHaveCount(0);
  await expect(
    skillRow(page, 'daily-brief').getByRole('button', { name: /DSH · daily-brief：已启用并验证生效/ }),
  ).toBeVisible();

  // Re-open the same source to install only the newly added upstream skill.
  await openNav(page, '来源');
  await expect(page.locator('.source-card')).toContainText('共 3 个技能 · 已在书架 1 · 未收录 2');
  await page.locator('.page-head .btn--primary').click();
  dialog = page.locator('.dialog-content');
  await dialog.locator('#source-reference').fill('acme/skillbook');
  await dialog.getByRole('button', { name: '扫描仓库' }).click();
  await expect(dialog.locator('.source-review')).toBeVisible({ timeout: 30_000 });
  await expect(dialog).toContainText('这个仓库已经是一个远端来源');
  await expect(dialog.locator('.candidate')).toHaveCount(3);
  const existingDaily = dialog.locator('.candidate').filter({ hasText: 'daily-brief' });
  await expect(existingDaily).toContainText('已在书架');
  await expect(existingDaily.locator('button.checkbox')).toBeDisabled();
  await expect(dialog.locator('.candidate button.checkbox[aria-checked="true"]')).toHaveCount(0);
  const weeklyCandidate = dialog.locator('.candidate').filter({ hasText: 'weekly-digest' });
  await weeklyCandidate.locator('label.candidate__name').click();
  await expect(dialog).not.toContainText('仅纳入');
  await dialog.getByRole('button', { name: '收录 1 个技能' }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  await expect
    .poll(async () => {
      const current = await readSnapshot(page);
      return current.skills.some((skill) => skill.name === 'weekly-digest') &&
        current.skills.some((skill) => skill.name === 'daily-brief') &&
        !current.skills.some((skill) => skill.name === 'release-notes');
    })
    .toBe(true);
  snapshot = await readSnapshot(page);
  const weeklyDigest = snapshot.skills.find((skill) => skill.name === 'weekly-digest')!;
  expect(weeklyDigest.remote?.commit).toBe(commit2);
  await expect(fs.readFile(path.join(weeklyDigest.homePath, 'SKILL.md'), 'utf8')).resolves.toContain(
    'A weekly digest, new upstream.',
  );

  // Both local edits and upstream changes on the same skill produce a conflict.
  // Adopting upstream requires an explicit destructive confirmation.
  const localEdit = '\n\nLocal edit: keep my careful wording.\n';
  await fs.appendFile(path.join(dailyBriefHome, 'SKILL.md'), localEdit, 'utf8');
  await fixture.skill('skills', 'daily-brief', { description: 'Third daily brief from upstream.' });
  const commit3 = await fixture.commit('change daily brief again');
  await page.getByRole('button', { name: '立即刷新全部来源' }).click();
  await expect
    .poll(async () => {
      const current = await readSnapshot(page);
      return current.issues.some(
        (issue) => issue.status === 'open' && issue.kind === 'conflict' && issue.skillName === 'daily-brief',
      );
    })
    .toBe(true);
  // The local edit was protected rather than silently overwritten.
  await expect(fs.readFile(path.join(dailyBriefHome, 'SKILL.md'), 'utf8')).resolves.toContain(localEdit.trim());

  // Source issues surface inside the skill inspector, where the skill's own
  // files live. Adopting upstream still asks for a destructive confirmation.
  await openNav(page, '库存');
  await skillRow(page, 'daily-brief').locator('.skill-row__main').click();
  const dailyInspector = page.locator('.inspector-dock .inspector');
  await expect(dailyInspector).toBeVisible();
  const conflictCard = dailyInspector.locator('.source-issue').filter({ hasText: 'daily-brief' });
  await expect(conflictCard).toBeVisible();
  await expect(conflictCard).toContainText('本地改动与上游更新冲突');
  await conflictCard.getByRole('button', { name: /采用上游/ }).click();
  const adoptConfirm = page.getByRole('alertdialog');
  await expect(adoptConfirm).toBeVisible();
  await expect(adoptConfirm).toContainText('采用上游版本？');
  await expect(adoptConfirm).toContainText('覆盖后，本地改动无法找回');
  await adoptConfirm.getByRole('button', { name: '采用上游并覆盖' }).click();
  await expect(adoptConfirm).toBeHidden();
  await expect(conflictCard).toHaveCount(0);
  await expect
    .poll(async () => {
      const current = await readSnapshot(page);
      const skill = current.skills.find((item) => item.name === 'daily-brief');
      return skill?.status === 'ready' && skill.remote?.commit === commit3;
    })
    .toBe(true);
  const adopted = await fs.readFile(path.join(dailyBriefHome, 'SKILL.md'), 'utf8');
  expect(adopted).toContain('Third daily brief from upstream.');
  expect(adopted).not.toContain('Local edit: keep my careful wording.');
  expect(await fs.realpath(dshLink)).toBe(await fs.realpath(dailyBriefHome));

  // A local-only edit is surfaced as drift; keep-local settles it quietly and
  // preserves the edited Home while pausing automatic updates for that skill.
  const weeklyEdit = '\n\nLocal weekly note: keep this paragraph.\n';
  await fs.appendFile(path.join(weeklyDigest.homePath, 'SKILL.md'), weeklyEdit, 'utf8');
  await page.getByRole('button', { name: '立即刷新全部来源' }).click();
  await expect
    .poll(async () => {
      const current = await readSnapshot(page);
      return current.issues.some(
        (issue) => issue.status === 'open' && issue.kind === 'drift' && issue.skillName === 'weekly-digest',
      );
    })
    .toBe(true);
  await skillRow(page, 'weekly-digest').locator('.skill-row__main').click();
  const weeklyInspector = page.locator('.inspector-dock .inspector');
  await expect(weeklyInspector).toContainText('weekly-digest');
  const driftCard = weeklyInspector.locator('.source-issue').filter({ hasText: 'weekly-digest' });
  await expect(driftCard).toBeVisible();
  await expect(driftCard).toContainText('本地改动');
  await driftCard.getByRole('button', { name: '保留本地', exact: true }).click();
  await expect(driftCard).toHaveCount(0);
  await expect
    .poll(async () => {
      const skill = (await readSnapshot(page)).skills.find((item) => item.name === 'weekly-digest');
      return skill?.status === 'local-retained';
    })
    .toBe(true);
  await expect(fs.readFile(path.join(weeklyDigest.homePath, 'SKILL.md'), 'utf8')).resolves.toContain(
    'Local weekly note: keep this paragraph.',
  );
  snapshot = await readSnapshot(page);
  expect(snapshot.issues.some((issue) => issue.status === 'open')).toBe(false);

  // Removing a source that still contains local changes requires a second,
  // explicit destructive confirmation and lists exactly which skills are at risk.
  await openNav(page, '来源');
  sourceCard = page.locator('.source-card').filter({ hasText: 'acme/skillbook' });
  await sourceCard.getByRole('button', { name: '移除来源…' }).click();
  const removeConfirm = page.getByRole('alertdialog');
  await expect(removeConfirm).toBeVisible();
  await expect(removeConfirm).toContainText('本地改动');
  await expect(removeConfirm).toContainText('weekly-digest');
  await expect(removeConfirm.getByRole('button', { name: '移除来源并删除本地改动' })).toBeVisible();
  await removeConfirm.getByRole('button', { name: '移除来源并删除本地改动' }).click();
  await expect(removeConfirm).toBeHidden({ timeout: 30_000 });
  await expect(page.locator('.source-card')).toHaveCount(0);
  await expect(page.locator('.empty-state--sources')).toContainText('还没有远端来源');
  await expect
    .poll(async () => {
      const current = await readSnapshot(page);
      return current.sources.length === 0 && current.skills.every((skill) => skill.origin === 'local');
    })
    .toBe(true);

  await expect(fs.lstat(dailyBriefHome)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.lstat(weeklyDigest.homePath)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.lstat(dshLink)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.readFile(path.join(env.skillsDir, 'local-notebook', 'SKILL.md'), 'utf8')).resolves.toContain(
    'local-notebook',
  );
  await openNav(page, '库存');
  await expect(skillRow(page, 'local-notebook')).toBeVisible();
  await expect(skillRow(page, 'daily-brief')).toHaveCount(0);
  await expect(skillRow(page, 'weekly-digest')).toHaveCount(0);
  expect(session.errors).toEqual([]);
});
