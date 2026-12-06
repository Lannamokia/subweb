/**
 * 测试共用：构造只含中央目录与 EOCD 的最小 ZIP（listZipEntries 只读这两部分），
 * 不依赖压缩库。Vitest 与 Playwright 均可使用（无测试框架依赖）。
 */
export function buildZipDirectory(names: string[]): ArrayBuffer {
  const encoder = new TextEncoder();
  const central: number[] = [];
  const push16 = (arr: number[], v: number) => arr.push(v & 0xff, (v >> 8) & 0xff);
  const push32 = (arr: number[], v: number) =>
    arr.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff);

  for (const name of names) {
    const bytes = [...encoder.encode(name)];
    const header: number[] = [];
    push32(header, 0x02014b50); // central signature
    push16(header, 20); // version made by
    push16(header, 20); // version needed
    push16(header, 0x0800); // flags: UTF-8
    push16(header, 0); // method
    push16(header, 0); // time
    push16(header, 0); // date
    push32(header, 0); // crc
    push32(header, 0); // compressed
    push32(header, 0); // uncompressed
    push16(header, bytes.length); // name len
    push16(header, 0); // extra len
    push16(header, 0); // comment len
    push16(header, 0); // disk
    push16(header, 0); // internal attrs
    push32(header, 0); // external attrs
    push32(header, 0); // local header offset
    central.push(...header, ...bytes);
  }
  const eocd: number[] = [];
  push32(eocd, 0x06054b50);
  push16(eocd, 0); // disk
  push16(eocd, 0); // central disk
  push16(eocd, names.length);
  push16(eocd, names.length);
  push32(eocd, central.length);
  push32(eocd, 0); // central offset（本构造从 0 开始）
  push16(eocd, 0); // comment len
  return new Uint8Array([...central, ...eocd]).buffer;
}
