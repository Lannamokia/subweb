/**
 * 真实后端适配器（REST + WebSocket）。
 *
 * 与 mock 实现同一 EditorService 契约；由 `services/service.ts` 按构建/本地开关选择。
 * 服务端返回的领域 JSON 已使用 camelCase，可直接映射到前端类型。
 */
import type {
  AuditFilters,
  AuditPage,
  DecodedWatermark,
  MediaStatus,
  MediaVersion,
  OperationEntry,
  PresenceUser,
  ProjectSnapshot,
  SpectrumLevel,
  SpectrumManifest,
  WatermarkToken,
} from '../../types';
import type {
  ApplyConflict,
  ApplyMeta,
  ApplyResult,
  AudioSegment,
  EditorService,
  Mutation,
  RealtimeEvent,
  RealtimeHandle,
  RealtimeHandlers,
  VerticalTextRequest,
  VerticalTextResult,
} from '../api';
import {
  HardwareUnsupportedError,
  isApiNotImplementedStatus,
  type HardwareSettingsInput,
  type HardwareStatus,
} from '../hardware';
import { FontZipUnsupportedError, type FontZipImportResult } from '../fontImport';
import { HistoryRevertUnsupportedError } from '../history';
import {
  StorageUnsupportedError,
  type ObjectStorageSettings,
  type ObjectStorageSettingsInput,
  type ProjectStorageBackend,
  type ProjectStorageInfo,
  type StorageTestResult,
} from '../storage';
import type { MultipartInit, SignedPart, UploadSigner } from '../directUpload';
import { uuid } from '../../utils/time';
import { s16leToFloat32 } from '../../media/audioPcm';

export class RemoteAuthError extends Error {
  constructor() {
    super('AUTH_REQUIRED');
    this.name = 'RemoteAuthError';
  }
}

export class RemoteNoProjectError extends Error {
  constructor() {
    super('NO_PROJECT');
    this.name = 'RemoteNoProjectError';
  }
}

export interface RemoteUser {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
  csrfToken: string;
}

export interface RemoteProject {
  id: string;
  name: string;
  role: 'owner' | 'editor' | 'viewer';
  revision: number;
  lineCount: number;
  updatedAt: number;
  coverVersion?: number;
}

export interface RemoteTranscodeRendition {
  height: number;
  videoKbps: number;
  maxrateKbps: number;
  bufsizeKbps: number;
}

export interface RemoteBandwidthEstimate {
  highestVideoKbps: number;
  audioKbps: number;
  singleNominalKbps: number;
  singleOverheadMbps: number;
  audienceMax: number;
  estimatedTotalMbps: number;
  warnings: string[];
}

export interface RemoteTranscodeProfile {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  sortOrder: number;
  renditions: RemoteTranscodeRendition[];
  audioKbps: number;
  audienceMax: number;
  qsvLowPower: 'auto' | 'on' | 'off';
  isBuiltin: boolean;
  createdAt: number;
  updatedAt: number;
  bandwidth: RemoteBandwidthEstimate;
}

export interface RemoteProfileInput {
  name: string;
  description: string;
  enabled: boolean;
  sortOrder: number;
  renditions: RemoteTranscodeRendition[];
  audioKbps: number;
  audienceMax: number;
  qsvLowPower: 'auto' | 'on' | 'off';
}

export interface RemoteProjectFont {
  id: string;
  projectId: string;
  originalName: string;
  family: string | null;
  subfamily: string | null;
  format: 'ttf' | 'otf' | 'woff' | 'woff2';
  size: number;
  sha256: string;
  uploadedBy: string;
  uploadedByName: string;
  createdAt: number;
}

export interface RemoteAttachment {
  id: string;
  kind: string;
  name: string;
  size: number;
  available: boolean;
  reason?: string;
}

export interface RemoteMember {
  userId: string;
  username: string;
  displayName: string;
  role: 'owner' | 'editor' | 'viewer';
}

export interface RemoteUserEntry {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
  status: string;
  createdAt: number;
}

interface ServerMediaStatus extends MediaStatus {
  assetId?: string;
}

interface Envelope {
  ok?: boolean;
  revision?: number;
  duplicate?: boolean;
  reason?: 'conflict' | 'forbidden' | 'invalid';
  message?: string;
  conflicts?: ApplyConflict[];
  user?: RemoteUser;
  error?: { code?: string; message?: string };
}

interface WsMessage {
  type: string;
  user?: PresenceUser;
  users?: PresenceUser[];
  entry?: OperationEntry;
  mutations?: Mutation[];
  operationId?: string;
  revision?: number;
}

const PROJECT_KEY = 'subweb-project-id';
const ZERO_MANIFEST: SpectrumManifest = {
  durationMs: 0,
  sampleRate: 48000,
  fftSize: 1024,
  hopSize: 64,
  binCount: 512,
  version: 3,
  levels: [64 / 48, 256 / 48, 1024 / 48].map(
    (msPerColumn): SpectrumLevel => ({
      msPerColumn,
      columns: 0,
      tileColumns: 512,
      tileCount: 0,
    }),
  ),
};

function readStoredProject(): string | null {
  try {
    return localStorage.getItem(PROJECT_KEY);
  } catch {
    return null;
  }
}

function storeProject(id: string): void {
  try {
    localStorage.setItem(PROJECT_KEY, id);
  } catch {
    /* storage may be unavailable */
  }
}

export class RemoteBackend implements EditorService {
  readonly mode = 'remote' as const;
  private projectId: string | null = null;
  private csrfToken: string | null = null;
  private selfId: string | null = null;
  private currentUser: RemoteUser | null = null;
  private revision = 0;
  private media: MediaStatus = {
    state: 'none',
    progress: 0,
    backend: 'none',
    durationMs: 0,
    width: 0,
    height: 0,
    fps: 0,
    tracks: [],
  };
  private assetId: string | null = null;
  private manifest: SpectrumManifest = ZERO_MANIFEST;
  private keyframesCache: number[] | null = null;
  private fontsCache: { projectId: string; fonts: Uint8Array[]; diagnostics: string[] } | null = null;
  private ws: WebSocket | null = null;
  private handlers: RealtimeHandlers | null = null;
  private editingLineId: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByClient = false;
  private everConnected = false;

  storedProjectId(): string | null {
    return readStoredProject();
  }

  selectProject(id: string): void {
    this.projectId = id;
    this.fontsCache = null;
    this.everConnected = false;
    this.editingLineId = null;
    this.media = {
      state: 'none',
      progress: 0,
      backend: 'none',
      durationMs: 0,
      width: 0,
      height: 0,
      fps: 0,
      tracks: [],
    };
    this.assetId = null;
    this.manifest = ZERO_MANIFEST;
    this.keyframesCache = null;
    storeProject(id);
  }

  /** 退出登录/离开项目时调用：断开 WS 并清除项目相关缓存与本地选择。 */
  leaveProject(): void {
    this.closedByClient = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ws?.close();
    this.ws = null;
    this.handlers = null;
    this.projectId = null;
    this.fontsCache = null;
    this.everConnected = false;
    this.editingLineId = null;
    this.keyframesCache = null;
    this.manifest = ZERO_MANIFEST;
    this.assetId = null;
    try {
      localStorage.removeItem(PROJECT_KEY);
    } catch {
      /* storage may be unavailable */
    }
  }

  currentProjectId(): string | null {
    return this.projectId;
  }

  async me(): Promise<RemoteUser | null> {
    const response = await fetch('/api/me', { credentials: 'same-origin' });
    if (response.status === 401) {
      this.csrfToken = null;
      return null;
    }
    if (!response.ok) {
      throw new Error(`无法获取会话（HTTP ${response.status}）`);
    }
    const body = (await response.json()) as { user: RemoteUser };
    this.csrfToken = body.user.csrfToken;
    this.selfId = body.user.id;
    this.currentUser = body.user;
    return body.user;
  }

  async login(username: string, password: string): Promise<RemoteUser> {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as Envelope;
      throw new Error(body.error?.message ?? `登录失败（HTTP ${response.status}）`);
    }
    const body = (await response.json()) as { user: RemoteUser };
    this.csrfToken = body.user.csrfToken;
    this.selfId = body.user.id;
    this.currentUser = body.user;
    return body.user;
  }

  /** Last authenticated user seen by this adapter (no extra request). */
  cachedUser(): RemoteUser | null {
    return this.currentUser;
  }

  /** Id of the authenticated user, used to disable self-deletion in the UI. */
  currentUserId(): string | null {
    return this.selfId ?? this.currentUser?.id ?? null;
  }

  async logout(): Promise<void> {
    const token = this.csrfToken;
    // 无论服务端调用成功与否，本地会话状态都必须清理
    this.leaveProject();
    this.csrfToken = null;
    this.selfId = null;
    this.currentUser = null;
    if (!token) return;
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-CSRF-Token': token },
    }).catch(() => {
      /* 网络失败时也保持本地已退出 */
    });
  }

  async listProjects(): Promise<RemoteProject[]> {
    const response = await fetch('/api/projects', { credentials: 'same-origin' });
    if (response.status === 401) throw new RemoteAuthError();
    if (!response.ok) throw new Error(`无法加载项目列表（HTTP ${response.status}）`);
    return (await response.json()) as RemoteProject[];
  }

  async getProjectMedia(id: string): Promise<MediaStatus> {
    const response = await fetch(`/api/projects/${id}/media`, { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`无法加载项目媒体（HTTP ${response.status}）`);
    return (await response.json()) as MediaStatus;
  }

  async deleteProject(id: string): Promise<void> {
    const response = await this.fetchMutating(`/api/projects/${id}`, { method: 'DELETE' });
    const body = (await response.json().catch(() => ({}))) as {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `删除项目失败（HTTP ${response.status}）`);
    }
  }

  async setProjectCover(id: string, image: Blob): Promise<number> {
    const response = await this.fetchMutating(`/api/projects/${id}/cover`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body: image,
    });
    const body = (await response.json().catch(() => ({}))) as {
      coverVersion?: number;
      error?: { message?: string };
    };
    if (!response.ok || !body.coverVersion) {
      throw new Error(body.error?.message ?? `封面保存失败（HTTP ${response.status}）`);
    }
    return body.coverVersion;
  }

  async createProject(
    name: string,
    ass: string,
    chineseStyle: string,
    foreignStyle: string,
    options: { watermarkEnabled?: boolean; auditEnabled?: boolean } = {},
  ): Promise<string> {
    const previewResponse = await this.fetchMutating('/api/projects/import-preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, ass }),
    });
    const preview = (await previewResponse.json().catch(() => ({}))) as {
      uploadId?: string;
      error?: { message?: string };
    };
    if (!previewResponse.ok || !preview.uploadId) {
      throw new Error(preview.error?.message ?? 'ASS 解析失败');
    }
    const uploadId = preview.uploadId;
    const response = await this.fetchMutating('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        uploadId,
        chineseStyle,
        foreignStyle,
        watermarkEnabled: options.watermarkEnabled ?? false,
        auditEnabled: options.auditEnabled ?? false,
      }),
    });
    const body = (await response.json().catch(() => ({}))) as Envelope & { id?: string };
    if (!response.ok || !body.id) {
      throw new Error(body.error?.message ?? body.message ?? '创建项目失败');
    }
    this.selectProject(body.id);
    return body.id;
  }

  private async fetchMutating(path: string, init: RequestInit): Promise<Response> {
    const token = this.csrfToken ?? (await this.me())?.csrfToken;
    if (!token) throw new RemoteAuthError();
    const headers = new Headers(init.headers);
    headers.set('X-CSRF-Token', token);
    return fetch(path, { ...init, headers, credentials: 'same-origin' });
  }

  private async chooseProject(): Promise<string> {
    const projects = await this.listProjects();
    if (!projects.length) throw new RemoteNoProjectError();
    const stored = this.projectId ?? readStoredProject();
    const chosen = projects.find((project) => project.id === stored) ?? projects[0];
    this.selectProject(chosen.id);
    return chosen.id;
  }

  async loadSnapshot(): Promise<ProjectSnapshot> {
    if (!(await this.me())) throw new RemoteAuthError();
    const projectId = await this.chooseProject();
    const response = await fetch(`/api/projects/${projectId}`, { credentials: 'same-origin' });
    if (response.status === 401) throw new RemoteAuthError();
    if (!response.ok) throw new Error(`无法加载项目（HTTP ${response.status}）`);
    const snapshot = (await response.json()) as ProjectSnapshot;
    this.revision = snapshot.revision;
    await this.applyMediaStatus(snapshot.media);
    return snapshot;
  }

  async apply(mutations: Mutation[], meta: ApplyMeta): Promise<ApplyResult> {
    if (!this.projectId) return { ok: false, reason: 'invalid', message: '未选择项目' };
    const response = await this.fetchMutating(`/api/projects/${this.projectId}/operations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: meta.operationId,
        clientId: meta.userId,
        baseRevision: this.revision,
        mutations,
        // summary 与 inverseMutations 为编辑历史/单步回溯契约扩展：
        // 当前服务端忽略未知字段，实现后可直接落库（见 docs/FRONTEND_BACKEND_HANDOFF.md）
        meta: { isUndo: meta.isUndo, summary: meta.summary, inverseMutations: meta.inverseMutations },
      }),
    });
    const body = (await response.json().catch(() => ({}))) as Envelope;
    if (response.status === 401) {
      return { ok: false, reason: 'forbidden', message: '登录已过期，请刷新页面重新登录' };
    }
    if (body.ok) {
      this.revision = body.revision ?? this.revision;
      return { ok: true, revision: this.revision };
    }
    if (body.reason === 'conflict' && Array.isArray(body.conflicts)) {
      return {
        ok: false,
        reason: 'conflict',
        conflicts: body.conflicts,
      };
    }
    return {
      ok: false,
      reason: body.reason === 'forbidden' ? 'forbidden' : 'invalid',
      message: body.message ?? body.error?.message ?? `保存失败（HTTP ${response.status}）`,
    };
  }

  async verticalText(request: VerticalTextRequest): Promise<VerticalTextResult> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(
      `/api/projects/${this.projectId}/vertical-text`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      },
    );
    const body = (await response.json().catch(() => ({}))) as VerticalTextResult & {
      message?: string;
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(
        body.message ?? body.error?.message ?? `竖排文字转换失败（HTTP ${response.status}）`,
      );
    }
    this.revision = body.revision;
    return body;
  }

  async verticalTextPreview(request: VerticalTextRequest): Promise<VerticalTextResult> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(
      `/api/projects/${this.projectId}/vertical-text/preview`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      },
    );
    const body = (await response.json().catch(() => ({}))) as VerticalTextResult & {
      message?: string;
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(
        body.message ?? body.error?.message ?? `竖排预览失败（HTTP ${response.status}）`,
      );
    }
    return body;
  }

  async listOperations(afterRevision = 0): Promise<OperationEntry[]> {
    if (!this.projectId) return [];
    const response = await fetch(
      `/api/projects/${this.projectId}/operations?after=${afterRevision}`,
      { credentials: 'same-origin' },
    );
    if (!response.ok) throw new Error(`无法加载操作历史（HTTP ${response.status}）`);
    return (await response.json()) as OperationEntry[];
  }

  /**
   * 操作明细：现有 payload 端点只返回 forward mutations（无 before 值），
   * inverse 为 null —— 编辑历史据此显示 “—” 并禁用本地回溯；
   * 后端扩展契约见 docs/FRONTEND_BACKEND_HANDOFF.md。
   */
  async getOperationDetail(
    operationId: string,
  ): Promise<{ forward: Mutation[]; inverse: Mutation[] | null } | null> {
    if (!this.projectId) return null;
    const response = await fetch(
      `/api/projects/${this.projectId}/operations/${operationId}/payload`,
      { credentials: 'same-origin' },
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`无法加载操作明细（HTTP ${response.status}）`);
    const body = (await response.json()) as Mutation[] | { forward?: Mutation[]; inverse?: Mutation[] };
    if (Array.isArray(body)) return { forward: body, inverse: null };
    return { forward: body.forward ?? [], inverse: body.inverse ?? null };
  }

  /**
   * 单步回滚（后端待实现）：服务端读取该操作的逆操作、做版本检查后作为
   * 新操作应用。404/405 → HistoryRevertUnsupportedError，前端明确提示。
   */
  async revertOperation(operationId: string): Promise<number> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(
      `/api/projects/${this.projectId}/operations/${operationId}/revert`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationId: uuid(),
          baseRevision: this.revision,
        }),
      },
    );
    if (isApiNotImplementedStatus(response.status)) throw new HistoryRevertUnsupportedError();
    const body = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      revision?: number;
      message?: string;
      error?: { message?: string };
    };
    if (!response.ok || !body.ok) {
      throw new Error(
        body.error?.message ?? body.message ?? `回滚失败（HTTP ${response.status}）`,
      );
    }
    this.revision = body.revision ?? this.revision;
    return this.revision;
  }

  async exportAss(): Promise<string> {
    if (!this.projectId) return '';
    const response = await fetch(`/api/projects/${this.projectId}/export.ass`, {
      credentials: 'same-origin',
    });
    if (!response.ok) throw new Error(`导出失败（HTTP ${response.status}）`);
    return response.text();
  }

  async uploadMedia(
    file: File,
    profileId?: string,
    onProgress?: (progress: { loaded: number; total: number; fraction: number }) => void,
  ): Promise<MediaStatus> {
    if (!this.projectId) throw new Error('未选择项目');
    const token = this.csrfToken ?? (await this.me())?.csrfToken;
    if (!token) throw new RemoteAuthError();
    const projectId = this.projectId;
    const form = new FormData();
    if (profileId) form.append('profileId', profileId);
    form.append('file', file);
    const query = profileId ? `?profileId=${encodeURIComponent(profileId)}` : '';

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/projects/${projectId}/media${query}`);
      xhr.withCredentials = true;
      xhr.setRequestHeader('X-CSRF-Token', token);
      xhr.upload.onprogress = (event) => {
        const loaded = Math.min(event.loaded, file.size);
        onProgress?.({
          loaded,
          total: file.size,
          fraction: file.size > 0 ? loaded / file.size : 0,
        });
      };
      xhr.upload.onload = () => {
        onProgress?.({ loaded: file.size, total: file.size, fraction: 1 });
      };
      xhr.onerror = () => reject(new Error('上传网络连接失败，请重试'));
      xhr.onabort = () => reject(new Error('上传已取消'));
      xhr.onload = () => {
        let body: MediaStatus & { error?: { message?: string } };
        try {
          body = JSON.parse(xhr.responseText || '{}') as MediaStatus & {
            error?: { message?: string };
          };
        } catch {
          reject(new Error('上传服务返回了无法解析的响应'));
          return;
        }
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error(body.error?.message ?? `上传失败（HTTP ${xhr.status}）`));
          return;
        }
        this.media = body;
        this.assetId = (body as ServerMediaStatus).assetId ?? null;
        this.manifest = ZERO_MANIFEST;
        this.keyframesCache = null;
        resolve(body);
      };
      xhr.send(form);
    });
  }

  private async applyMediaStatus(body: MediaStatus): Promise<MediaStatus> {
    this.media = body;
    this.assetId = (body as ServerMediaStatus).assetId ?? null;
    this.manifest = ZERO_MANIFEST;
    this.keyframesCache = null;
    if (body.state === 'ready' && this.assetId) {
      const asset = this.assetId;
      const version = encodeURIComponent(body.cacheKey ?? '');
      const manifest = await fetch(
        `/api/media/${asset}/spectrum/manifest.json?v=${version}`,
        { credentials: 'same-origin' },
      ).catch(() => null);
      if (manifest?.ok) {
        this.manifest = (await manifest.json()) as SpectrumManifest;
      }
      const keyframes = await fetch(
        `/api/media/${asset}/keyframes.json?v=${version}`,
        { credentials: 'same-origin' },
      ).catch(() => null);
      if (keyframes?.ok) {
        this.keyframesCache = (await keyframes.json()) as number[];
      }
    }
    return body;
  }

  async refreshMediaStatus(): Promise<MediaStatus> {
    if (!this.projectId) return this.media;
    const response = await fetch(`/api/projects/${this.projectId}/media`, {
      credentials: 'same-origin',
    });
    if (!response.ok) return this.media;
    return this.applyMediaStatus((await response.json()) as MediaStatus);
  }

  /** 项目媒体版本（viewer 可读）。 */
  async listMediaVersions(): Promise<MediaVersion[]> {
    if (!this.projectId) return [];
    const response = await fetch(`/api/projects/${this.projectId}/media/versions`, {
      credentials: 'same-origin',
    });
    if (response.status === 401) throw new RemoteAuthError();
    if (!response.ok) throw new Error(`无法加载媒体版本（HTTP ${response.status}）`);
    return (await response.json()) as MediaVersion[];
  }

  /** 激活 ready 旧版本；响应带完整当前媒体状态并刷新频谱/关键帧缓存。 */
  async activateMediaVersion(assetId: string): Promise<MediaStatus> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(
      `/api/projects/${this.projectId}/media/versions/${encodeURIComponent(assetId)}/activate`,
      { method: 'POST' },
    );
    const body = (await response.json().catch(() => ({}))) as MediaStatus & {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `切换媒体版本失败（HTTP ${response.status}）`);
    }
    return this.applyMediaStatus(body as MediaStatus);
  }

  /** 删除非当前、非处理中的版本；服务端会真实清理本地/对象存储产物。 */
  async deleteMediaVersion(assetId: string): Promise<void> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(
      `/api/projects/${this.projectId}/media/versions/${encodeURIComponent(assetId)}`,
      { method: 'DELETE' },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(body.error?.message ?? `删除媒体版本失败（HTTP ${response.status}）`);
    }
  }

  async cancelMedia(): Promise<void> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(`/api/projects/${this.projectId}/media/cancel`, {
      method: 'POST',
    });
    const body = (await response.json().catch(() => ({}))) as {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `取消转码失败（HTTP ${response.status}）`);
    }
  }

  async listProjectFonts(): Promise<RemoteProjectFont[]> {
    if (!this.projectId) return [];
    const response = await fetch(`/api/projects/${this.projectId}/fonts`, {
      credentials: 'same-origin',
    });
    if (response.status === 401) throw new RemoteAuthError();
    if (!response.ok) throw new Error(`无法加载项目字体（HTTP ${response.status}）`);
    return (await response.json()) as RemoteProjectFont[];
  }

  async projectRole(): Promise<'owner' | 'editor' | 'viewer' | null> {
    if (!this.projectId) return null;
    const projects = await this.listProjects();
    return projects.find((project) => project.id === this.projectId)?.role ?? null;
  }

  async updateProjectSettings(patch: {
    watermarkEnabled?: boolean;
    auditEnabled?: boolean;
  }): Promise<{ watermarkEnabled: boolean; auditEnabled: boolean }> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(`/api/projects/${this.projectId}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const body = (await response.json().catch(() => ({}))) as {
      watermarkEnabled?: boolean;
      auditEnabled?: boolean;
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `更新项目安全设置失败（HTTP ${response.status}）`);
    }
    return {
      watermarkEnabled: body.watermarkEnabled === true,
      auditEnabled: body.auditEnabled === true,
    };
  }

  async issueWatermarkToken(
    viewportWidth: number,
    viewportHeight: number,
    dpr: number,
  ): Promise<WatermarkToken> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(
      `/api/projects/${this.projectId}/watermark-token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ viewportWidth, viewportHeight, dpr }),
      },
    );
    const body = (await response.json().catch(() => ({}))) as WatermarkToken & {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `获取水印 token 失败（HTTP ${response.status}）`);
    }
    return body;
  }

  async decodeWatermark(file: File): Promise<DecodedWatermark> {
    if (!this.projectId) throw new Error('未选择项目');
    const form = new FormData();
    form.append('file', file, file.name);
    const response = await this.fetchMutating(
      `/api/projects/${this.projectId}/watermark/decode`,
      { method: 'POST', body: form },
    );
    const body = (await response.json().catch(() => ({}))) as DecodedWatermark & {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `截图解码失败（HTTP ${response.status}）`);
    }
    return body;
  }

  private auditQuery(filters: AuditFilters): string {
    const params = new URLSearchParams();
    if (filters.userId) params.set('userId', filters.userId);
    if (filters.action) params.set('action', filters.action);
    if (filters.from) params.set('from', String(filters.from));
    if (filters.to) params.set('to', String(filters.to));
    if (filters.page) params.set('page', String(filters.page));
    if (filters.pageSize) params.set('pageSize', String(filters.pageSize));
    const query = params.toString();
    return query ? `?${query}` : '';
  }

  async listAudit(filters: AuditFilters = {}): Promise<AuditPage> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await fetch(
      `/api/projects/${this.projectId}/audit${this.auditQuery(filters)}`,
      { credentials: 'same-origin' },
    );
    if (response.status === 401) throw new RemoteAuthError();
    const body = (await response.json().catch(() => ({}))) as AuditPage & {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `加载审计记录失败（HTTP ${response.status}）`);
    }
    return body;
  }

  async downloadAuditCsv(filters: AuditFilters = {}): Promise<Blob> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await fetch(
      `/api/projects/${this.projectId}/audit.csv${this.auditQuery(filters)}`,
      { credentials: 'same-origin' },
    );
    if (!response.ok) {
      throw new Error(`导出审计 CSV 失败（HTTP ${response.status}）`);
    }
    return response.blob();
  }

  async purgeAudit(beforeMs?: number): Promise<number> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(`/api/projects/${this.projectId}/audit/purge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(beforeMs ? { beforeMs } : {}),
    });
    const body = (await response.json().catch(() => ({}))) as {
      deleted?: number;
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `清理审计记录失败（HTTP ${response.status}）`);
    }
    return body.deleted ?? 0;
  }

  /** Report one playback event; returns false when the server session expired. */
  async reportPlayback(
    event: 'start' | 'heartbeat' | 'stop',
    positionMs: number,
    lineId?: string | null,
  ): Promise<boolean> {
    if (!this.projectId) return false;
    try {
      const response = await this.fetchMutating(`/api/projects/${this.projectId}/playback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event, positionMs: Math.max(0, Math.round(positionMs)), lineId }),
        keepalive: event === 'stop',
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async uploadProjectFont(file: File): Promise<RemoteProjectFont> {
    if (!this.projectId) throw new Error('未选择项目');
    const form = new FormData();
    form.append('file', file, file.name);
    const response = await this.fetchMutating(`/api/projects/${this.projectId}/fonts`, {
      method: 'POST',
      body: form,
    });
    const body = (await response.json().catch(() => ({}))) as RemoteProjectFont & {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `字体上传失败（HTTP ${response.status}）`);
    }
    this.fontsCache = null;
    return body;
  }

  async deleteProjectFont(fontId: string): Promise<void> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(
      `/api/projects/${this.projectId}/fonts/${fontId}`,
      { method: 'DELETE' },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(body.error?.message ?? `字体删除失败（HTTP ${response.status}）`);
    }
    this.fontsCache = null;
  }

  /**
   * ZIP 递归字体导入（后端待实现）：multipart 上传整个 ZIP，
   * 用 XMLHttpRequest 以获得真实上传进度。404/405 表示后端尚未提供该接口。
   */
  async importProjectFontsZip(
    file: File,
    onProgress?: (fraction: number) => void,
  ): Promise<FontZipImportResult> {
    if (!this.projectId) throw new Error('未选择项目');
    const token = this.csrfToken ?? (await this.me())?.csrfToken;
    if (!token) throw new RemoteAuthError();
    const projectId = this.projectId;
    return new Promise<FontZipImportResult>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/projects/${projectId}/fonts/import-zip`);
      xhr.setRequestHeader('X-CSRF-Token', token);
      xhr.withCredentials = true;
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && onProgress) {
          onProgress(Math.min(1, event.loaded / event.total));
        }
      };
      xhr.onerror = () => reject(new Error('网络错误，ZIP 上传失败'));
      xhr.onload = () => {
        let body: (FontZipImportResult & { error?: { message?: string } }) | null = null;
        try {
          body = JSON.parse(xhr.responseText) as FontZipImportResult & {
            error?: { message?: string };
          };
        } catch {
          body = null;
        }
        if (isApiNotImplementedStatus(xhr.status)) {
          reject(new FontZipUnsupportedError());
          return;
        }
        if (xhr.status < 200 || xhr.status >= 300 || !body) {
          reject(new Error(body?.error?.message ?? `ZIP 导入失败（HTTP ${xhr.status}）`));
          return;
        }
        this.fontsCache = null;
        resolve({ ...body, source: 'server' });
      };
      const form = new FormData();
      form.append('file', file, file.name);
      xhr.send(form);
    });
  }

  /** 硬件探测状态（后端待实现）：404/405 → HardwareUnsupportedError，绝不伪造。 */
  async getHardwareStatus(): Promise<HardwareStatus> {
    const response = await fetch('/api/transcoder/hardware', { credentials: 'same-origin' });
    if (isApiNotImplementedStatus(response.status)) throw new HardwareUnsupportedError();
    if (response.status === 401) throw new RemoteAuthError();
    if (!response.ok) throw new Error(`无法加载硬件探测状态（HTTP ${response.status}）`);
    const body = (await response.json()) as HardwareStatus;
    return { ...body, source: 'server' };
  }

  /** 触发服务端真实编码探测（管理员）。 */
  async probeHardware(): Promise<HardwareStatus> {
    const response = await this.fetchMutating('/api/transcoder/probe', { method: 'POST' });
    if (isApiNotImplementedStatus(response.status)) throw new HardwareUnsupportedError();
    const body = (await response.json().catch(() => ({}))) as HardwareStatus & {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `硬件探测失败（HTTP ${response.status}）`);
    }
    return { ...body, source: 'server' };
  }

  /** 保存转码后端/QSV low_power 设置（管理员，后端待实现）。 */
  async updateHardwareSettings(input: HardwareSettingsInput): Promise<HardwareStatus> {
    const response = await this.fetchMutating('/api/transcoder/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (isApiNotImplementedStatus(response.status)) throw new HardwareUnsupportedError();
    const body = (await response.json().catch(() => ({}))) as HardwareStatus & {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `保存硬件设置失败（HTTP ${response.status}）`);
    }
    return { ...body, source: 'server' };
  }

  /** 项目成员列表（viewer 可读）。 */
  async listMembers(): Promise<RemoteMember[]> {
    if (!this.projectId) return [];
    const response = await fetch(`/api/projects/${this.projectId}/members`, {
      credentials: 'same-origin',
    });
    if (response.status === 401) throw new RemoteAuthError();
    if (!response.ok) throw new Error(`无法加载成员列表（HTTP ${response.status}）`);
    return (await response.json()) as RemoteMember[];
  }

  /** 邀请成员（owner；重复邀请/未知用户由服务端返回明确错误）。 */
  async addMember(username: string, role: 'owner' | 'editor' | 'viewer'): Promise<void> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(`/api/projects/${this.projectId}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, role }),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(body.error?.message ?? `邀请成员失败（HTTP ${response.status}）`);
    }
  }

  /** 修改成员角色（owner；最后一名 owner 保护由服务端强制）。 */
  async updateMemberRole(
    userId: string,
    role: 'owner' | 'editor' | 'viewer',
  ): Promise<void> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(
      `/api/projects/${this.projectId}/members/${userId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(body.error?.message ?? `修改角色失败（HTTP ${response.status}）`);
    }
  }

  /** 移除成员（owner；最后一名 owner 保护由服务端强制）。 */
  async removeMember(userId: string): Promise<void> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(
      `/api/projects/${this.projectId}/members/${userId}`,
      { method: 'DELETE' },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(body.error?.message ?? `移除成员失败（HTTP ${response.status}）`);
    }
  }

  /** 用户目录（仅管理员；owner 非管理员时返回 null 表示不可搜索，可改用精确用户名邀请）。 */
  async listUsers(): Promise<RemoteUserEntry[] | null> {
    const response = await fetch('/api/users', { credentials: 'same-origin' });
    if (response.status === 401) throw new RemoteAuthError();
    if (response.status === 403) return null;
    if (!response.ok) throw new Error(`无法加载用户目录（HTTP ${response.status}）`);
    return (await response.json()) as RemoteUserEntry[];
  }

  /** 创建用户（管理员）。 */
  async createUser(input: {
    username: string;
    displayName: string;
    password: string;
    isAdmin: boolean;
  }): Promise<void> {
    const response = await this.fetchMutating('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(body.error?.message ?? `创建用户失败（HTTP ${response.status}）`);
    }
  }

  /** 更新用户（管理员）：显示名/重置密码/禁用启用/授予撤销管理员。 */
  async updateUser(
    userId: string,
    patch: {
      displayName?: string;
      password?: string;
      status?: 'active' | 'disabled';
      isAdmin?: boolean;
    },
  ): Promise<void> {
    const response = await this.fetchMutating(`/api/users/${userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(body.error?.message ?? `更新用户失败（HTTP ${response.status}）`);
    }
  }

  /** 删除用户（管理员；服务端做墓碑删除并清理会话/成员关系）。 */
  async deleteUser(userId: string): Promise<void> {
    const response = await this.fetchMutating(`/api/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(body.error?.message ?? `删除用户失败（HTTP ${response.status}）`);
    }
  }

  /** 全局对象存储设置（管理员；secret 永不回显）。404 → StorageUnsupportedError。 */
  async getStorageSettings(): Promise<ObjectStorageSettings> {
    const response = await fetch('/api/admin/storage', { credentials: 'same-origin' });
    if (isApiNotImplementedStatus(response.status)) throw new StorageUnsupportedError();
    if (response.status === 401) throw new RemoteAuthError();
    if (!response.ok) throw new Error(`无法加载对象存储设置（HTTP ${response.status}）`);
    return (await response.json()) as ObjectStorageSettings;
  }

  /** 保存对象存储设置（管理员；secretAccessKey 仅在更换时提交）。 */
  async saveStorageSettings(input: ObjectStorageSettingsInput): Promise<ObjectStorageSettings> {
    const response = await this.fetchMutating('/api/admin/storage', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (isApiNotImplementedStatus(response.status)) throw new StorageUnsupportedError();
    const body = (await response.json().catch(() => ({}))) as ObjectStorageSettings & {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `保存对象存储设置失败（HTTP ${response.status}）`);
    }
    return body;
  }

  /** 测试对象存储连通性（管理员；服务端用保存的凭据真实连接）。 */
  async testStorageConnection(): Promise<StorageTestResult> {
    const response = await this.fetchMutating('/api/admin/storage/test', { method: 'POST' });
    if (isApiNotImplementedStatus(response.status)) throw new StorageUnsupportedError();
    const body = (await response.json().catch(() => ({}))) as StorageTestResult & {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `测试连接失败（HTTP ${response.status}）`);
    }
    return { ...body, source: 'server' };
  }

  /** 项目存储后端（viewer 可读）。404 → StorageUnsupportedError。 */
  async getProjectStorage(): Promise<ProjectStorageInfo> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await fetch(`/api/projects/${this.projectId}/storage`, {
      credentials: 'same-origin',
    });
    if (isApiNotImplementedStatus(response.status)) throw new StorageUnsupportedError();
    if (!response.ok) throw new Error(`无法加载项目存储设置（HTTP ${response.status}）`);
    const body = (await response.json()) as ProjectStorageInfo;
    return { ...body, source: 'server' };
  }

  /** 全局是否允许项目使用对象存储（任何登录用户可读，用于创建向导）。 */
  async getStorageAvailability(): Promise<{ objectStorageAllowed: boolean }> {
    const response = await fetch('/api/projects/storage-availability', {
      credentials: 'same-origin',
    });
    if (isApiNotImplementedStatus(response.status)) throw new StorageUnsupportedError();
    if (!response.ok) throw new Error(`无法加载存储可用性（HTTP ${response.status}）`);
    return (await response.json()) as { objectStorageAllowed: boolean };
  }

  /** 切换项目存储后端（owner；只影响新媒体，迁移需后端任务）。 */
  async setProjectStorage(backend: ProjectStorageBackend): Promise<ProjectStorageInfo> {
    if (!this.projectId) throw new Error('未选择项目');
    const response = await this.fetchMutating(`/api/projects/${this.projectId}/storage`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backend }),
    });
    if (isApiNotImplementedStatus(response.status)) throw new StorageUnsupportedError();
    const body = (await response.json().catch(() => ({}))) as ProjectStorageInfo & {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `切换项目存储失败（HTTP ${response.status}）`);
    }
    return { ...body, source: 'server' };
  }

  /**
   * 浏览器直传签名器（后端待实现）。密钥只留在服务端；
   * 浏览器仅获得短时、限定 key/大小的预签名 URL。404 → StorageUnsupportedError，
   * 绝不把文件上传到错误端点。
   */
  createDirectUploadSigner(): UploadSigner {
    const projectId = this.projectId;
    if (!projectId) throw new Error('未选择项目');
    const base = `/api/projects/${projectId}/media/uploads`;
    return {
      initiate: async (file) => {
        const response = await this.fetchMutating(base, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(file),
        });
        if (isApiNotImplementedStatus(response.status)) throw new StorageUnsupportedError();
        const body = (await response.json().catch(() => ({}))) as MultipartInit & {
          error?: { message?: string };
        };
        if (!response.ok) {
          throw new Error(body.error?.message ?? `初始化直传失败（HTTP ${response.status}）`);
        }
        return body;
      },
      signParts: async (uploadId, partNumbers) => {
        const response = await this.fetchMutating(`${base}/${uploadId}/sign`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ partNumbers }),
        });
        if (isApiNotImplementedStatus(response.status)) throw new StorageUnsupportedError();
        const body = (await response.json().catch(() => ({}))) as {
          parts?: SignedPart[];
          error?: { message?: string };
        };
        if (!response.ok || !body.parts) {
          throw new Error(body.error?.message ?? `签名分片失败（HTTP ${response.status}）`);
        }
        return body.parts;
      },
      complete: async (uploadId, parts, meta) => {
        const response = await this.fetchMutating(`${base}/${uploadId}/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parts, ...meta }),
        });
        if (!response.ok) {
          const body = (await response.json().catch(() => ({}))) as {
            error?: { message?: string };
          };
          throw new Error(body.error?.message ?? `完成直传失败（HTTP ${response.status}）`);
        }
      },
      abort: async (uploadId) => {
        await this.fetchMutating(`${base}/${uploadId}/abort`, { method: 'POST' }).catch(() => {});
      },
    };
  }

  async loadProjectFonts(): Promise<{ fonts: Uint8Array[]; diagnostics: string[] }> {
    if (!this.projectId) return { fonts: [], diagnostics: [] };
    if (this.fontsCache?.projectId === this.projectId) {
      return {
        fonts: this.fontsCache.fonts,
        diagnostics: this.fontsCache.diagnostics,
      };
    }
    const diagnostics: string[] = [];
    const fonts: Uint8Array[] = [];
    const projectFontsResponse = await fetch(`/api/projects/${this.projectId}/fonts`, {
      credentials: 'same-origin',
    });
    if (projectFontsResponse.ok) {
      const projectFonts = (await projectFontsResponse.json()) as RemoteProjectFont[];
      for (const font of projectFonts) {
        const content = await fetch(
          `/api/projects/${this.projectId}/fonts/${font.id}/sfnt`,
          { credentials: 'same-origin' },
        );
        if (content.ok) {
          fonts.push(new Uint8Array(await content.arrayBuffer()));
        } else {
          diagnostics.push(
            `项目字体「${font.originalName}」加载失败（HTTP ${content.status}）`,
          );
        }
      }
    } else if (projectFontsResponse.status !== 404) {
      diagnostics.push(`项目字体列表加载失败（HTTP ${projectFontsResponse.status}）`);
    }
    const response = await fetch(`/api/projects/${this.projectId}/attachments`, {
      credentials: 'same-origin',
    });
    if (response.ok) {
      const attachments = (await response.json()) as RemoteAttachment[];
      for (const attachment of attachments) {
        if (attachment.kind !== 'font') continue;
        if (!attachment.available) {
          diagnostics.push(`字体附件「${attachment.name}」不可用：${attachment.reason ?? '未知原因'}`);
          continue;
        }
        const content = await fetch(
          `/api/projects/${this.projectId}/attachments/${attachment.id}`,
          { credentials: 'same-origin' },
        );
        if (content.ok) {
          fonts.push(new Uint8Array(await content.arrayBuffer()));
        } else {
          diagnostics.push(`字体附件「${attachment.name}」下载失败（HTTP ${content.status}）`);
        }
      }
    } else if (response.status !== 404) {
      diagnostics.push(`字体附件列表加载失败（HTTP ${response.status}）`);
    }
    this.fontsCache = { projectId: this.projectId, fonts, diagnostics };
    return { fonts, diagnostics };
  }

  async listProfiles(): Promise<RemoteTranscodeProfile[]> {
    const response = await fetch('/api/transcode-profiles', { credentials: 'same-origin' });
    if (response.status === 401) throw new RemoteAuthError();
    if (!response.ok) throw new Error(`无法加载转码档位（HTTP ${response.status}）`);
    return (await response.json()) as RemoteTranscodeProfile[];
  }

  async saveProfile(
    profile: RemoteProfileInput,
    id?: string,
  ): Promise<RemoteTranscodeProfile> {
    const response = await this.fetchMutating(
      id ? `/api/transcode-profiles/${id}` : '/api/transcode-profiles',
      {
        method: id ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profile),
      },
    );
    const body = (await response.json().catch(() => ({}))) as RemoteTranscodeProfile & {
      error?: { message?: string };
    };
    if (!response.ok) throw new Error(body.error?.message ?? `保存失败（HTTP ${response.status}）`);
    return body;
  }

  async deleteProfile(id: string): Promise<void> {
    const response = await this.fetchMutating(`/api/transcode-profiles/${id}`, {
      method: 'DELETE',
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      throw new Error(body.error?.message ?? `删除失败（HTTP ${response.status}）`);
    }
  }

  async retranscodeMedia(profileId: string): Promise<MediaStatus> {
    if (!this.projectId) throw new Error('未选择项目');
    const status = await this.refreshMediaStatus();
    if (!status.assetId) throw new Error('没有可重新转码的媒体');
    const response = await this.fetchMutating(
      `/api/projects/${this.projectId}/media/${status.assetId}/retranscode`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId }),
      },
    );
    const body = (await response.json().catch(() => ({}))) as MediaStatus & {
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new Error(body.error?.message ?? `重新转码失败（HTTP ${response.status}）`);
    }
    this.media = body;
    this.assetId = (body as ServerMediaStatus).assetId ?? null;
    this.manifest = ZERO_MANIFEST;
    this.keyframesCache = null;
    return body;
  }

  getMediaStatus(): MediaStatus {
    return { ...this.media };
  }

  getSpectrumManifest(): SpectrumManifest {
    return this.manifest;
  }

  async getSpectrumTile(levelIndex: number, tileIndex: number): Promise<Uint8Array> {
    const level = this.manifest.levels[levelIndex];
    if (!this.assetId || !level) {
      return new Uint8Array(0);
    }
    const response = await fetch(
      `/api/media/${this.assetId}/spectrum/${levelIndex}/${tileIndex}?v=${encodeURIComponent(`${this.manifest.version}-${this.media.cacheKey ?? ''}`)}`,
      { credentials: 'same-origin' },
    );
    if (!response.ok) throw new Error(`频谱瓦片加载失败（HTTP ${response.status}）`);
    return new Uint8Array(await response.arrayBuffer());
  }

  async getKeyframes(): Promise<number[]> {
    return this.keyframesCache ?? [];
  }

  async getAudioSegment(startMs: number, endMs: number): Promise<AudioSegment> {
    if (!this.assetId) return { samples: new Float32Array(0), sampleRate: 48_000, channels: 2 };
    // Object-storage assets return a short-lived URL + byte range so audio bytes
    // go browser→S3 directly; local assets fall back to the proxy endpoint.
    const urlResponse = await fetch(
      `/api/media/${this.assetId}/audio-url?startMs=${Math.round(startMs)}&endMs=${Math.round(endMs)}`,
      { credentials: 'same-origin' },
    );
    if (urlResponse.ok) {
      const info = (await urlResponse.json()) as {
        url: string;
        startBytes: number;
        endBytes: number;
        sampleRate?: number;
        channels?: number;
        format?: string;
      };
      const ranged = await fetch(info.url, {
        headers: { Range: `bytes=${info.startBytes}-${info.endBytes}` },
      });
      if (!ranged.ok) throw new Error(`定位音频加载失败（HTTP ${ranged.status}）`);
      const sampleRate = info.sampleRate ?? 16_000;
      const channels = info.channels ?? 1;
      const format = (info.format ?? 's16le').toLowerCase();
      const buffer = await ranged.arrayBuffer();
      const samples = format === 's16le' ? s16leToFloat32(buffer) : new Float32Array(buffer);
      return { samples, sampleRate, channels };
    }
    const response = await fetch(
      `/api/media/${this.assetId}/audio?startMs=${Math.round(startMs)}&endMs=${Math.round(endMs)}`,
      { credentials: 'same-origin' },
    );
    if (!response.ok) throw new Error(`定位音频加载失败（HTTP ${response.status}）`);
    const sampleRate = Number(response.headers.get('x-audio-sample-rate')) || 16_000;
    const channels = Number(response.headers.get('x-audio-channels')) || 1;
    return { samples: new Float32Array(await response.arrayBuffer()), sampleRate, channels };
  }

  connect(handlers: RealtimeHandlers): RealtimeHandle {
    this.handlers = handlers;
    this.closedByClient = false;
    this.openSocket();
    return {
      close: () => {
        this.closedByClient = true;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        this.ws?.close();
        this.ws = null;
      },
      setEditingLine: (lineId: string | null) => {
        this.editingLineId = lineId;
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'presence', editingLineId: lineId }));
        }
      },
    };
  }

  private emit(event: RealtimeEvent): void {
    this.handlers?.onEvent(event);
  }

  private openSocket(): void {
    if (!this.projectId || this.closedByClient) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${window.location.host}/ws/projects/${this.projectId}`;
    const socket = new WebSocket(url);
    this.ws = socket;
    socket.onopen = () => {
      if (this.everConnected) {
        this.emit({ type: 'resync-required' });
      }
      this.everConnected = true;
      if (this.editingLineId) {
        socket.send(JSON.stringify({ type: 'presence', editingLineId: this.editingLineId }));
      }
    };
    socket.onmessage = (message) => {
      let parsed: WsMessage;
      try {
        parsed = JSON.parse(String(message.data)) as WsMessage;
      } catch {
        return;
      }
      if (parsed.type === 'hello') {
        const selfId = parsed.user?.id ?? this.selfId;
        this.selfId = selfId;
        const users = (parsed.users ?? []).map((user) => ({
          ...user,
          isSelf: user.id === selfId,
        }));
        this.emit({ type: 'presence', users });
      } else if (parsed.type === 'presence') {
        const users = (parsed.users ?? []).map((user) => ({
          ...user,
          isSelf: user.id === this.selfId,
        }));
        this.emit({ type: 'presence', users });
      } else if (parsed.type === 'operation' && parsed.entry) {
        this.emit({
          type: 'remote-operation',
          entry: parsed.entry,
          mutations: parsed.mutations ?? [],
        });
      } else if (parsed.type === 'resync-required') {
        this.emit({ type: 'resync-required' });
      }
    };
    socket.onclose = () => {
      this.ws = null;
      if (this.closedByClient) return;
      this.reconnectTimer = setTimeout(() => this.openSocket(), 2000);
    };
  }
}

let remoteInstance: RemoteBackend | null = null;

export function getRemoteBackend(): RemoteBackend {
  if (!remoteInstance) remoteInstance = new RemoteBackend();
  return remoteInstance;
}
