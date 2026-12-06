import { defineConfig, devices } from '@playwright/test';

/**
 * Remote 集成测试：需要先启动 Rust 后端（APP_ROLE=all/web）并让它提供
 * VITE_API_MODE=remote 构建的 dist。通过 SUBWEB_REMOTE_BASE 指定地址。
 */
export default defineConfig({
  testDir: './tests/e2e-remote',
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: process.env.SUBWEB_REMOTE_BASE ?? 'http://127.0.0.1:8080',
    trace: 'retain-on-failure',
    viewport: { width: 1600, height: 950 },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
