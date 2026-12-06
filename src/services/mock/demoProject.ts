/**
 * 演示项目数据：中文示例稿件、ASS 样式、说话人、媒体状态。
 * 时间轴固定（约 6 分 12 秒），保证频谱/关键帧/音频 mock 可复现。
 */
import type { ProjectSnapshot, Speaker, SubtitleLine } from '../../types';
import { parseAssPreview } from '../../utils/ass';
import { uuid } from '../../utils/time';
import { SAMPLE_ASS, SPEAKER_COLORS } from '../sampleAss';

export const DEMO_DURATION_MS = 372_000; // 6:12
export const DEMO_FPS = 23.976;

const CN_LINES = [
  '多年以后，当我再次回到这座小镇，',
  '车站的钟，仍旧停在离别的那一刻。',
  '你终于回来了。',
  '嗯，我回来了。这一次，不会再走了。',
  '雨是在傍晚时分落下来的。',
  '我没有带伞，只能躲进街角的旧书店。',
  '店主抬起头，看了我很久。',
  '「这本书，你上次没有带走。」',
  '我接过书，扉页上写着陌生的名字。',
  '窗外的雨声，忽然变得很远。',
  '那天之后，我再也没有见过她。',
  '直到多年后的今天，钟声再次响起。',
  '我沿着记忆中的路，一路向北。',
  '灯塔还亮着，像一颗不肯熄灭的星。',
  '门没有锁，桌上的茶还冒着热气。',
  '「你迟到了。」她说。',
  '「但我一直在等。」',
  '海风吹起她的长发，也吹散了这些年。',
  '我们都没有说话，只是并肩站着。',
  '远处，第一班渡轮拉响了汽笛。',
];

const JP_LINES = [
  'おかえりなさい、と言いたかったの。',
  '雨は夕方、静かに降り始めた。',
  '傘を持たずに、古い書店に駆け込んだ。',
  '店主は顔を上げ、しばらく私を見つめた。',
  '「この本、前に置き忘れていったでしょう」',
  '扉の名前は、見知らぬ文字で書かれていた。',
  '窓の外の雨音が、急に遠くなった。',
  'あの日から、私は彼女に会っていない。',
  '灯台はまだ灯っていて、星みたいに。',
  '「遅かったわね」と彼女は言った。',
  '「でも、ずっと待っていたの」',
  '海風が髪を揺らし、年月を運んでいく。',
];

const NARRATORS = ['旁白1', '旁白2', '旁白3'];

export function createDemoSnapshot(): ProjectSnapshot {
  const preview = parseAssPreview(SAMPLE_ASS);
  const now = Date.now();

  const speakerNames = [...preview.actors, '旁白3'];
  const speakers: Speaker[] = speakerNames.map((name, i) => ({
    id: `sp-${i + 1}`,
    name,
    color: SPEAKER_COLORS[i % SPEAKER_COLORS.length],
    order: i,
    lineCount: 0,
  }));

  const lines: SubtitleLine[] = [];
  let cursor = 2_000;
  let idx = 0;
  const push = (partial: Omit<SubtitleLine, 'id' | 'version' | 'updatedBy' | 'updatedAt'>) => {
    lines.push({ ...partial, id: uuid(), version: 1, updatedBy: '导入', updatedAt: now });
  };

  // 前 7 行来自样例 ASS（保持与向导预览一致）
  for (const d of preview.dialogues) {
    push({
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
    });
    idx++;
  }

  // 其余生成：旁白 / 中文 / 外文 交替，构成“已打轴待听译”的稿件
  cursor = 30_000;
  let cn = 0;
  let jp = 0;
  while (cursor < DEMO_DURATION_MS - 8_000) {
    const r = idx % 7;
    const dur = 2_200 + ((idx * 137) % 1_800);
    if (r === 0) {
      push({
        comment: false, layer: 0, startMs: cursor, endMs: cursor + dur + 1_200,
        style: '旁白', actor: NARRATORS[idx % NARRATORS.length],
        marginL: 0, marginR: 0, marginV: 0, effect: '',
        text: CN_LINES[cn % CN_LINES.length],
      });
      cn++;
    } else if (r === 3 || r === 5) {
      push({
        comment: false, layer: 0, startMs: cursor, endMs: cursor + dur,
        style: '外文', actor: idx % 2 ? '少女' : '少年',
        marginL: 0, marginR: 0, marginV: 0, effect: '',
        text: JP_LINES[jp % JP_LINES.length],
      });
      jp++;
    } else if (r === 6) {
      push({
        comment: false, layer: 0, startMs: cursor, endMs: cursor + 1_600,
        style: '剧中字', actor: '',
        marginL: 0, marginR: 0, marginV: 0, effect: '',
        text: `{\\fs40\\b1}${['三个月前', '同一天', '雨夜', '黎明前'][idx % 4]}`,
      });
    } else {
      push({
        comment: false, layer: 0, startMs: cursor, endMs: cursor + dur,
        style: '中文', actor: idx % 2 ? '少女' : '少年',
        marginL: 0, marginR: 0, marginV: 0, effect: '',
        text: CN_LINES[cn % CN_LINES.length],
      });
      cn++;
    }
    cursor += dur + 900 + ((idx * 71) % 700);
    idx++;
  }

  // 统计说话人行数
  const counts = new Map<string, number>();
  for (const l of lines) if (l.actor.trim()) counts.set(l.actor, (counts.get(l.actor) ?? 0) + 1);
  for (const s of speakers) s.lineCount = counts.get(s.name) ?? 0;

  return {
    meta: {
      id: 'demo-project',
      name: '示例项目：海边的钟（演示数据）',
      chineseStyle: '中文',
      foreignStyle: '外文',
      scriptInfo: preview.scriptInfo,
      extraSections: preview.extraSections,
      createdBy: '我（演示）',
    },
    styles: preview.styles,
    speakers,
    lines,
    revision: 1,
    media: {
      state: 'ready',
      progress: 1,
      backend: 'cpu（演示）',
      durationMs: DEMO_DURATION_MS,
      width: 1920,
      height: 1080,
      fps: DEMO_FPS,
      tracks: [
        { index: 0, language: 'jpn', codec: 'aac', channels: 2 },
        { index: 1, language: 'zho', codec: 'aac', channels: 2 },
      ],
    },
  };
}
