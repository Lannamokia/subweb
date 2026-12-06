/**
 * 中/外文配对空轴补全的纯规划逻辑。
 *
 * 规则：
 * - 中文行缺配对：在其后插入外文空轴；外文行缺配对：在其前插入中文空轴。
 * - 按时间轴顺序逐行处理，因此连续同语言行也会得到 中/外/中/外 的交错顺序。
 * - 同起止时间已有另一语言行时视为已配对，不再插入。
 * - 只识别项目配置的中文/外文默认样式；其他样式不参与配对。
 */
import type { ProjectMeta, SubtitleLine } from '../types';

export type PairRole = 'chinese' | 'foreign';

export interface PairStyleConfig {
  chineseStyle: string;
  foreignStyle: string;
}

export type PairStyleResult =
  | { ok: true; config: PairStyleConfig }
  | { ok: false; message: string };

export interface PairInsertion {
  sourceId: string;
  /** 要插入的空轴角色 */
  role: PairRole;
  /** true = 插在源行之前，false = 插在源行之后 */
  before: boolean;
}

type LineLike = Pick<SubtitleLine, 'id' | 'style' | 'startMs' | 'endMs'>;

export function resolvePairStyles(
  meta: Pick<ProjectMeta, 'chineseStyle' | 'foreignStyle'> | null,
  styles: Array<{ name: string }>,
): PairStyleResult {
  if (!meta) return { ok: false, message: '项目未加载，无法补全配对行' };
  const chineseStyle = meta.chineseStyle.trim();
  const foreignStyle = meta.foreignStyle.trim();
  if (!chineseStyle || !foreignStyle) {
    return { ok: false, message: '中文/外文默认样式未配置，无法补全配对行' };
  }
  if (chineseStyle === foreignStyle) {
    return {
      ok: false,
      message: '中文/外文默认样式相同，无法识别配对；请先在样式管理中配置为不同样式',
    };
  }
  const missing = [chineseStyle, foreignStyle].filter(
    (name) => !styles.some((style) => style.name === name),
  );
  if (missing.length) {
    return {
      ok: false,
      message: `默认样式「${missing.join('」「')}」已删除或不存在，请先在项目中重新配置`,
    };
  }
  return { ok: true, config: { chineseStyle, foreignStyle } };
}

export function roleOf(line: Pick<LineLike, 'style'>, config: PairStyleConfig): PairRole | null {
  if (line.style === config.chineseStyle) return 'chinese';
  if (line.style === config.foreignStyle) return 'foreign';
  return null;
}

function timeKey(line: Pick<LineLike, 'startMs' | 'endMs'>): string {
  return `${line.startMs}:${line.endMs}`;
}

/**
 * @param lines 整个项目的时间轴顺序
 * @param selectedIds null = 整个项目；数组 = 只处理这些行（仍按 lines 的时间轴顺序）
 */
export function planPairCompletion(
  lines: LineLike[],
  selectedIds: string[] | null,
  config: PairStyleConfig,
): PairInsertion[] {
  const selected = selectedIds ? new Set(selectedIds) : null;
  const chineseTimes = new Set<string>();
  const foreignTimes = new Set<string>();

  for (const line of lines) {
    const role = roleOf(line, config);
    if (role === 'chinese') chineseTimes.add(timeKey(line));
    else if (role === 'foreign') foreignTimes.add(timeKey(line));
  }

  const insertions: PairInsertion[] = [];
  for (const line of lines) {
    if (selected && !selected.has(line.id)) continue;
    const role = roleOf(line, config);
    if (!role) continue;
    const key = timeKey(line);

    if (role === 'chinese') {
      if (foreignTimes.has(key)) continue;
      insertions.push({ sourceId: line.id, role: 'foreign', before: false });
      // 同时间的其他中文行共享这一个新配对，避免重复插入。
      foreignTimes.add(key);
    } else {
      if (chineseTimes.has(key)) continue;
      insertions.push({ sourceId: line.id, role: 'chinese', before: true });
      chineseTimes.add(key);
    }
  }
  return insertions;
}
