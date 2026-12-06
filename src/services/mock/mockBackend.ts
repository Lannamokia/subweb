/**
 * Mock 后端：在浏览器内模拟“服务端 + WebSocket”。
 * - 持有独立的项目状态（相当于服务端数据库），应用 Mutation 时做行版本校验；
 * - 状态与操作日志持久化到 localStorage，刷新后仍在（模拟自动保存）；
 * - 模拟两名在线协作者的 presence 与偶发远程编辑；
 * - 提供 simulatePeerEdit 用于演示同行编辑冲突。
 *
 * 真实后端由 services/remote/remoteBackend.ts 实现，services/service.ts 负责选择。
 */
import type { MediaVersion, OperationEntry, PresenceUser, ProjectSnapshot } from '../../types';
import { generateAss, parseAssPreview } from '../../utils/ass';
import { uuid } from '../../utils/time';
import {
  SELF_USER,
  type ApplyMeta,
  type ApplyResult,
  type EditorService,
  type Mutation,
  type RealtimeHandle,
  type RealtimeHandlers,
} from '../api';
import { applyMutation, recomputeSpeakerCounts, type MutableState } from '../mutations';
import { createDemoSnapshot } from './demoProject';
import { getAudioSegment, getKeyframes, getSpectrumTile, SPECTRUM_MANIFEST } from './media';

const STORAGE_KEY = 'subweb-demo-project-v1';
const OPS_KEY = 'subweb-demo-ops-v1';
const OP_DETAILS_KEY = 'subweb-demo-op-details-v1';
const MAX_OP_DETAILS = 200;
const MEDIA_VERSIONS_KEY = 'subweb-demo-media-versions-v1';

interface OperationDetailRecord {
  forward: Mutation[];
  inverse: Mutation[] | null;
}

interface PersistedState {
  snapshot: ProjectSnapshot;
}

const PEERS: PresenceUser[] = [
  { id: 'peer-lin', name: '小林', color: '#3b82f6', isSelf: false, editingLineId: null, lastActiveAt: 0 },
  { id: 'peer-chen', name: '阿澈', color: '#f59e0b', isSelf: false, editingLineId: null, lastActiveAt: 0 },
];

function latency(ms = 120): Promise<void> {
  return new Promise((r) => setTimeout(r, ms + Math.random() * 80));
}

export class MockBackend implements EditorService {
  readonly mode = 'mock' as const;
  private state: MutableState;
  private revision: number;
  private media: ProjectSnapshot['media'];
  private operations: OperationEntry[] = [];
  private opDetails = new Map<string, OperationDetailRecord>();
  private handlers = new Set<RealtimeHandlers>();
  private peerTimer: ReturnType<typeof setInterval> | null = null;
  private presence: PresenceUser[] = [];
  private appliedOpIds = new Set<string>();
  private versions: MediaVersion[] = [];

  constructor() {
    const persisted = this.readStorage();
    if (persisted) {
      this.state = {
        meta: persisted.snapshot.meta,
        styles: persisted.snapshot.styles,
        speakers: persisted.snapshot.speakers,
        lines: persisted.snapshot.lines,
      };
      this.revision = persisted.snapshot.revision;
      this.media = persisted.snapshot.media;
      try {
        this.operations = JSON.parse(localStorage.getItem(OPS_KEY) ?? '[]') as OperationEntry[];
      } catch {
        this.operations = [];
      }
      try {
        const raw = JSON.parse(localStorage.getItem(OP_DETAILS_KEY) ?? '[]') as [
          string,
          OperationDetailRecord,
        ][];
        this.opDetails = new Map(raw);
      } catch {
        this.opDetails = new Map();
      }
    } else {
      const snap = createDemoSnapshot();
      this.state = { meta: snap.meta, styles: snap.styles, speakers: snap.speakers, lines: snap.lines };
      this.revision = snap.revision;
      this.media = snap.media;
      this.persist();
    }
    this.loadVersions();
  }

  private loadVersions(): void {
    try {
      const raw = localStorage.getItem(MEDIA_VERSIONS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as MediaVersion[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          this.versions = parsed;
          const active = parsed.find((version) => version.active);
          if (active) {
            this.media = {
              ...this.media,
              assetId: active.assetId,
              state: active.state,
              progress: active.progress,
              backend: active.backend,
              durationMs: active.durationMs,
              width: active.width,
              height: active.height,
              fps: active.fps,
              cacheKey: active.cacheKey,
            };
          }
          return;
        }
      }
    } catch {
      /* ignore */
    }
    this.seedVersions();
  }

  private seedVersions(): void {
    if (this.media.state === 'none') return;
    const currentId = this.media.assetId ?? 'demo-asset-current';
    const createdAt = Date.now() - 86_400_000;
    const base = {
      state: 'ready' as const,
      progress: 1,
      durationMs: this.media.durationMs,
      width: this.media.width || 1920,
      height: this.media.height || 1080,
      fps: this.media.fps || 23.976,
      profileName: this.media.profileName ?? '演示档位',
      backend: this.media.backend,
      storageBackend: 'local',
      renditions: this.media.renditions ?? ['1080p', '720p', '360p'],
      cacheKey: 'demo-1',
    };
    this.versions = [
      {
        ...base,
        assetId: currentId,
        originalName: '演示视频.mp4',
        createdAt,
        updatedAt: createdAt,
        active: true,
      },
      {
        ...base,
        assetId: 'demo-asset-old',
        originalName: '旧版演示.mp4',
        createdAt: createdAt - 3_600_000,
        updatedAt: createdAt - 3_600_000,
        active: false,
      },
    ];
    this.media = {
      ...this.media,
      assetId: currentId,
      cacheKey: base.cacheKey,
      renditions: base.renditions,
    };
    this.persistVersions();
  }

  private persistVersions(): void {
    try {
      localStorage.setItem(MEDIA_VERSIONS_KEY, JSON.stringify(this.versions));
    } catch {
      /* ignore */
    }
  }

  async listMediaVersions(): Promise<MediaVersion[]> {
    await latency(40);
    return this.versions.map((version) => ({
      ...version,
      active: version.assetId === this.media.assetId,
    }));
  }

  async activateMediaVersion(assetId: string): Promise<ProjectSnapshot['media']> {
    await latency(60);
    const version = this.versions.find((entry) => entry.assetId === assetId);
    if (!version) throw new Error('媒体版本不存在');
    if (version.state !== 'ready') throw new Error('只能切换到已就绪的媒体版本');
    this.media = {
      ...this.media,
      assetId,
      state: 'ready',
      progress: 1,
      backend: version.backend,
      durationMs: version.durationMs,
      width: version.width,
      height: version.height,
      fps: version.fps,
      profileName: version.profileName,
      renditions: version.renditions,
      cacheKey: version.cacheKey,
    };
    this.versions = this.versions.map((entry) => ({ ...entry, active: entry.assetId === assetId }));
    this.persist();
    this.persistVersions();
    return { ...this.media };
  }

  async deleteMediaVersion(assetId: string): Promise<void> {
    await latency(40);
    const version = this.versions.find((entry) => entry.assetId === assetId);
    if (!version) throw new Error('媒体版本不存在');
    if (version.assetId === this.media.assetId) throw new Error('不能删除当前媒体版本');
    if (version.state !== 'ready' && version.state !== 'failed' && version.state !== 'cancelled') {
      throw new Error('请先取消处理中的媒体版本');
    }
    this.versions = this.versions.filter((entry) => entry.assetId !== assetId);
    this.persistVersions();
  }

  private readStorage(): PersistedState | null {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as PersistedState;
      if (!parsed?.snapshot?.lines?.length) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private persist(): void {
    try {
      const snapshot: ProjectSnapshot = {
        meta: this.state.meta,
        styles: this.state.styles,
        speakers: this.state.speakers,
        lines: this.state.lines,
        revision: this.revision,
        media: this.media,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ snapshot }));
      localStorage.setItem(OPS_KEY, JSON.stringify(this.operations.slice(-500)));
      // 操作明细（编辑历史回溯用）容量有限，保留最近若干条
      const entries = [...this.opDetails.entries()].slice(-MAX_OP_DETAILS);
      this.opDetails = new Map(entries);
      localStorage.setItem(OP_DETAILS_KEY, JSON.stringify(entries));
    } catch {
      // localStorage 不可用时静默降级为内存态
    }
  }

  async loadSnapshot(): Promise<ProjectSnapshot> {
    await latency(80);
    return {
      meta: { ...this.state.meta },
      styles: this.state.styles.map((s) => ({ ...s })),
      speakers: this.state.speakers.map((s) => ({ ...s })),
      lines: this.state.lines.map((l) => ({ ...l })),
      revision: this.revision,
      media: { ...this.media },
    };
  }

  async apply(mutations: Mutation[], meta: ApplyMeta): Promise<ApplyResult> {
    await latency();
    // 幂等：同一 operationId 重复提交直接视为成功（规划 10 节）
    if (this.appliedOpIds.has(meta.operationId)) {
      return { ok: true, revision: this.revision };
    }
    // 先整体校验（版本冲突），全部通过才落库
    const draft: MutableState = {
      meta: { ...this.state.meta },
      styles: this.state.styles.map((s) => ({ ...s })),
      speakers: this.state.speakers.map((s) => ({ ...s })),
      lines: this.state.lines.map((l) => ({ ...l })),
    };
    for (const m of mutations) {
      const r = applyMutation(draft, m, { checkVersions: true, userName: meta.userName });
      if (!r.ok) return { ok: false, reason: 'conflict', conflicts: r.conflicts };
    }
    this.state = draft;
    this.revision += 1;
    this.appliedOpIds.add(meta.operationId);
    if (this.appliedOpIds.size > 2000) {
      this.appliedOpIds = new Set([...this.appliedOpIds].slice(-1000));
    }
    const entry: OperationEntry = {
      id: meta.operationId,
      revision: this.revision,
      userId: meta.userId,
      userName: meta.userName,
      action: mutations.map((m) => m.kind).join('+'),
      entityType: 'line',
      entityId: mutations[0]?.kind ?? '',
      summary: meta.summary ?? summarize(mutations, meta.isUndo),
      at: Date.now(),
      isUndo: meta.isUndo,
    };
    this.operations.push(entry);
    this.opDetails.set(meta.operationId, {
      forward: structuredClone(mutations),
      inverse: meta.inverseMutations ? structuredClone(meta.inverseMutations) : null,
    });
    this.persist();
    this.broadcast({
      type: 'remote-operation',
      entry,
      mutations: structuredClone(mutations),
    });
    return { ok: true, revision: this.revision };
  }

  async listOperations(afterRevision = 0): Promise<OperationEntry[]> {
    await latency(60);
    return this.operations.filter((o) => o.revision > afterRevision);
  }

  async getOperationDetail(
    operationId: string,
  ): Promise<{ forward: Mutation[]; inverse: Mutation[] | null } | null> {
    await latency(40);
    const detail = this.opDetails.get(operationId);
    if (!detail) return null;
    return structuredClone(detail);
  }

  async exportAss(): Promise<string> {
    await latency();
    return generateAss(this.state.meta, this.state.styles, this.state.lines);
  }

  async resetDemo(): Promise<void> {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(OPS_KEY);
    localStorage.removeItem(OP_DETAILS_KEY);
    this.opDetails.clear();
    const snap = createDemoSnapshot();
    this.state = { meta: snap.meta, styles: snap.styles, speakers: snap.speakers, lines: snap.lines };
    this.revision = snap.revision;
    this.media = snap.media;
    this.operations = [];
    this.versions = [];
    try {
      localStorage.removeItem(MEDIA_VERSIONS_KEY);
    } catch {
      /* ignore */
    }
    this.seedVersions();
    this.persist();
  }

  /** 向导“创建项目”：用导入的 ASS 替换当前项目（真实后端为 POST /api/projects） */
  importProject(name: string, assText: string, chineseStyle: string, foreignStyle: string): void {
    const preview = parseAssPreview(assText);
    const now = Date.now();
    const speakers = preview.actors.map((a, i) => ({
      id: `sp-${i + 1}`,
      name: a,
      color: ['#e57373', '#64b5f6', '#81c784', '#ffb74d', '#ba68c8', '#4dd0e1'][i % 6],
      order: i,
      lineCount: 0,
    }));
    const lines = preview.dialogues.map((d) => ({
      id: uuid(),
      comment: d.comment,
      layer: 0,
      startMs: d.startMs,
      endMs: d.endMs,
      style: d.style,
      actor: d.actor,
      marginL: 0,
      marginR: 0,
      marginV: 0,
      effect: '',
      text: d.text,
      version: 1,
      updatedBy: '导入',
      updatedAt: now,
    }));
    const counts = new Map<string, number>();
    for (const l of lines) if (l.actor.trim()) counts.set(l.actor, (counts.get(l.actor) ?? 0) + 1);
    for (const s of speakers) s.lineCount = counts.get(s.name) ?? 0;
    this.state = {
      meta: {
        id: uuid(),
        name,
        chineseStyle,
        foreignStyle,
        scriptInfo: preview.scriptInfo,
        extraSections: preview.extraSections,
        createdBy: SELF_USER.name,
      },
      styles: preview.styles,
      speakers,
      lines,
    };
    this.revision = 1;
    this.operations = [];
    this.persist();
  }

  getMediaStatus() {
    return { ...this.media };
  }

  getSpectrumManifest() {
    return SPECTRUM_MANIFEST;
  }

  async getSpectrumTile(levelIndex: number, tileIndex: number): Promise<Uint8Array> {
    await latency(30);
    return getSpectrumTile(levelIndex, tileIndex);
  }

  async getKeyframes(): Promise<number[]> {
    await latency(40);
    return getKeyframes();
  }

  async getAudioSegment(startMs: number, endMs: number): Promise<Float32Array> {
    await latency(60);
    return getAudioSegment(startMs, endMs);
  }

  connect(handlers: RealtimeHandlers): RealtimeHandle {
    this.handlers.add(handlers);
    this.presence = [
      { id: SELF_USER.id, name: SELF_USER.name, color: '#22c55e', isSelf: true, editingLineId: null, lastActiveAt: Date.now() },
      ...PEERS.map((p) => ({ ...p, lastActiveAt: Date.now() })),
    ];
    this.emitPresence();
    if (!this.peerTimer) this.startPeerSimulation();
    return {
      close: () => {
        this.handlers.delete(handlers);
      },
      setEditingLine: (lineId: string | null) => {
        const self = this.presence.find((p) => p.isSelf);
        if (self) {
          self.editingLineId = lineId;
          self.lastActiveAt = Date.now();
          this.emitPresence();
        }
      },
    };
  }

  simulatePeerEdit(lineId: string): void {
    const line = this.state.lines.find((l) => l.id === lineId);
    if (!line) return;
    const peer = PEERS[Math.floor(Math.random() * PEERS.length)];
    const mutations: Mutation[] = [
      {
        kind: 'update-lines',
        updates: [
          {
            id: lineId,
            baseVersion: line.version,
            patch: { text: `${line.text}〔${peer.name}的修改〕` },
          },
        ],
      },
    ];
    const draft: MutableState = {
      meta: { ...this.state.meta },
      styles: this.state.styles,
      speakers: this.state.speakers,
      lines: this.state.lines.map((l) => ({ ...l })),
    };
    const r = applyMutation(draft, mutations[0], { checkVersions: false, userName: peer.name });
    if (!r.ok) return;
    this.state = draft;
    this.revision += 1;
    const entry: OperationEntry = {
      id: uuid(),
      revision: this.revision,
      userId: peer.id,
      userName: peer.name,
      action: 'update-lines',
      entityType: 'line',
      entityId: lineId,
      summary: `${peer.name} 修改了第 ${this.state.lines.findIndex((l) => l.id === lineId) + 1} 行`,
      at: Date.now(),
      isUndo: false,
    };
    this.operations.push(entry);
    this.persist();
    this.broadcast({ type: 'remote-operation', entry, mutations });
  }

  private startPeerSimulation(): void {
    this.peerTimer = setInterval(() => {
      // presence 心跳：随机让某个虚拟用户“开始编辑”某行
      const peer = this.presence.find((p) => !p.isSelf && Math.random() < 0.5);
      if (peer) {
        const line = this.state.lines[Math.floor(Math.random() * this.state.lines.length)];
        peer.editingLineId = Math.random() < 0.6 ? line.id : null;
        peer.lastActiveAt = Date.now();
        this.emitPresence();
      }
    }, 12_000);
  }

  private emitPresence(): void {
    this.broadcast({ type: 'presence', users: this.presence.map((p) => ({ ...p })) });
  }

  private broadcast(ev: Parameters<RealtimeHandlers['onEvent']>[0]): void {
    for (const h of this.handlers) h.onEvent(ev);
  }
}

function summarize(mutations: Mutation[], isUndo: boolean): string {
  const first = mutations[0];
  const prefix = isUndo ? '撤销：' : '';
  switch (first?.kind) {
    case 'update-lines':
      return `${prefix}修改 ${first.updates.length} 行`;
    case 'insert-lines':
      return `${prefix}插入 ${first.lines.length} 行`;
    case 'delete-lines':
      return `${prefix}删除 ${first.lines.length} 行`;
    case 'move-lines':
      return `${prefix}移动 ${first.ids.length} 行`;
    case 'add-speaker':
      return `${prefix}新建说话人「${first.speaker.name}」`;
    case 'rename-speaker':
      return `${prefix}重命名说话人`;
    case 'merge-speakers':
      return `${prefix}合并说话人`;
    case 'delete-speaker':
      return `${prefix}删除说话人`;
    case 'update-speaker':
      return `${prefix}修改说话人`;
    case 'set-default-styles':
      return `${prefix}修改默认样式`;
    case 'replace-styles':
      return `${prefix}更新样式表`;
    default:
      return `${prefix}操作`;
  }
}

let instance: MockBackend | null = null;
export function getMockBackend(): MockBackend {
  if (!instance) instance = new MockBackend();
  return instance;
}

/** 服务入口：后端就绪后在这里切换为 HTTP/WS 实现 */
export function getEditorService(): EditorService {
  return getMockBackend();
}

export { recomputeSpeakerCounts };
