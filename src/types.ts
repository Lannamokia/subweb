/**
 * 领域类型。与 Rust 后端 server/src/models.rs 的 camelCase JSON 契约一致，
 * 仅覆盖前端所需字段。
 */

/** ASS V4+ 样式（字段与 Style: 行一一对应） */
export interface AssStyle {
  name: string;
  fontname: string;
  fontsize: number;
  primaryColor: string; // &HAABBGGRR
  secondaryColor: string;
  outlineColor: string;
  backColor: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikeout: boolean;
  scaleX: number;
  scaleY: number;
  spacing: number;
  angle: number;
  borderStyle: number;
  outline: number;
  shadow: number;
  alignment: number; // 1-9 小键盘布局
  marginL: number;
  marginR: number;
  marginV: number;
  encoding: number;
}

export interface SubtitleLine {
  id: string;
  comment: boolean;
  layer: number;
  /** 整数毫秒 */
  startMs: number;
  endMs: number;
  style: string;
  /** ASS Actor 字段；界面称“说话人”。空字符串表示未标注。 */
  actor: string;
  marginL: number;
  marginR: number;
  marginV: number;
  effect: string;
  text: string;
  /** 行版本，用于乐观并发控制 */
  version: number;
  updatedBy: string;
  updatedAt: number;
}

export interface Speaker {
  id: string;
  name: string;
  /** Web 端元数据颜色，不写入 ASS */
  color: string;
  order: number;
  /** 使用该行数（派生展示用） */
  lineCount: number;
}

export type MediaState =
  | 'none'
  | 'queued'
  | 'probing'
  | 'transcoding'
  | 'spectrum'
  | 'ready'
  | 'failed'
  | 'cancelled';

export interface AudioTrackInfo {
  index: number;
  language: string;
  codec: string;
  channels: number;
  sampleRate?: number;
}

export interface MediaVersion {
  assetId: string;
  originalName: string;
  createdAt: number;
  updatedAt: number;
  state: MediaState;
  progress: number;
  durationMs: number;
  width: number;
  height: number;
  fps: number;
  profileName: string;
  backend: string;
  storageBackend: string;
  active: boolean;
  renditions: string[];
  error?: string;
  cacheKey: string;
}

export interface MediaStatus {
  state: MediaState;
  progress: number; // 0-1
  backend: string; // nvenc|qsv|vaapi|cpu|demo
  durationMs: number;
  width: number;
  height: number;
  fps: number;
  tracks: AudioTrackInfo[];
  error?: string;
  /** 真实后端返回的媒体资产 id，用于 HLS/频谱/音频端点 */
  assetId?: string;
  profileName?: string;
  qsvLowPower?: 'auto' | 'on' | 'off';
  qsvLowPowerUsed?: boolean;
  renditions?: string[];
  /** `local` or `object`; older backends omit it. */
  storageBackend?: string;
  /** 媒体产物版本，用于浏览器缓存失效 */
  cacheKey?: string;
}

export interface ProjectMeta {
  id: string;
  name: string;
  /** 中文默认样式名 */
  chineseStyle: string;
  /** 外文默认样式名 */
  foreignStyle: string;
  scriptInfo: Record<string, string>;
  /** 导入时保留的未知区段原文（导出时原样带回） */
  extraSections: string[];
  createdBy: string;
  /** 可见 + 隐写水印是否启用 */
  watermarkEnabled?: boolean;
  /** 项目访问审计是否启用 */
  auditEnabled?: boolean;
}

/** 服务端签发的当前会话水印 token（含像素码字）。 */
export interface WatermarkToken {
  token: string;
  patternSeed: string;
  code: string;
  projectId: string;
  projectName: string;
  userId: string;
  userName: string;
  userShort: string;
  sessionShort: string;
  issuedAt: number;
  expiresAt: number;
  viewportWidth: number;
  viewportHeight: number;
  dpr: number;
}

/** 截图解码结果。 */
export interface DecodedWatermark {
  success: boolean;
  confidence: number;
  correlation: number;
  projectId: string;
  userId: string | null;
  userName: string | null;
  sessionShort: string | null;
  issuedAt: number | null;
  expiresAt: number | null;
  expired: boolean;
  imageSha256: string;
  diagnostics: string[];
}

/** 一条项目审计记录。 */
export interface AuditEntry {
  id: string;
  projectId: string;
  userId: string;
  userName: string;
  sessionShort: string;
  action: string;
  targetType: string;
  targetId: string;
  result: string;
  ip: string;
  userAgent: string;
  metadata: unknown;
  createdAt: number;
}

export interface AuditPage {
  items: AuditEntry[];
  total: number;
  page: number;
  pageSize: number;
}

export interface AuditFilters {
  userId?: string;
  action?: string;
  from?: number;
  to?: number;
  page?: number;
  pageSize?: number;
}

export interface ProjectSnapshot {
  meta: ProjectMeta;
  styles: AssStyle[];
  speakers: Speaker[];
  lines: SubtitleLine[];
  revision: number;
  media: MediaStatus;
}

export interface PresenceUser {
  id: string;
  name: string;
  color: string;
  isSelf: boolean;
  editingLineId: string | null;
  lastActiveAt: number;
}

export interface OperationEntry {
  id: string;
  revision: number;
  userId: string;
  userName: string;
  action: string;
  entityType: 'line' | 'speaker' | 'style' | 'project' | 'media';
  entityId: string;
  summary: string;
  at: number;
  /** 是否为撤销产生的逆向操作 */
  isUndo: boolean;
}

/** 频谱 manifest，与规划 9 节对应；前端只消费，不计算 FFT */
export interface SpectrumManifest {
  durationMs: number;
  sampleRate: number;
  fftSize: number;
  hopSize: number;
  binCount: number;
  levels: SpectrumLevel[];
  version: number;
}

export interface SpectrumLevel {
  /** 毫秒/列 */
  msPerColumn: number;
  columns: number;
  tileColumns: number;
  tileCount: number;
}

export type ViewMode = 'full' | 'subtitles-only' | 'video-subtitles' | 'audio-subtitles';

export type SaveState = 'saved' | 'dirty' | 'saving' | 'error';

/** 焦点上下文，用于快捷键分发 */
export type FocusContext = 'grid' | 'editbox' | 'audio' | 'video' | 'text' | 'global';
