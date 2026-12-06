/**
 * 最小 ZIP 中央目录解析：只读取条目名（含子目录递归路径），不解压内容。
 * 用于 ZIP 字体导入前的客户端预检与 mock 演示；真正的解压与校验由后端完成
 * （POST /api/projects/{id}/fonts/import-zip，见 docs/FRONTEND_BACKEND_HANDOFF.md）。
 */

export interface ZipEntryName {
  /** 完整路径（ZIP 内，可能含子目录） */
  name: string;
  directory: boolean;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;

export const FONT_ENTRY_EXTENSIONS = ['.ttf', '.otf', '.woff', '.woff2'];

export function isFontEntryName(name: string): boolean {
  const lower = name.toLowerCase();
  return FONT_ENTRY_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** 解析 ZIP 中央目录，返回全部条目名；非 ZIP 或结构损坏时抛错。 */
export function listZipEntries(buffer: ArrayBuffer): ZipEntryName[] {
  const view = new DataView(buffer);
  if (view.byteLength < 22) throw new Error('不是有效的 ZIP 文件（太小）');
  // EOCD 定长 22 字节，注释最长 65535，从尾部向前扫描签名
  const minPos = Math.max(0, view.byteLength - 22 - 65_535);
  let eocd = -1;
  for (let pos = view.byteLength - 22; pos >= minPos; pos -= 1) {
    if (view.getUint32(pos, true) === EOCD_SIGNATURE) {
      eocd = pos;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件（缺少目录结尾记录）');
  const entryCount = view.getUint16(eocd + 10, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  const entries: ZipEntryName[] = [];
  let pos = centralOffset;
  const decoder = new TextDecoder('utf-8');
  for (let i = 0; i < entryCount; i += 1) {
    if (pos + 46 > view.byteLength || view.getUint32(pos, true) !== CENTRAL_SIGNATURE) {
      throw new Error('ZIP 中央目录损坏');
    }
    const nameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const nameBytes = new Uint8Array(buffer, pos + 46, nameLength);
    const name = decoder.decode(nameBytes);
    entries.push({ name, directory: name.endsWith('/') });
    pos += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** 从 ZIP 条目名中筛出字体文件（递归任意子目录，忽略目录项与 __MACOSX）。 */
export function fontEntriesFromZip(entries: ZipEntryName[]): ZipEntryName[] {
  return entries.filter(
    (entry) =>
      !entry.directory && !entry.name.startsWith('__MACOSX/') && isFontEntryName(entry.name),
  );
}
