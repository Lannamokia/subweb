/**
 * Playwright 共用：用路由拦截模拟 Rust 后端（remote 模式），
 * 无需真实后端即可测试登录页、项目切换、退出登录与弹窗。
 */
import type { Page } from '@playwright/test';

export interface MockRemoteProject {
  id: string;
  name: string;
  role: 'owner' | 'editor' | 'viewer';
  revision: number;
  lineCount: number;
  updatedAt: number;
  coverVersion?: number;
}

export const MOCK_USER = {
  id: 'user-1',
  username: 'admin',
  displayName: '管理员',
  isAdmin: true,
  csrfToken: 'csrf-token-1',
};

export const TEST_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

export const MOCK_PROJECTS: MockRemoteProject[] = [
  { id: 'p1', name: '项目一', role: 'owner', revision: 1, lineCount: 1, updatedAt: 1 },
  { id: 'p2', name: '项目二', role: 'editor', revision: 1, lineCount: 1, updatedAt: 2 },
];

export function snapshotFor(project: MockRemoteProject, text: string) {
  return {
    meta: {
      id: project.id,
      name: project.name,
      chineseStyle: 'Default',
      foreignStyle: 'Default',
      scriptInfo: {},
      extraSections: [],
      createdBy: 'admin',
      watermarkEnabled: false,
      auditEnabled: false,
    },
    styles: [],
    speakers: [],
    lines: [
      {
        id: `${project.id}-line-1`,
        comment: false,
        layer: 0,
        startMs: 0,
        endMs: 2000,
        style: 'Default',
        actor: '',
        marginL: 0,
        marginR: 0,
        marginV: 0,
        effect: '',
        text,
        version: 1,
        updatedBy: 'admin',
        updatedAt: 0,
      },
    ],
    revision: 1,
    media: {
      state: 'none',
      progress: 0,
      backend: 'none',
      durationMs: 0,
      width: 0,
      height: 0,
      fps: 0,
      tracks: [],
    },
  };
}

const FOUR_PROFILES = [
  ['1–4 人高清', 10, 4, 128],
  ['5–8 人均衡', 20, 8, 128],
  ['9–12 人省流', 30, 12, 128],
  ['13–20 人多人', 40, 20, 96],
].map(([name, sortOrder, audienceMax, audioKbps], index) => ({
  id: `profile-${index + 1}`,
  name: name as string,
  description: `${name} 描述`,
  enabled: true,
  sortOrder: sortOrder as number,
  renditions: [
    { height: 1080, videoKbps: 8000, maxrateKbps: 8800, bufsizeKbps: 16000 },
    { height: 720, videoKbps: 4000, maxrateKbps: 4400, bufsizeKbps: 8000 },
    { height: 540, videoKbps: 2000, maxrateKbps: 2200, bufsizeKbps: 4000 },
    { height: 360, videoKbps: 800, maxrateKbps: 880, bufsizeKbps: 1600 },
  ],
  audioKbps: audioKbps as number,
  audienceMax: audienceMax as number,
  qsvLowPower: 'auto' as const,
  isBuiltin: true,
  createdAt: 0,
  updatedAt: 0,
  bandwidth: {
    highestVideoKbps: 8000,
    audioKbps: audioKbps as number,
    singleNominalKbps: 8128,
    singleOverheadMbps: 8.53,
    audienceMax: audienceMax as number,
    estimatedTotalMbps: 34.1,
    warnings: [],
  },
}));

export interface MockRemoteOptions {
  projects?: MockRemoteProject[];
  password?: string;
  profiles?: unknown[];
  /** false 时模拟非管理员用户（默认 true） */
  admin?: boolean;
}

/** 拦截 /api/*，返回可控的会话/项目/快照/档位。 */
export async function mockRemoteApi(page: Page, options: MockRemoteOptions = {}) {
  const projects = options.projects ?? MOCK_PROJECTS;
  const password = options.password ?? 'secret';
  const profiles = options.profiles ?? FOUR_PROFILES;
  const user = { ...MOCK_USER, isAdmin: options.admin !== false };
  let loggedIn = false;

  const json = (body: unknown, status = 200) => ({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });

  await page.route('**/api/me', (route) =>
    route.fulfill(
      loggedIn
        ? json({ user })
        : json({ error: { code: 'AUTH_REQUIRED', message: '未登录' } }, 401),
    ),
  );
  await page.route('**/api/auth/login', (route) => {
    const body = route.request().postDataJSON() as { username?: string; password?: string };
    if (body?.username === user.username && body?.password === password) {
      loggedIn = true;
      return route.fulfill(json({ user }));
    }
    return route.fulfill(
      json({ error: { code: 'BAD_CREDENTIALS', message: '用户名或密码错误' } }, 401),
    );
  });
  await page.route('**/api/auth/logout', (route) => {
    loggedIn = false;
    return route.fulfill(json({ ok: true }));
  });
  await page.route('**/api/transcode-profiles', (route) => route.fulfill(json(profiles)));
  // 模拟后端默认不提供硬件探测接口，用于覆盖明确的降级提示。
  await page.route('**/api/transcoder/**', (route) =>
    route.fulfill(json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404)),
  );
  // 对象存储接口同样未实现：默认 404
  await page.route('**/api/admin/storage**', (route) =>
    route.fulfill(json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404)),
  );
  await page.route('**/api/projects/storage-availability', (route) =>
    route.fulfill(json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404)),
  );
  await page.route('**/api/projects/*/storage', (route) =>
    route.fulfill(json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404)),
  );
  await page.route('**/api/projects/*/media/uploads**', (route) =>
    route.fulfill(json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404)),
  );
  await page.route('**/api/projects/*/cover*', (route) => {
    const match = /\/api\/projects\/([^/]+)\/cover/.exec(route.request().url());
    const project = projects.find((item) => item.id === match?.[1]);
    if (!project) return route.fulfill(json({ error: { message: 'not found' } }, 404));
    if (route.request().method() === 'PUT') {
      project.coverVersion = (project.coverVersion ?? 0) + 1;
      return route.fulfill(json({ coverVersion: project.coverVersion }));
    }
    return route.fulfill({ contentType: 'image/png', body: TEST_PIXEL_PNG });
  });
  await page.route('**/api/projects/*/media', (route) => {
    const match = /\/api\/projects\/([^/]+)\/media/.exec(route.request().url());
    const project = projects.find((item) => item.id === match?.[1]);
    return route.fulfill(
      project
        ? json(snapshotFor(project, '').media)
        : json({ error: { message: 'not found' } }, 404),
    );
  });
  for (const project of projects) {
    const text = project.id === 'p1' ? '项目一的第一行' : `${project.name}的字幕行`;
    void page.route(`**/api/projects/${project.id}`, (route) =>
      route.fulfill(json(snapshotFor(project, text))),
    );
  }
  await page.route('**/api/projects', (route) => route.fulfill(json(projects)));
  return {
    setLoggedIn(value: boolean) {
      loggedIn = value;
    },
    isLoggedIn() {
      return loggedIn;
    },
  };
}

/** 以 remote 模式打开应用并完成登录，始终停留在项目海报墙。 */
export async function loginViaUi(
  page: Page,
  { expectChoose = true }: { expectChoose?: boolean } = {},
) {
  await page.goto('/');
  await page.getByTestId('remote-username').fill(MOCK_USER.username);
  await page.getByTestId('remote-password').fill('secret');
  await page.getByTestId('login-submit').click();
  if (expectChoose) {
    await page.getByTestId('project-choose').waitFor();
  }
}

/** 强制 remote 模式（运行期开关），在应用脚本前注入。 */
export async function forceRemoteMode(page: Page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('subweb-service', 'remote');
    } catch {
      /* ignore */
    }
  });
}
