import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './test';
import { createDedicatedProject, enterAuthenticatedGallery } from './gallery';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';

test('remote 隔离：即使已有项目，helper 也始终新建本项目', async ({ context, page }) => {
  const login = await context.request.post('/api/auth/login', {
    data: { username, password },
  });
  expect(login.ok()).toBeTruthy();
  const csrf = ((await login.json()) as { user: { csrfToken: string } }).user.csrfToken;
  const headers = { 'X-CSRF-Token': csrf };
  const seedName = `isolation-seed-${Date.now()}`;
  const preview = await context.request.post('/api/projects/import-preview', {
    headers,
    data: { name: seedName, ass: readFileSync(resolve('fixtures/sample.ass'), 'utf8') },
  });
  expect(preview.ok()).toBeTruthy();
  const uploadId = ((await preview.json()) as { uploadId: string }).uploadId;
  const seed = await context.request.post('/api/projects', {
    headers,
    data: {
      name: seedName,
      uploadId,
      chineseStyle: '中文',
      foreignStyle: '外文',
    },
  });
  expect(seed.ok()).toBeTruthy();
  const seedId = ((await seed.json()) as { id: string }).id;
  const before = (await (await context.request.get('/api/projects')).json()) as {
    id: string;
  }[];
  const beforeIds = new Set(before.map((project) => project.id));

  await enterAuthenticatedGallery(page);

  expect(beforeIds.has(seedId)).toBe(true);
  const first = await createDedicatedProject(page);
  expect(first).not.toBe(seedId);
  expect(beforeIds.has(first)).toBe(false);
  const afterFirst = (await (await context.request.get('/api/projects')).json()) as {
    id: string;
  }[];
  expect(afterFirst).toHaveLength(before.length + 1);
  expect(afterFirst.some((project) => project.id === first)).toBe(true);

  await page.getByRole('button', { name: '文件' }).click();
  await page.getByRole('button', { name: '退出到项目画廊' }).click();
  await expect(page.getByTestId('project-gallery')).toBeVisible({ timeout: 30_000 });

  const second = await createDedicatedProject(page);
  expect(second).not.toBe(first);
  const afterSecond = (await (await context.request.get('/api/projects')).json()) as {
    id: string;
  }[];
  expect(afterSecond).toHaveLength(before.length + 2);
  expect(afterSecond.some((project) => project.id === second)).toBe(true);
  expect(afterSecond.some((project) => project.id === first)).toBe(true);
});
