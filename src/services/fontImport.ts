/**
 * 项目字体 ZIP 递归导入契约。
 *
 * remote 端点（后端待实现，见 docs/FRONTEND_BACKEND_HANDOFF.md）：
 *   POST /api/projects/{id}/fonts/import-zip   multipart: file=<zip>
 *   权限同单字体上传（editor+，CSRF）。服务端递归遍历 ZIP 内任意子目录，
 *   对每个字体条目执行与单字体上传一致的校验（magic、TTC 拒绝、去重、限额），
 *   逐项返回成功/跳过/错误明细；单个条目失败不影响其余条目。
 *
 * mock 模式仅解析 ZIP 目录结构做演示，明确标注未真实解压/上传。
 */
import { fontEntriesFromZip, listZipEntries } from './zipListing';
import type { RemoteProjectFont } from './remote/remoteBackend';

export interface FontZipSkippedEntry {
  name: string;
  reason: string;
}

export interface FontZipErrorEntry {
  name: string;
  message: string;
}

export interface FontZipImportResult {
  /** ZIP 内全部条目数（含目录与非字体文件） */
  totalEntries: number;
  /** 识别为字体文件的条目数 */
  fontEntries: number;
  imported: RemoteProjectFont[];
  skipped: FontZipSkippedEntry[];
  errors: FontZipErrorEntry[];
  /** mock-demo=前端仅解析目录的演示结果；server=后端真实解压导入 */
  source: 'server' | 'mock-demo';
}

/** 后端尚未提供 ZIP 导入接口。 */
export class FontZipUnsupportedError extends Error {
  readonly code = 'FONT_ZIP_API_MISSING' as const;
  constructor() {
    super('后端尚未提供 ZIP 递归导入接口');
    this.name = 'FontZipUnsupportedError';
  }
}

/** mock 演示：解析 ZIP 目录并生成明确标注的演示结果，不上传、不解压。 */
export async function mockFontZipImport(file: File): Promise<FontZipImportResult> {
  const entries = listZipEntries(await file.arrayBuffer());
  const fonts = fontEntriesFromZip(entries);
  return {
    totalEntries: entries.length,
    fontEntries: fonts.length,
    imported: [],
    skipped: fonts.map((entry) => ({
      name: entry.name,
      reason: 'mock 演示：仅解析 ZIP 目录结构，未真实解压或上传',
    })),
    errors: [],
    source: 'mock-demo',
  };
}
