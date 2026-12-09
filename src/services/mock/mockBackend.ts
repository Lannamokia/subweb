/**
 * Mock 后端：在浏览器内模拟“服务端 + WebSocket”。
 * - 持有独立的项目状态（相当于服务端数据库），应用 Mutation 时做行版本校验；
 * - 状态与操作日志持久化到 localStorage，刷新后仍在（模拟自动保存）；
 * - 模拟两名在线协作者的 presence 与偶发远程编辑；
 * - 提供 simulatePeerEdit 用于演示同行编辑冲突。
 *
 * 真实后端由 services/remote/remoteBackend.ts 实现，services/service.ts 负责选择。
 */
import type { MediaVersion, OperationEntry, PresenceUser, ProjectSnapshot, SubtitleLine } from '../../types';
import { generateAss, parseAssPreview } from '../../utils/ass';
import { uuid } from '../../utils/time';
import {
  SELF_USER,
  type ApplyMeta,
  type ApplyResult,
  type AudioSegment,
  type EditorService,
  type Mutation,
  type RealtimeHandle,
  type RealtimeHandlers,
  type VerticalTextRequest,
  type VerticalTextResult,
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

  async verticalText(request: VerticalTextRequest): Promise<VerticalTextResult> {
    const result = this.buildVertical(request, true);
    const forward: Mutation[] = [];
    const generatedBySource = result.generatedBySource;
    const source = this.state.lines.filter((line) => request.lineIds.includes(line.id));
    for (const line of source) {
      forward.push({
        kind: 'insert-lines',
        afterId: line.id,
        lines: generatedBySource[line.id] ?? [],
      });
    }
    forward.push({ kind: 'delete-lines', lines: source });
    const applied = await this.apply(forward, {
      userId: SELF_USER.id,
      userName: SELF_USER.name,
      isUndo: false,
      operationId: request.operationId ?? uuid(),
      summary: `竖排文字（${source.length} 行 → ${result.generatedLines.length} 行）`,
    });
    if (!applied.ok) throw new Error('竖排文字转换失败');
    return { ...result, revision: applied.revision };
  }

  async verticalTextPreview(request: VerticalTextRequest): Promise<VerticalTextResult> {
    return this.buildVertical(request, false);
  }

  private buildVertical(request: VerticalTextRequest, apply: boolean): VerticalTextResult {
    if (request.mode === 'drawing') {
      throw new Error('mock 演示模式不支持强制 drawing；请使用 remote 后端');
    }
    const ids = request.lineIds;
    if (!ids.length || new Set(ids).size !== ids.length) {
      throw new Error('请选择不重复的字幕行');
    }
    if (apply) {
      if (request.baseRevision !== this.revision) {
        throw new Error('项目已被更新，请刷新后重试');
      }
      if (!request.expectedVersions) throw new Error('缺少 expectedVersions');
    }
    const source = this.state.lines.filter((line) => ids.includes(line.id));
    if (source.length !== ids.length) throw new Error('选择集中包含不存在的行');
    if (apply) {
      for (const line of source) {
        if (request.expectedVersions?.[line.id] !== line.version) {
          throw new Error(`第 ${line.id} 行已被修改，请刷新后重试`);
        }
      }
    }
    const playResX = Number(this.state.meta.scriptInfo.PlayResX ?? 384);
    const playResY = Number(this.state.meta.scriptInfo.PlayResY ?? 288);
    const now = Date.now();
    const generatedBySource: Record<string, SubtitleLine[]> = {};
    const generated: SubtitleLine[] = [];
    const blockCenters: Record<string, { x: number; y: number }> = {};
    const warnings: string[] = [
      'mock 演示模式使用基础字符拆分，未执行 rustybuzz shaping；完整 shaping 请使用 remote 后端',
    ];
    const spacing = Number.isFinite(request.spacingRatio) ? request.spacingRatio : 0;
    const clampSpacing = Math.min(2, Math.max(-1, spacing));

    for (const line of source) {
      const style = this.state.styles.find((item) => item.name === line.style);
      if (!style) throw new Error(`样式「${line.style}」不存在`);
      const plain = line.text.replace(/\{[^}]*\}/g, '');
      const columns = plain
        .split(/\\N|\\n/)
        .map((column) => column.replace(/\\h/g, ' '))
        .filter((column) => column.length > 0);
      if (!columns.length) throw new Error(`第 ${line.id} 行没有可转换文本`);
      const cell = Math.max(1, style.fontsize);
      const gap = clampSpacing * cell;
      const pitch = cell + gap;
      const columnStep = cell * 1.5;
      const maxRows = Math.max(...columns.map((column) => Array.from(column).length));
      const blockW = columns.length * cell + (columns.length - 1) * cell * 0.5;
      const blockH = maxRows * cell + (maxRows - 1) * gap;
      const marginL = line.marginL > 0 ? line.marginL : style.marginL;
      const marginR = line.marginR > 0 ? line.marginR : style.marginR;
      const marginV = line.marginV > 0 ? line.marginV : style.marginV;
      const an = /\\an([1-9])/.exec(line.text)?.[1];
      const align = request.alignment ?? (an ? Number(an) : style.alignment);
      const pos = /\\pos\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/.exec(line.text);
      const move = /\\move\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)/.exec(
        line.text,
      );
      const anchored = (ax: number, ay: number): { left: number; top: number } => ({
        left:
          align % 3 === 1 ? ax : align % 3 === 2 ? ax - blockW / 2 : ax - blockW,
        top:
          Math.ceil(align / 3) === 3
            ? ay
            : Math.ceil(align / 3) === 2
              ? ay - blockH / 2
              : ay - blockH,
      });
      let start: { left: number; top: number };
      let end: { left: number; top: number };
      if (move) {
        start = anchored(Number(move[1]), Number(move[2]));
        end = anchored(Number(move[3]), Number(move[4]));
      } else if (pos) {
        start = anchored(Number(pos[1]), Number(pos[2]));
        end = { ...start };
      } else {
        const left =
          align % 3 === 1
            ? marginL
            : align % 3 === 2
              ? (marginL + playResX - marginR) / 2 - blockW / 2
              : playResX - marginR - blockW;
        const top =
          Math.ceil(align / 3) === 3
            ? marginV
            : Math.ceil(align / 3) === 2
              ? playResY / 2 - blockH / 2
              : playResY - marginV - blockH;
        start = { left, top };
        end = { left, top };
      }
      const blockCenterX = start.left + blockW / 2;
      const blockCenterY = start.top + blockH / 2;
      if (request.centerX !== undefined) {
        const dx = request.centerX - blockCenterX;
        start.left += dx;
        end.left += dx;
      }
      if (request.centerY !== undefined) {
        const dy = request.centerY - blockCenterY;
        start.top += dy;
        end.top += dy;
      }
      if (
        (request.centerX !== undefined && (request.centerX < 0 || request.centerX > playResX)) ||
        (request.centerY !== undefined && (request.centerY < 0 || request.centerY > playResY))
      ) {
        warnings.push('整块中心超出 PlayRes 范围；已按输入保留，可能被画面裁切');
      }
      if (
        start.left < 0 ||
        start.top < 0 ||
        start.left + blockW > playResX ||
        start.top + blockH > playResY
      ) {
        warnings.push('竖排块边界超出画面；未自动裁切');
      }
      blockCenters[line.id] = {
        x: start.left + blockW / 2,
        y: start.top + blockH / 2,
      };
      columns.forEach((column, columnIndex) => {
        Array.from(column).forEach((cluster, rowIndex) => {
          const sx = start.left + columnIndex * columnStep + cell / 2;
          const sy = start.top + rowIndex * pitch + cell / 2;
          const ex = end.left + columnIndex * columnStep + cell / 2;
          const ey = end.top + rowIndex * pitch + cell / 2;
          const position = move
            ? `\\move(${sx.toFixed(3)},${sy.toFixed(3)},${ex.toFixed(3)},${ey.toFixed(3)})`
            : `\\pos(${sx.toFixed(3)},${sy.toFixed(3)})`;
          const next: SubtitleLine = {
            ...line,
            id: uuid(),
            text: `{\\an5${position}\\fn${style.fontname}\\fs${style.fontsize}\\b${style.bold ? 1 : 0}\\i${style.italic ? 1 : 0}}${cluster}`,
            version: 1,
            updatedBy: SELF_USER.name,
            updatedAt: now,
          };
          (generatedBySource[line.id] ??= []).push(next);
          generated.push(next);
        });
      });
    }
    return {
      operationId: request.operationId ?? uuid(),
      revision: this.revision,
      generatedLines: generated,
      generatedBySource,
      warnings,
      textUnits: generated.length,
      drawingUnits: 0,
      blockCenters,
    };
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

  async getAudioSegment(startMs: number, endMs: number): Promise<AudioSegment> {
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
