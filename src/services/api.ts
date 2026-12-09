/**
 * 数据服务接口 —— REST/WebSocket 边界。
 *
 * mock 与 remote 实现同一组接口；services/service.ts 按构建/运行开关选择，
 * 组件与 store 不感知传输细节。路径规划见 IMPLEMENTATION_PLAN.md 第 11 节：
 *   loadSnapshot   → GET  /api/projects/{id}
 *   apply          → POST /api/projects/{id}/operations（批量，幂等 operationId）
 *   listOperations → GET  /api/projects/{id}/operations?after=...
 *   exportAss      → GET  /api/projects/{id}/export.ass
 *   connect        → WS   /ws/projects/{id}
 *   getSpectrumTile/getAudioSegment → 鉴权 /media/{assetId}/spectrum|audio/...
 */
import type {
  AssStyle,
  MediaStatus,
  MediaVersion,
  OperationEntry,
  PresenceUser,
  ProjectSnapshot,
  Speaker,
  SpectrumManifest,
  SubtitleLine,
} from '../types';

export type LinePatch = Partial<
  Pick<
    SubtitleLine,
    | 'comment'
    | 'layer'
    | 'startMs'
    | 'endMs'
    | 'style'
    | 'actor'
    | 'marginL'
    | 'marginR'
    | 'marginV'
    | 'effect'
    | 'text'
  >
>;

/** 所有写操作都以 Mutation 表达，可正向执行也可逆向撤销（规划 10 节：撤销发送逆向操作） */
export type Mutation =
  | { kind: 'update-lines'; updates: { id: string; baseVersion: number; patch: LinePatch }[] }
  | { kind: 'insert-lines'; afterId: string | null; lines: SubtitleLine[] }
  | { kind: 'delete-lines'; lines: SubtitleLine[] }
  | { kind: 'move-lines'; ids: string[]; direction: -1 | 1 }
  | { kind: 'add-speaker'; speaker: Speaker }
  | { kind: 'update-speaker'; id: string; patch: Partial<Omit<Speaker, 'id'>> }
  | { kind: 'rename-speaker'; id: string; name: string }
  | {
      kind: 'merge-speakers';
      fromIds: string[];
      intoId: string;
      /** 撤销用：合并前各行的 actor */
      previousActors?: { lineId: string; actor: string }[];
      previousSpeakers?: Speaker[];
    }
  | { kind: 'delete-speaker'; id: string; mode: 'clear' }
  | { kind: 'set-default-styles'; chinese?: string; foreign?: string }
  | { kind: 'replace-styles'; styles: AssStyle[] };

export interface EditOp {
  id: string;
  summary: string;
  forward: Mutation[];
  inverse: Mutation[];
}

export interface ApplyConflict {
  lineId: string;
  serverLine: SubtitleLine;
  /** 客户端尝试写入的 patch，便于“基于新版本重试” */
  attemptedPatch: LinePatch;
}

export type ApplyResult =
  | { ok: true; revision: number }
  | { ok: false; reason: 'conflict'; conflicts: ApplyConflict[] }
  | { ok: false; reason: 'forbidden' | 'invalid'; message: string };

export type VerticalTextMode = 'auto' | 'text' | 'drawing';

export interface VerticalTextRequest {
  /** Apply only; preview may omit it. */
  operationId?: string;
  lineIds: string[];
  expectedVersions?: Record<string, number>;
  baseRevision?: number;
  spacingRatio: number;
  mode: VerticalTextMode;
  allowMissingGlyphs: boolean;
  /** Whole-block 1..9 alignment; omit to follow each source line. */
  alignment?: number;
  /** Exact whole-block center in PlayRes coordinates. */
  centerX?: number;
  centerY?: number;
}

/** Locator audio segment. `samples` is interleaved Float32 (-1..1). */
export interface AudioSegment {
  samples: Float32Array;
  sampleRate: number;
  channels: number;
}

export interface VerticalPoint {
  x: number;
  y: number;
}

export interface VerticalTextResult {
  operationId: string;
  revision: number;
  generatedLines: SubtitleLine[];
  generatedBySource: Record<string, SubtitleLine[]>;
  warnings: string[];
  textUnits: number;
  drawingUnits: number;
  blockCenters: Record<string, VerticalPoint>;
}

export interface ApplyMeta {
  userId: string;
  userName: string;
  isUndo: boolean;
  operationId: string;
  /** 客户端可读摘要（mock 直接采用；remote 由服务端生成摘要） */
  summary?: string;
  /** 本操作的逆操作（编辑历史单步回溯用；服务端可忽略） */
  inverseMutations?: Mutation[];
}

export type RealtimeEvent =
  | { type: 'presence'; users: PresenceUser[] }
  | { type: 'remote-operation'; entry: OperationEntry; mutations: Mutation[] }
  | { type: 'resync-required' };

export interface RealtimeHandle {
  close(): void;
  /** 上报本地正在编辑的行（软锁提示） */
  setEditingLine(lineId: string | null): void;
}

export interface RealtimeHandlers {
  onEvent(ev: RealtimeEvent): void;
}

export interface EditorService {
  readonly mode: 'mock' | 'remote';
  loadSnapshot(): Promise<ProjectSnapshot>;
  apply(mutations: Mutation[], meta: ApplyMeta): Promise<ApplyResult>;
  listOperations(afterRevision?: number): Promise<OperationEntry[]>;
  /** 读取单个操作的明细（forward 必返；inverse 视后端能力可能为 null） */
  getOperationDetail?(operationId: string): Promise<{
    forward: Mutation[];
    inverse: Mutation[] | null;
  } | null>;
  exportAss(): Promise<string>;
  /** Convert selected lines on the server and apply one atomic operation. */
  verticalText?(request: VerticalTextRequest): Promise<VerticalTextResult>;
  /** Read-only preview; must not write store, revision, history or audit. */
  verticalTextPreview?(request: VerticalTextRequest): Promise<VerticalTextResult>;
  /** 仅 mock：重置演示数据 */
  resetDemo?(): Promise<void>;

  getMediaStatus(): MediaStatus;
  getSpectrumManifest(): SpectrumManifest;
  /** 返回 tileColumns * binCount 的 uint8 对数能量（按列优先） */
  getSpectrumTile(levelIndex: number, tileIndex: number): Promise<Uint8Array>;
  getKeyframes(): Promise<number[]>;
  /** 16kHz 单声道 PCM（mock 合成，仅用于选区试听） */
  getAudioSegment(startMs: number, endMs: number): Promise<AudioSegment>;
  /** 媒体版本列表；未实现时由旧后端兼容路径隐藏版本管理。 */
  listMediaVersions?(): Promise<MediaVersion[]>;
  /** 激活一个 ready 版本，返回新的当前媒体状态。 */
  activateMediaVersion?(assetId: string): Promise<MediaStatus>;
  /** 删除一个非当前、非处理中的版本。 */
  deleteMediaVersion?(assetId: string): Promise<void>;

  connect(handlers: RealtimeHandlers): RealtimeHandle;
  /** 仅 mock：让虚拟协作者修改指定行，用于演示版本冲突 */
  simulatePeerEdit?(lineId: string): void;
}

export const SELF_USER = { id: 'user-self', name: '我（演示）' };
