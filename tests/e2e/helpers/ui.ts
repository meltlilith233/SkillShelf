import { expect, type Locator, type Page } from '@playwright/test';

function exact(value: string): RegExp {
  return new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
}

export function skillRow(page: Page, name: string) {
  return page.locator('.skill-row').filter({
    has: page.locator('.skill-row__name', { hasText: exact(name) }),
  });
}

export function agentRow(page: Page, scope: Locator, name: string) {
  return scope.locator('.agent-row').filter({
    has: page.locator('.agent-row__name', { hasText: exact(name) }),
  });
}

export async function openNav(page: Page, label: string): Promise<void> {
  await page
    .locator('.nav-item')
    .filter({ has: page.locator('.nav-item__label', { hasText: exact(label) }) })
    .click();
  await expect(page.locator('.app-main .display-title')).toBeVisible();
}

export async function selectScope(page: Page, label: string): Promise<void> {
  await page
    .locator('.scope-switch__item')
    .filter({ has: page.locator('.scope-switch__label', { hasText: exact(label) }) })
    .click();
  await expect(page.locator('.scope-switch__item[aria-pressed="true"]')).toContainText(label);
}

export async function addWorkspace(page: Page, workspacePath: string, name: string): Promise<void> {
  const openButton =
    (await page.locator('.page-head__actions').getByRole('button', { name: '添加工作区' }).count()) > 0
      ? page.locator('.page-head__actions').getByRole('button', { name: '添加工作区' })
      : page.getByRole('button', { name: '添加工作区' }).first();
  await openButton.click();
  const dialog = page.getByRole('dialog', { name: '添加工作区' });
  await expect(dialog).toBeVisible();
  await dialog.locator('#workspace-path').fill(workspacePath);
  await dialog.locator('#workspace-name').fill(name);
  await dialog.getByRole('button', { name: '添加工作区', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.scope-switch__item[aria-pressed="true"]')).toContainText(name);
}
