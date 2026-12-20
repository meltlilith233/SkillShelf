import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  createE2EEnvironment,
  launchApp,
  readSnapshot,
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

test('adopting the upstream version requires confirmation: cancel keeps local edits and the issue, confirm overwrites', async () => {
  test.setTimeout(120_000);
  const env = await createE2EEnvironment();
  const fixture = await GitFixture.create(path.join(env.root, 'remotes', 'skillbook'));
  await fixture.skill('skills', 'daily-brief', { description: 'Initial upstream briefing.' });
  await fixture.commit('initial upstream skill');
  env.remoteMap['acme/skillbook'] = fixture.dir;
  env.env.SKILLSHELF_GIT_REMOTE_MAP = JSON.stringify(env.remoteMap);

  session = await launchApp(env);
  const { page } = session;
  await waitForInventory(page, 0);

  // Install the remote skill through the real sources flow.
  await openNav(page, '来源');
  await page.locator('.page-head .btn--primary').click();
  const dialog = page.locator('.dialog-content');
  await expect(dialog).toBeVisible();
  await dialog.locator('#source-reference').fill('acme/skillbook');
  await dialog.getByRole('button', { name: '扫描仓库' }).click();
  await expect(dialog.locator('.source-review')).toBeVisible({ timeout: 30_000 });
  const candidate = dialog.locator('.candidate').filter({ hasText: 'daily-brief' });
  await candidate.locator('label.candidate__name').click();
  await dialog.getByRole('button', { name: '收录 1 个技能' }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  await expect
    .poll(async () => (await readSnapshot(page)).skills.some((skill) => skill.name === 'daily-brief'))
    .toBe(true);
  const installed = (await readSnapshot(page)).skills.find((skill) => skill.name === 'daily-brief')!;
  const home = installed.homePath;

  // Local edits plus an upstream change produce a conflict issue whose action is adopt-upstream.
  const localEdit = '\n\nLocal hand-polished paragraph that must survive until confirmed.\n';
  await fs.appendFile(path.join(home, 'SKILL.md'), localEdit, 'utf8');
  await fixture.skill('skills', 'daily-brief', { description: 'Rewritten upstream briefing.' });
  const upstreamCommit = await fixture.commit('rewrite upstream briefing');
  await page.getByRole('button', { name: '立即刷新全部来源' }).click();

  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const issue = snap.issues.find(
        (item) => item.status === 'open' && item.kind === 'conflict' && item.skillName === 'daily-brief',
      );
      return Boolean(issue && issue.actions.some((action) => action.id === 'adopt-upstream'));
    })
    .toBe(true);
  const conflictSnapshot = await readSnapshot(page);
  const issueBefore = conflictSnapshot.issues.find(
    (item) => item.status === 'open' && item.kind === 'conflict' && item.skillName === 'daily-brief',
  )!;
  const skillBefore = conflictSnapshot.skills.find((skill) => skill.name === 'daily-brief')!;
  expect(skillBefore.status).toBe('conflict');
  expect(skillBefore.remote?.commit).not.toBe(upstreamCommit);
  await expect(fs.readFile(path.join(home, 'SKILL.md'), 'utf8')).resolves.toContain(localEdit.trim());
  await expect(fs.readFile(path.join(home, 'SKILL.md'), 'utf8')).resolves.not.toContain(
    'Rewritten upstream briefing.',
  );

  // Open the issue in the skill inspector (the remote skill awaits in 全部 until enabled).
  await openNav(page, '技能库');
  await selectScope(page, '全部');
  await waitForInventory(page, 1);
  await skillRow(page, 'daily-brief').locator('.skill-row__main').click();
  const inspector = page.locator('.inspector-dock .inspector');
  await expect(inspector).toBeVisible();
  await expect(inspector.locator('.insp-name')).toHaveText('daily-brief');
  const issueCard = inspector.locator('.attention').filter({ hasText: 'daily-brief' });
  await expect(issueCard).toBeVisible();
  await expect(issueCard.locator('.attention__title')).toContainText('本地改动与上游更新冲突');

  // Clicking the destructive action opens the confirmation before any overwrite happens.
  await issueCard.getByRole('button', { name: '采用上游…', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: '采用上游版本？' });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('覆盖后，本地改动无法找回');
  await expect(confirm.getByRole('button', { name: '采用上游并覆盖' })).toBeVisible();
  await expect(fs.readFile(path.join(home, 'SKILL.md'), 'utf8')).resolves.toContain(localEdit.trim());
  await expect(fs.readFile(path.join(home, 'SKILL.md'), 'utf8')).resolves.not.toContain(
    'Rewritten upstream briefing.',
  );
  const duringConfirm = await readSnapshot(page);
  expect(duringConfirm.issues.find((item) => item.id === issueBefore.id)?.status).toBe('open');
  expect(duringConfirm.skills.find((skill) => skill.name === 'daily-brief')?.status).toBe('conflict');

  // Cancel leaves local content and the issue untouched.
  await confirm.getByRole('button', { name: '先保留本地' }).click();
  await expect(confirm).toBeHidden();
  await expect(issueCard).toBeVisible();
  await expect(fs.readFile(path.join(home, 'SKILL.md'), 'utf8')).resolves.toContain(localEdit.trim());
  await expect(fs.readFile(path.join(home, 'SKILL.md'), 'utf8')).resolves.not.toContain(
    'Rewritten upstream briefing.',
  );
  const afterCancel = await readSnapshot(page);
  expect(afterCancel.issues.find((item) => item.id === issueBefore.id)?.status).toBe('open');
  const skillAfterCancel = afterCancel.skills.find((skill) => skill.name === 'daily-brief')!;
  expect(skillAfterCancel.status).toBe('conflict');
  expect(skillAfterCancel.remote?.commit).toBe(skillBefore.remote?.commit);

  // Confirming overwrites the local content with the upstream version and resolves the issue.
  await issueCard.getByRole('button', { name: '采用上游…', exact: true }).click();
  const confirmAgain = page.getByRole('alertdialog', { name: '采用上游版本？' });
  await expect(confirmAgain).toBeVisible();
  await confirmAgain.getByRole('button', { name: '采用上游并覆盖' }).click();
  await expect(confirmAgain).toBeHidden({ timeout: 30_000 });
  await expect(issueCard).toHaveCount(0);
  await expect
    .poll(async () => {
      const snap = await readSnapshot(page);
      const issue = snap.issues.find((item) => item.id === issueBefore.id);
      const skill = snap.skills.find((item) => item.name === 'daily-brief');
      return [issue?.status, skill?.status, skill?.remote?.commit];
    })
    .toEqual(['resolved', 'ready', upstreamCommit]);
  const finalContent = await fs.readFile(path.join(home, 'SKILL.md'), 'utf8');
  expect(finalContent).toContain('Rewritten upstream briefing.');
  expect(finalContent).not.toContain('Local hand-polished paragraph');
  const finalSnapshot = await readSnapshot(page);
  expect(
    finalSnapshot.issues.some((item) => item.status === 'open' && item.kind === 'conflict' && item.skillName === 'daily-brief'),
  ).toBe(false);
  expect(session.errors).toEqual([]);
});
