/**
 * 转码硬件后端探测/设置的前端契约。
 *
 * remote 模式对应（后端尚未实现，见 docs/FRONTEND_BACKEND_HANDOFF.md）：
 *   GET  /api/transcoder/hardware   → HardwareStatus（登录用户可读）
 *   POST /api/transcoder/probe      → HardwareStatus（管理员，真实编码一帧探测）
 *   PUT  /api/transcoder/settings   → HardwareStatus（管理员，持久化 backend/qsvLowPower）
 *
 * 后端返回 404 时抛出 HardwareUnsupportedError，UI 必须明确显示
 * “后端尚未提供探测数据”，绝不在前端伪造本机可用性。
 * mock 模式返回明确标注 source='mock-demo' 的演示数据。
 */

export type HardwareBackendKind = 'nvenc' | 'qsv' | 'vaapi' | 'cpu';
export type TranscoderBackendSetting = 'auto' | HardwareBackendKind;
export type QsvLowPowerSetting = 'auto' | 'on' | 'off';

/** 单个硬件后端的探测结果。available=null 表示尚未探测。 */
export interface HardwareBackendStatus {
  backend: HardwareBackendKind;
  /** FFmpeg 编码器名，如 h264_nvenc */
  encoder: string;
  /** 服务端是否已执行过真实编码探测 */
  probed: boolean;
  /** true=可用，false=探测失败，null=未探测 */
  available: boolean | null;
  /** QSV low_power 是否可用/启用；非 QSV 后端为 null */
  lowPower: boolean | null;
  /** 失败原因、驱动/编码器版本等诊断信息 */
  detail: string | null;
}

export interface HardwareStatus {
  /** 部署/管理员配置的转码后端 */
  configuredBackend: TranscoderBackendSetting;
  /** 部署/管理员配置的 QSV low_power 策略 */
  configuredQsvLowPower: QsvLowPowerSetting;
  /** 最近一次探测时间（毫秒时间戳），null=从未探测 */
  probedAt: number | null;
  backends: HardwareBackendStatus[];
  /** 最近一次任务实际使用的后端（来自 media_assets.backend / qsv_low_power_used） */
  lastUsed: { backend: HardwareBackendKind; lowPower: boolean; at: number } | null;
  /** 数据来源：server=真实后端；mock-demo=前端演示数据 */
  source: 'server' | 'mock-demo';
}

export interface HardwareSettingsInput {
  backend: TranscoderBackendSetting;
  qsvLowPower: QsvLowPowerSetting;
}

export const HARDWARE_BACKEND_ORDER: HardwareBackendKind[] = ['nvenc', 'qsv', 'vaapi', 'cpu'];

export const HARDWARE_BACKEND_LABELS: Record<HardwareBackendKind, string> = {
  nvenc: 'NVIDIA NVENC',
  qsv: 'Intel QSV',
  vaapi: 'AMD/Intel VAAPI',
  cpu: 'CPU（libx264）',
};

/** 后端尚未提供硬件探测接口。 */
export class HardwareUnsupportedError extends Error {
  readonly code = 'HARDWARE_API_MISSING' as const;
  constructor() {
    super('后端尚未提供硬件探测数据');
    this.name = 'HardwareUnsupportedError';
  }
}

/** 把 remote 响应状态归类：404/405 视为接口未实现。 */
export function isApiNotImplementedStatus(status: number): boolean {
  return status === 404 || status === 405;
}

/** mock 演示数据：仅用于无后端时展示界面，绝不声称代表本机真实探测。 */
export function getMockHardwareStatus(): HardwareStatus {
  return {
    configuredBackend: 'auto',
    configuredQsvLowPower: 'auto',
    probedAt: Date.now() - 60_000,
    backends: [
      {
        backend: 'nvenc',
        encoder: 'h264_nvenc',
        probed: true,
        available: false,
        lowPower: null,
        detail: '演示：未检测到 NVIDIA 设备',
      },
      {
        backend: 'qsv',
        encoder: 'h264_qsv',
        probed: true,
        available: true,
        lowPower: true,
        detail: '演示：iHD 驱动，支持 VAEntrypointEncSliceLP',
      },
      {
        backend: 'vaapi',
        encoder: 'h264_vaapi',
        probed: true,
        available: true,
        lowPower: null,
        detail: '演示：/dev/dri/renderD128',
      },
      {
        backend: 'cpu',
        encoder: 'libx264',
        probed: true,
        available: true,
        lowPower: null,
        detail: '演示：始终可用',
      },
    ],
    lastUsed: { backend: 'qsv', lowPower: true, at: Date.now() - 30_000 },
    source: 'mock-demo',
  };
}
