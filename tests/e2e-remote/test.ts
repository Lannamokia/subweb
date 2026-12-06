/**
 * Remote E2E isolation:
 * - every test may only create new projects/users; helpers never enter an
 *   existing project;
 * - before/after snapshots compare user sets and pre-existing project
 *   fingerprints (revision, media, fonts, members, storage);
 * - teardown retries deletion of new projects (cancelling media first), then
 *   deletes new users by before/after ID diff and fails loudly on leftovers.
 */
import { test as base } from '@playwright/test';
import type { APIRequestContext, APIResponse } from '@playwright/test';

const username = process.env.SUBWEB_ADMIN_USER ?? 'admin';
const password = process.env.SUBWEB_ADMIN_PASSWORD ?? 'test-pass-123';

interface UserRow {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
  status: string;
  createdAt: number;
}

interface ProjectRow {
  id: string;
  name: string;
  role: string;
  revision: number;
  lineCount: number;
  coverVersion: number;
}

interface RemoteSnapshot {
  csrf: string;
  users: UserRow[];
  projects: ProjectRow[];
  fingerprints: Map<string, string>;
}

async function json<T>(response: APIResponse, label: string): Promise<T> {
  if (!response.ok()) {
    throw new Error(`${label}失败（HTTP ${response.status()}）: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

async function getJson(request: APIRequestContext, path: string): Promise<unknown> {
  const response = await request.get(path);
  if (response.status() === 404) return { status: 404 };
  return json(response, `GET ${path}`);
}

async function fingerprintProject(
  request: APIRequestContext,
  project: ProjectRow,
): Promise<string> {
  const media = (await getJson(request, `/api/projects/${project.id}/media`)) as {
    assetId?: string;
    storageBackend?: string;
    durationMs?: number;
    width?: number;
    height?: number;
  };
  const versions = (await getJson(
    request,
    `/api/projects/${project.id}/media/versions`,
  )) as Array<{
    assetId?: string;
    originalName?: string;
    createdAt?: number;
    width?: number;
    height?: number;
    durationMs?: number;
    profileName?: string;
    storageBackend?: string;
    active?: boolean;
  }>;
  const members = (await getJson(request, `/api/projects/${project.id}/members`)) as Array<{
    userId?: string;
    role?: string;
  }>;
  const fonts = (await getJson(request, `/api/projects/${project.id}/fonts`)) as Array<{
    id?: string;
    originalName?: string;
    family?: string | null;
    subfamily?: string | null;
    format?: string;
    size?: number;
    sha256?: string;
    uploadedBy?: string;
    createdAt?: number;
  }>;
  const attachments = (await getJson(
    request,
    `/api/projects/${project.id}/attachments`,
  )) as Array<{
    id?: string;
    kind?: string;
    name?: string;
    size?: number;
    available?: boolean;
  }>;
  const storage = await getJson(request, `/api/projects/${project.id}/storage`);
  return JSON.stringify({
    project: {
      name: project.name,
      role: project.role,
      revision: project.revision,
      lineCount: project.lineCount,
      coverVersion: project.coverVersion,
    },
    media: {
      assetId: media.assetId ?? null,
      storageBackend: media.storageBackend ?? null,
      durationMs: media.durationMs ?? null,
      width: media.width ?? null,
      height: media.height ?? null,
    },
    versions: Array.isArray(versions)
      ? versions.map((version) => ({
          assetId: version.assetId,
          originalName: version.originalName,
          createdAt: version.createdAt,
          width: version.width,
          height: version.height,
          durationMs: version.durationMs,
          profileName: version.profileName,
          storageBackend: version.storageBackend,
          active: version.active,
        }))
      : versions,
    members: Array.isArray(members)
      ? members.map((member) => ({ userId: member.userId, role: member.role }))
      : members,
    fonts: Array.isArray(fonts)
      ? fonts.map((font) => ({
          id: font.id,
          originalName: font.originalName,
          family: font.family,
          subfamily: font.subfamily,
          format: font.format,
          size: font.size,
          sha256: font.sha256,
          uploadedBy: font.uploadedBy,
          createdAt: font.createdAt,
        }))
      : fonts,
    attachments: Array.isArray(attachments)
      ? attachments.map((attachment) => ({
          id: attachment.id,
          kind: attachment.kind,
          name: attachment.name,
          size: attachment.size,
          available: attachment.available,
        }))
      : attachments,
    storage,
  });
}

async function snapshot(request: APIRequestContext): Promise<RemoteSnapshot> {
  const login = await request.post('/api/auth/login', { data: { username, password } });
  if (!login.ok()) {
    throw new Error(`remote 隔离夹具登录失败（HTTP ${login.status()}）`);
  }
  const body = (await login.json()) as { user: { csrfToken: string } };
  const users = await json<UserRow[]>(await request.get('/api/users'), '读取用户列表');
  const projects = await json<ProjectRow[]>(await request.get('/api/projects'), '读取项目列表');
  const fingerprints = new Map<string, string>();
  for (const project of projects) {
    fingerprints.set(project.id, await fingerprintProject(request, project));
  }
  return { csrf: body.user.csrfToken, users, projects, fingerprints };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function cancelAndDeleteProject(
  request: APIRequestContext,
  id: string,
  csrf: string,
): Promise<string | null> {
  await request.post(`/api/projects/${id}/media/cancel`, {
    headers: { 'X-CSRF-Token': csrf },
  });
  let lastError = '';
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await request.delete(`/api/projects/${id}`, {
      headers: { 'X-CSRF-Token': csrf },
    });
    if (response.ok() || response.status() === 404) return null;
    lastError = `HTTP ${response.status()}: ${await response.text()}`;
    await sleep(400 * (attempt + 1));
  }
  return lastError;
}

async function deleteUser(
  request: APIRequestContext,
  id: string,
  csrf: string,
): Promise<string | null> {
  let lastError = '';
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await request.delete(`/api/users/${id}`, {
      headers: { 'X-CSRF-Token': csrf },
    });
    if (response.ok() || response.status() === 404) return null;
    lastError = `HTTP ${response.status()}: ${await response.text()}`;
    if (response.status() < 500) return lastError;
    await sleep(400 * (attempt + 1));
  }
  return lastError;
}

function normalizedUsers(users: UserRow[]): string {
  return JSON.stringify(
    [...users].sort((a, b) => a.id.localeCompare(b.id)).map((user) => ({
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      isAdmin: user.isAdmin,
      status: user.status,
      createdAt: user.createdAt,
    })),
  );
}

function normalizedProject(project: ProjectRow): string {
  return JSON.stringify({
    id: project.id,
    name: project.name,
    role: project.role,
    revision: project.revision,
    lineCount: project.lineCount,
    coverVersion: project.coverVersion,
  });
}

async function cleanup(request: APIRequestContext, before: RemoteSnapshot): Promise<void> {
  const errors: string[] = [];
  const after = await snapshot(request);
  const beforeProjectIds = new Set(before.projects.map((project) => project.id));
  const beforeUserIds = new Set(before.users.map((user) => user.id));
  const newProjects = after.projects.filter((project) => !beforeProjectIds.has(project.id));
  const newUsers = after.users.filter((user) => !beforeUserIds.has(user.id));

  for (const project of newProjects) {
    const error = await cancelAndDeleteProject(request, project.id, after.csrf);
    if (error) errors.push(`删除新增项目 ${project.id}（${project.name}）失败：${error}`);
  }

  const projectsNow = await json<ProjectRow[]>(
    await request.get('/api/projects'),
    '复查项目列表',
  );
  const remaining = projectsNow.filter((project) => !beforeProjectIds.has(project.id));
  if (remaining.length > 0) {
    errors.push(
      `新增项目未清理干净：${remaining.map((project) => `${project.id}(${project.name})`).join(', ')}`,
    );
  }

  // Never delete a new user who owns/participates in a pre-existing project:
  // that would modify data the test never owned.
  let existingMembershipConflict = false;
  if (remaining.length === 0) {
    for (const project of before.projects) {
      const response = await request.get(`/api/projects/${project.id}/members`);
      if (!response.ok()) {
        errors.push(`读取既有项目成员失败 ${project.id}（HTTP ${response.status()}）`);
        existingMembershipConflict = true;
        continue;
      }
      const members = (await response.json()) as { userId: string }[];
      const foreign = members.filter((member) =>
        newUsers.some((user) => user.id === member.userId),
      );
      if (foreign.length > 0) {
        errors.push(
          `新增用户被加入既有项目 ${project.id}，拒绝删除用户以免修改既有数据：` +
            foreign.map((member) => member.userId).join(', '),
        );
        existingMembershipConflict = true;
      }
    }
  } else {
    existingMembershipConflict = true;
  }

  if (!existingMembershipConflict) {
    for (const user of newUsers) {
      const error = await deleteUser(request, user.id, after.csrf);
      if (error) errors.push(`删除新增用户 ${user.id}（${user.username}）失败：${error}`);
    }
  }

  const finalUsers = await json<UserRow[]>(await request.get('/api/users'), '复查用户列表');
  if (normalizedUsers(finalUsers) !== normalizedUsers(before.users)) {
    errors.push(
      `用户可见集合/属性未恢复。before=${before.users.map((u) => u.id).join(',')} ` +
        `after=${finalUsers.map((u) => u.id).join(',')}`,
    );
  }

  const finalProjects = await json<ProjectRow[]>(
    await request.get('/api/projects'),
    '复查项目列表',
  );
  if (finalProjects.length !== before.projects.length) {
    errors.push(
      `项目数量未恢复：before=${before.projects.length} after=${finalProjects.length}`,
    );
  }
  const beforeProjectById = new Map(before.projects.map((project) => [project.id, project]));
  for (const project of finalProjects) {
    const original = beforeProjectById.get(project.id);
    if (!original) {
      errors.push(`额外项目仍存在：${project.id}(${project.name})`);
      continue;
    }
    if (normalizedProject(project) !== normalizedProject(original)) {
      errors.push(
        `既有项目被修改：${project.id}(${project.name}) ` +
          `before=${normalizedProject(original)} after=${normalizedProject(project)}`,
      );
    }
    const fingerprint = await fingerprintProject(request, project);
    if (fingerprint !== before.fingerprints.get(project.id)) {
      errors.push(`既有项目内容指纹变化：${project.id}(${project.name})`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`remote 测试数据隔离清理失败：\n- ${errors.join('\n- ')}`);
  }
}

export const test = base.extend<{ remoteDataIsolation: void }>({
  remoteDataIsolation: [
    async ({ request }, use) => {
      const before = await snapshot(request);
      try {
        await use();
      } finally {
        await cleanup(request, before);
      }
    },
    { auto: true, scope: 'test' },
  ],
});
