import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  createE2EEnvironment,
  launchApp,
  seedLocalSkill,
  type E2ESession,
} from './helpers/app';
import { skillRow } from './helpers/ui';
import { writeSkill } from '../helpers/fixtures';

let session: E2ESession | null = null;

test.afterEach(async () => {
  await session?.close();
  session = null;
});

test('a 500-skill shelf virtualizes its rows, scrolls to the end, and keeps search and activation correct', async () => {
  test.setTimeout(120_000);
  const env = await createE2EEnvironment();
  await seedLocalSkill(env, 'quiet-notes', { description: 'A normal local skill beside the large shelf.' });
  const topics = ['release', 'review', 'design', 'notes', 'research', 'writing', 'testing', 'planning'];
  for (let batchStart = 0; batchStart < 500; batchStart += 50) {
    await Promise.all(
      Array.from({ length: Math.min(50, 500 - batchStart) }, (_, offset) => {
        const index = batchStart + offset;
        const name = `bench-skill-${String(index + 1).padStart(3, '0')}`;
        return writeSkill(env.skillsDir, name, {
          description: `${topics[index % topics.length]} helper number ${index + 1} for a large, quiet bookshelf.`,
        });
      }),
    );
  }

  session = await launchApp(env);
  const { page } = session;
  await page.waitForSelector('.app-shell');
  await expect.poll(() => page.locator('.result-count').textContent()).toBe('共 501 个技能');
  await expect.poll(() => page.locator('.skill-row').count()).toBeGreaterThan(0);
  const initialRows = await page.locator('.skill-row').count();
  expect(initialRows).toBeLessThan(80);
  await expect(skillRow(page, 'bench-skill-001')).toBeVisible();

  // Scrolling to the bottom mounts the real last rows and unmounts the first.
  await page.locator('.app-main').evaluate((element) => {
    element.scrollTo({ top: element.scrollHeight, behavior: 'instant' });
  });
  await page.waitForTimeout(200);
  await page.locator('.app-main').evaluate((element) => {
    element.scrollTo({ top: element.scrollHeight, behavior: 'instant' });
  });
  await expect(skillRow(page, 'bench-skill-500')).toBeVisible();
  await expect.poll(() => skillRow(page, 'bench-skill-001').count()).toBe(0);

  // A bookmark on a virtualized row writes the real link for that skill.
  const bottomRow = skillRow(page, 'bench-skill-500');
  await bottomRow.getByRole('button', { name: /Claude · bench-skill-500：未启用/ }).click();
  await expect(
    bottomRow.getByRole('button', { name: /Claude · bench-skill-500：已启用并验证生效/ }),
  ).toBeVisible();
  const link = path.join(env.home, '.claude', 'skills', 'bench-skill-500');
  expect(await fs.realpath(link)).toBe(await fs.realpath(path.join(env.skillsDir, 'bench-skill-500')));

  // Search from the top narrows to one row, then clearing restores the windowed shelf.
  await page.locator('.app-main').evaluate((element) => {
    element.scrollTo({ top: 0, behavior: 'instant' });
  });
  await page.locator('.app-main .display-title').click();
  await page.keyboard.press('/');
  await expect(page.locator('#inventory-search')).toBeFocused();
  await page.keyboard.type('bench-skill-417');
  await expect(page.locator('.result-count')).toHaveText('显示 1 / 501 个技能');
  await expect(skillRow(page, 'bench-skill-417')).toBeVisible();
  await expect(page.locator('.skill-row')).toHaveCount(1);

  await page.locator('.search-field__clear').click();
  await expect(page.locator('.result-count')).toHaveText('共 501 个技能');
  await expect.poll(() => page.locator('.skill-row').count()).toBeLessThan(80);
  await expect(skillRow(page, 'bench-skill-001')).toBeVisible();

  // 100 narrowed matches still use the virtualized path; the end is reachable.
  await page.locator('#inventory-search').fill('bench-skill-4');
  await expect(page.locator('.result-count')).toHaveText('显示 100 / 501 个技能');
  await expect.poll(() => page.locator('.skill-row').count()).toBeLessThan(40);
  await expect(skillRow(page, 'bench-skill-400')).toBeVisible();
  await page.locator('.app-main').evaluate((element) => {
    element.scrollTo({ top: element.scrollHeight, behavior: 'instant' });
  });
  // Rows are measured on mount; after their real heights settle, reaching for
  // the bottom once more lands on the last row (as a user's next scroll does).
  await page.waitForTimeout(300);
  await page.locator('.app-main').evaluate((element) => {
    element.scrollTo({ top: element.scrollHeight, behavior: 'instant' });
  });
  await expect(skillRow(page, 'bench-skill-499')).toBeVisible();
  await expect(skillRow(page, 'bench-skill-499')).toBeInViewport();

  // Opening and closing the inspector from a virtualized row keeps keyboard focus coherent.
  await skillRow(page, 'bench-skill-499').locator('.skill-row__main').click();
  await expect(page.locator('.inspector-dock .inspector')).toBeVisible();
  await expect(page.locator('.insp-name')).toHaveText('bench-skill-499');
  await page.keyboard.press('Escape');
  await expect(page.locator('.inspector')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.getAttribute('data-skill-row')))).toBe(
    true,
  );
  expect(session.errors).toEqual([]);
});
