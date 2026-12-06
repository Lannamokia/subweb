/**
 * 全局对象存储（S3 兼容）契约与校验。
 *
 * 设计目标：浏览器直传对象存储，剥离服务器上行带宽——绝不设计成
 * “浏览器 → Rust → S3” 中转。AccessKey/Secret 只保存在服务端，
 * 永不下发浏览器；浏览器只拿到短时、限定 key/大小的预签名 URL。
 *
 * remote 端点（后端待实现，见 docs/FRONTEND_BACKEND_HANDOFF.md）：
 *   GET /api/admin/storage          → ObjectStorageSettings（secret 不回显，仅 secretSet）
 *   PUT /api/admin/storage          → 保存（secretAccessKey 仅在更换时提交）
 *   POST /api/admin/storage/test    → StorageTestResult
 *   GET/PUT /api/projects/{id}/storage → 项目存储后端选择（owner）
 * 404/405 → StorageUnsupportedError，UI 明确“后端尚未提供”，不上传到错误端点。
 */

export interface ObjectStorageSettings {
  /** 允许项目选择对象存储 */
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  /** S3 path-style（MinIO 等需要） */
  pathStyle: boolean;
  accessKeyId: string;
  /** secret 永不回显；true 表示服务端已保存 */
  secretSet: boolean;
  /** 对象 key 前缀，如 subweb/ */
  prefix: string;
  /** 私有 bucket（播放走签名 URL 或 CDN 鉴权） */
  privateBucket: boolean;
  /** CDN/自定义媒体 base URL（可空；空则用预签名 URL） */
  cdnBaseUrl: string;
}

/** 保存时提交的形状：secret 仅在管理员输入新值时携带 */
export interface ObjectStorageSettingsInput extends Omit<ObjectStorageSettings, 'secretSet'> {
  secretAccessKey?: string;
}

export interface StorageTestResult {
  ok: boolean;
  message: string;
  latencyMs: number | null;
  bucketReachable: boolean | null;
  /** mock-demo=演示结果，未真实连接 S3 */
  source: 'server' | 'mock-demo';
}

export type ProjectStorageBackend = 'local' | 'object';

export interface ProjectStorageInfo {
  backend: ProjectStorageBackend;
  /** 全局是否允许对象存储（管理员开关） */
  objectStorageAllowed: boolean;
  /** 已有媒体数量（切换只影响新媒体；迁移需后端任务） */
  existingMediaCount: number | null;
  source: 'server' | 'mock-demo';
}

export class StorageUnsupportedError extends Error {
  readonly code = 'STORAGE_API_MISSING' as const;
  constructor() {
    super('后端尚未提供对象存储接口');
    this.name = 'StorageUnsupportedError';
  }
}

export interface StorageValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

/** 校验对象存储设置（纯函数）。 */
export function validateStorageSettings(input: ObjectStorageSettingsInput): StorageValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!input.endpoint.trim()) {
    errors.push('Endpoint 不能为空');
  } else {
    try {
      const url = new URL(input.endpoint.trim());
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        errors.push('Endpoint 必须是 http(s) URL');
      }
      if (url.protocol === 'http:') {
        warnings.push(
          'Endpoint 使用 HTTP：浏览器直传在 HTTPS 页面下会被混合内容策略拦截，生产环境请使用 HTTPS。',
        );
      }
    } catch {
      errors.push('Endpoint 不是合法的 URL');
    }
  }
  if (!input.bucket.trim()) errors.push('Bucket 不能为空');
  if (!/^[a-z0-9][a-z0-9.-]{1,62}$/.test(input.bucket.trim()) && input.bucket.trim()) {
    warnings.push('Bucket 名称不符合常见 S3 命名规则（小写字母/数字/点/横线）');
  }
  if (!input.accessKeyId.trim()) errors.push('Access Key ID 不能为空');
  if (input.prefix && !/^[\w./-]*\/?$/.test(input.prefix)) {
    errors.push('路径前缀只能包含字母、数字、点、横线、下划线和斜线');
  }
  if (input.cdnBaseUrl.trim()) {
    try {
      const url = new URL(input.cdnBaseUrl.trim());
      if (url.protocol !== 'https:') {
        warnings.push('CDN base URL 建议使用 HTTPS，否则 HTTPS 页面播放会被混合内容拦截。');
      }
    } catch {
      errors.push('CDN base URL 不是合法的 URL');
    }
  }
  if (input.enabled && !input.region.trim()) {
    warnings.push('Region 为空：部分 S3 兼容服务要求显式 region（如 us-east-1）。');
  }
  return { ok: errors.length === 0, errors, warnings };
}

/** 部署指导（展示在设置页；不依赖外部链接） */
export const STORAGE_DEPLOY_NOTES: string[] = [
  '浏览器直传要求 bucket CORS 允许本站来源的 PUT/GET/HEAD，并暴露 ETag 响应头（ExposeHeaders: ETag）。',
  '页面为 HTTPS 时，Endpoint 与 CDN 也必须为 HTTPS，否则浏览器按混合内容拦截。',
  '若站点设置了 CSP，需要把 Endpoint 与 CDN 域名加入 connect-src（直传）与 media-src（播放）。',
  '私有 bucket 的播放由后端签发短时预签名 URL 或经 CDN 鉴权，媒体带宽不再经过 Rust 服务器。',
  'Secret Access Key 只保存在服务端，永不回显、永不下发浏览器；浏览器仅持有短时、限定 key 的预签名 URL。',
];

const MOCK_STORAGE_KEY = 'subweb-demo-storage-v1';

export function getMockStorageSettings(): ObjectStorageSettings {
  try {
    const raw = localStorage.getItem(MOCK_STORAGE_KEY);
    if (raw) return JSON.parse(raw) as ObjectStorageSettings;
  } catch {
    /* ignore */
  }
  return {
    enabled: true,
    endpoint: 'https://s3.example.com',
    region: 'us-east-1',
    bucket: 'subweb-media',
    pathStyle: true,
    accessKeyId: 'DEMOACCESSKEY',
    secretSet: true,
    prefix: 'subweb/',
    privateBucket: true,
    cdnBaseUrl: '',
  };
}

export function saveMockStorageSettings(input: ObjectStorageSettingsInput): ObjectStorageSettings {
  const next: ObjectStorageSettings = {
    enabled: input.enabled,
    endpoint: input.endpoint,
    region: input.region,
    bucket: input.bucket,
    pathStyle: input.pathStyle,
    accessKeyId: input.accessKeyId,
    secretSet: input.secretAccessKey ? true : getMockStorageSettings().secretSet,
    prefix: input.prefix,
    privateBucket: input.privateBucket,
    cdnBaseUrl: input.cdnBaseUrl,
  };
  try {
    localStorage.setItem(MOCK_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  return next;
}

export function getMockStorageTestResult(): StorageTestResult {
  return {
    ok: true,
    message: 'mock 演示：未真实连接 S3；remote 模式由后端用服务端凭据测试连通性。',
    latencyMs: 42,
    bucketReachable: true,
    source: 'mock-demo',
  };
}
