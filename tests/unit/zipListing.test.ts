/**
 * ZIP 中央目录解析（字体递归导入的客户端预检）。
 * 测试中手工构造最小合法 ZIP（中央目录 + EOCD），不依赖压缩库。
 */
import { describe, expect, it } from 'vitest';
import {
  fontEntriesFromZip,
  isFontEntryName,
  listZipEntries,
} from '../../src/services/zipListing';
import { buildZipDirectory } from '../helpers/zipFixture';

describe('ZIP 目录解析', () => {
  it('解析条目名（含子目录递归路径）', () => {
    const buffer = buildZipDirectory([
      'fonts/思源黑体.ttf',
      'fonts/serif/NotoSerif.otf',
      'readme.txt',
      'fonts/',
    ]);
    const entries = listZipEntries(buffer);
    expect(entries.map((e) => e.name)).toEqual([
      'fonts/思源黑体.ttf',
      'fonts/serif/NotoSerif.otf',
      'readme.txt',
      'fonts/',
    ]);
    expect(entries.find((e) => e.name === 'fonts/')?.directory).toBe(true);
  });

  it('递归筛出字体条目，忽略目录与非字体', () => {
    const buffer = buildZipDirectory([
      'a.ttf',
      'sub/dir/b.woff2',
      'sub/c.txt',
      '__MACOSX/._a.ttf',
      'd.WOFF',
    ]);
    const fonts = fontEntriesFromZip(listZipEntries(buffer));
    expect(fonts.map((f) => f.name)).toEqual(['a.ttf', 'sub/dir/b.woff2', 'd.WOFF']);
  });

  it('识别字体扩展名（大小写不敏感）', () => {
    expect(isFontEntryName('X.TTF')).toBe(true);
    expect(isFontEntryName('x.woff2')).toBe(true);
    expect(isFontEntryName('x.ttc')).toBe(false);
    expect(isFontEntryName('x.txt')).toBe(false);
  });

  it('非 ZIP 数据抛出明确错误', () => {
    expect(() => listZipEntries(new TextEncoder().encode('not a zip at all........').buffer)).toThrow(
      /ZIP/,
    );
    expect(() => listZipEntries(new ArrayBuffer(4))).toThrow(/ZIP/);
  });
});
