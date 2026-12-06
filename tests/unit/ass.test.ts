import { describe, expect, it } from 'vitest';
import { generateAss, parseAssPreview } from '../../src/utils/ass';
import { SAMPLE_ASS } from '../../src/services/sampleAss';
import { buildPreviewDocument } from '../../src/utils/previewAss';
import type { ProjectMeta, SubtitleLine } from '../../src/types';

describe('parseAssPreview（mock 导入解析）', () => {
  const preview = parseAssPreview(SAMPLE_ASS);

  it('解析 Script Info', () => {
    expect(preview.scriptInfo.Title).toContain('示例项目');
    expect(preview.scriptInfo.PlayResX).toBe('1920');
  });

  it('解析全部样式', () => {
    const names = preview.styles.map((s) => s.name);
    expect(names).toEqual(['Default', '中文', '外文', '旁白', '剧中字']);
    const cn = preview.styles.find((s) => s.name === '中文')!;
    expect(cn.fontname).toBe('Source Han Sans SC');
    expect(cn.alignment).toBe(2);
    const foreign = preview.styles.find((s) => s.name === '外文')!;
    expect(foreign.italic).toBe(true); // -1 → true
  });

  it('解析 Dialogue 与 Comment，Actor 汇总', () => {
    expect(preview.lineCount).toBeGreaterThan(5);
    expect(preview.actors).toContain('旁白1');
    expect(preview.actors).toContain('少女');
    const comment = preview.dialogues.find((d) => d.comment);
    expect(comment?.text).toContain('校对');
  });

  it('Text 中的逗号不被拆分', () => {
    const d = preview.dialogues.find((x) => x.text.includes('车站的钟'));
    expect(d?.text).toBe('车站的钟, 仍旧停在离别的那一刻。');
  });

  it('清理 Garbage 区段，同时保留其他未知区段', () => {
    expect(preview.extraSections).toEqual([]);
    const withUnknown = parseAssPreview(`${SAMPLE_ASS}\n[Custom Metadata]\nKeep: yes\n`);
    expect(withUnknown.extraSections.join('\n')).toContain('[Custom Metadata]');
    expect(withUnknown.extraSections.join('\n')).toContain('Keep: yes');
  });
});

describe('generateAss 导出', () => {
  it('导出后可再次解析且字段语义一致（导入→导出→再导入）', () => {
    const preview = parseAssPreview(SAMPLE_ASS);
    const meta = {
      id: 't',
      name: 't',
      chineseStyle: '中文',
      foreignStyle: '外文',
      scriptInfo: preview.scriptInfo,
      extraSections: [
        ...preview.extraSections,
        '[ aEgIsUb PrOjEcT GaRbAgE ]\nLast Style Storage: legacy',
        '[Custom Metadata]\nKeep: yes',
      ],
      createdBy: 'test',
    };
    const lines = preview.dialogues.map((d, i) => ({
      id: `l${i}`,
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
      version: 1,
      updatedBy: 't',
      updatedAt: 0,
    }));
    const ass = generateAss(meta, preview.styles, lines);
    const re = parseAssPreview(ass);
    expect(re.lineCount).toBe(preview.lineCount);
    expect(re.styles.map((s) => s.name)).toEqual(preview.styles.map((s) => s.name));
    for (let i = 0; i < lines.length; i++) {
      expect(re.dialogues[i].startMs).toBe(lines[i].startMs);
      expect(re.dialogues[i].endMs).toBe(lines[i].endMs);
      expect(re.dialogues[i].text).toBe(lines[i].text);
      expect(re.dialogues[i].actor).toBe(lines[i].actor);
      expect(re.dialogues[i].comment).toBe(lines[i].comment);
    }
    expect(ass.toLowerCase()).not.toContain('aegisub project garbage');
    expect(re.extraSections.join('\n')).toContain('[Custom Metadata]');
    expect(re.extraSections.join('\n')).toContain('Keep: yes');
  });
});

describe('libass 负字距预览与导出兼容', () => {
  const imported = parseAssPreview(SAMPLE_ASS);
  const styles = imported.styles.map((style) =>
    style.name === 'Default' ? { ...style, spacing: -8 } : style,
  );
  const meta: ProjectMeta = {
    id: 'spacing-test',
    name: 'spacing-test',
    chineseStyle: '中文',
    foreignStyle: '外文',
    scriptInfo: imported.scriptInfo,
    extraSections: [],
    createdBy: 'test',
  };
  const line = (text: string, style = 'Default', comment = false): SubtitleLine => ({
    id: 'line-1',
    comment,
    layer: 0,
    startMs: 0,
    endMs: 1000,
    style,
    actor: '',
    marginL: 0,
    marginR: 0,
    marginV: 0,
    effect: '',
    text,
    version: 1,
    updatedBy: 'test',
    updatedAt: 0,
  });
  const preview = (value: SubtitleLine) => buildPreviewDocument(meta, styles, [value]).ass;

  it('负样式导出为零并逐行注入，项目内样式值不被修改', () => {
    const source = line('负字距文本');
    const ass = preview(source);
    expect(ass).toMatch(/Style: Default,[^\n]*,\s*0,\s*0,\s*1,/);
    expect(ass).toContain('Default,,0,0,0,,{\\fsp-8}负字距文本');
    expect(generateAss(meta, styles, [source])).toBe(ass);
    expect(styles.find((style) => style.name === 'Default')?.spacing).toBe(-8);
  });

  it('已有 fsp 优先，样式重置后恢复目标样式的负字距', () => {
    const ass = preview(line('{\\fsp3}A{\\rDefault}B{\\r中文}C{\\rDefault\\fsp4}D'));
    expect(ass).toContain(
      '{\\fsp-8}{\\fsp3}A{\\rDefault\\fsp-8}B{\\r中文}C{\\rDefault\\fsp4}D',
    );
  });

  it('非负样式、无负字距样式和注释行保持原文本', () => {
    expect(preview(line('普通文本', '中文'))).toContain('中文,,0,0,0,,普通文本');
    expect(preview(line('注释文本', 'Default', true))).toContain('Default,,0,0,0,,注释文本');
    const normalStyles = styles.map((style) => ({ ...style, spacing: Math.max(0, style.spacing) }));
    expect(buildPreviewDocument(meta, normalStyles, [line('{\\b1}原文')]).ass).toContain(
      'Default,,0,0,0,,{\\b1}原文',
    );
  });

  it('正字距保留标准 Spacing，不添加行内 fsp', () => {
    const positiveStyles = styles.map((style) =>
      style.name === 'Default' ? { ...style, spacing: 8 } : style,
    );
    const ass = buildPreviewDocument(meta, positiveStyles, [line('正字距文本')]).ass;
    expect(ass).toMatch(/Style: Default,[^\n]*,\s*8,\s*0,\s*1,/);
    expect(ass).toContain('Default,,0,0,0,,正字距文本');
    expect(ass).not.toContain('\\fsp');
  });
});
