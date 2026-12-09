import { defineConfig, devices } from '@playwright/test';

/**
 * Remote 集成测试：需要先启动 Rust 后端（APP_ROLE=all/web）并让它提供
 * VITE_API_MODE=remote 构建的 dist。通过 SUBWEB_REMOTE_BASE 指定地址。
 */
/**
 * H.264 视频 E2E（竖排真实画面）需要 proprietary codecs；Playwright 自带
 * Chromium 不含 H.264。设置 SUBWEB_CHROME_EXECUTABLE 指向本机 Chrome。
 */
const chromeExecutable = process.env.SUBWEB_CHROME_EXECUTABLE;
const launchOptions = chromeExecutable
  ? { executablePath: chromeExecutable, args: ['--no-sandbox'] }
  : undefined;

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
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], launchOptions },
    },
  ],
});
