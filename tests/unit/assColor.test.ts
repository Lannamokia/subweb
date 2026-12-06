/**
 * ASS 颜色转换与样式校验测试。
 */
import { describe, expect, it } from 'vitest';
import {
  assColorToCss,
  assColorToHex,
  defaultStyleTemplate,
  formatAssColor,
  hexToAssColor,
  parseAssColor,
  validateStyle,
} from '../../src/utils/assColor';

describe('ASS 颜色转换', () => {
  it('解析 &HAABBGGRR（蓝绿红字节序）', () => {
    expect(parseAssColor('&H0011AAFF')).toEqual({
      alpha: 0x00,
      blue: 0x11,
      green: 0xaa,
      red: 0xff,
    });
  });

  it('容忍小写与缺省 alpha', () => {
    expect(parseAssColor('&hffffff')).toEqual({ alpha: 0, blue: 255, green: 255, red: 255 });
  });

  it('非法输入返回 null', () => {
    expect(parseAssColor('red')).toBeNull();
    expect(parseAssColor('&HGGGGGGGG')).toBeNull();
    expect(parseAssColor('#ffffff')).toBeNull();
  });

  it('格式化输出 8 位大写', () => {
    expect(formatAssColor({ alpha: 0x80, red: 1, green: 2, blue: 3 })).toBe('&H80030201');
  });

  it('CSS hex 与 ASS 互转往返一致', () => {
    const ass = hexToAssColor('#ff8800', 0x10);
    expect(ass).toBe('&H100088FF');
    expect(assColorToHex(ass)).toBe('#ff8800');
    expect(parseAssColor(ass)?.alpha).toBe(0x10);
  });

  it('转 CSS rgba 供预览色块', () => {
    expect(assColorToCss('&H00FF0000')).toBe('rgba(0,0,255,1.000)'); // 蓝
    expect(assColorToCss('&H80FFFFFF')).toContain('rgba(255,255,255,0.498)');
  });
});

describe('样式校验', () => {
  it('默认模板合法', () => {
    expect(validateStyle(defaultStyleTemplate('Default'), []).ok).toBe(true);
  });

  it('空名称/逗号名称/重名被拒绝', () => {
    const style = defaultStyleTemplate('');
    expect(validateStyle(style, []).ok).toBe(false);
    expect(validateStyle(defaultStyleTemplate('a,b'), []).ok).toBe(false);
    const dup = validateStyle(defaultStyleTemplate('Default'), ['Default']);
    expect(dup.ok).toBe(false);
    expect(dup.errors.join()).toContain('同名');
  });

  it('非法颜色/对齐/边距/编码被拒绝', () => {
    const style = {
      ...defaultStyleTemplate('X'),
      primaryColor: 'oops',
      alignment: 0,
      marginL: -1,
      encoding: 300,
    };
    const result = validateStyle(style, []);
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(4);
  });

  it('字号与缩放范围', () => {
    expect(validateStyle({ ...defaultStyleTemplate('X'), fontsize: 0 }, []).ok).toBe(false);
    expect(validateStyle({ ...defaultStyleTemplate('X'), scaleX: 1001 }, []).ok).toBe(false);
    expect(validateStyle({ ...defaultStyleTemplate('X'), borderStyle: 2 }, []).ok).toBe(false);
  });
});
