/** 固定 PlayRes=1920×1080 的 JASSUB 预览几何测试稿。 */
const STYLE_HEADER = `[Script Info]
ScriptType: v4.00+
WrapStyle: 2
ScaledBorderAndShadow: yes
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

export const JASSUB_GEOMETRY_ASS = `${STYLE_HEADER}Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\an7\\pos(0,0)\\p1\\bord0\\shad0\\c&H0000FF&}m 0 0 l 200 0 200 200 0 200
Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\an7\\pos(860,440)\\p1\\bord0\\shad0\\c&H00FF00&}m 0 0 l 200 0 200 200 0 200
Dialogue: 0,0:00:02.00,0:00:04.00,Default,,0,0,0,,{\\an7\\move(0,0,1720,880)\\p1\\bord0\\shad0\\c&HFF0000&}m 0 0 l 200 0 200 200 0 200
Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,{\\an7\\pos(0,700)\\p1\\bord0\\shad0\\clip(0,700,960,900)\\c&H00FFFF&}m 0 0 l 1920 0 1920 200 0 200
Dialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,{\\an7\\pos(860,440)\\p1\\bord0\\shad0\\org(960,540)\\frz45\\c&HFF00FF&}m 0 0 l 200 0 200 200 0 200
Dialogue: 0,0:00:06.00,0:00:07.00,Default,,0,0,0,,{\\an2}ALIGN
Comment: 0,0:00:00.00,0:00:07.00,Default,,0,0,0,,{\\an7\\pos(860,440)\\p1\\bord0\\shad0\\c&H0000FF&}m 0 0 l 200 0 200 200 0 200
`;

export const JASSUB_UPDATED_ASS = JASSUB_GEOMETRY_ASS.replace(
  '{\\an7\\pos(860,440)\\p1\\bord0\\shad0\\c&H00FF00&}',
  '{\\an7\\pos(0,0)\\p1\\bord0\\shad0\\c&H00FF00&}',
);

export const JASSUB_NO_PLAYRES_ASS = `[Script Info]
ScriptType: v4.00+
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\an7\\pos(0,0)\\p1\\bord0\\shad0\\c&H00FF00&}m 0 0 l 64 0 64 64 0 64
Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\an7\\pos(160,112)\\p1\\bord0\\shad0\\c&H00FFFF&}m 0 0 l 64 0 64 64 0 64
`;

export type JassubFixtureName = 'geometry' | 'updated' | 'no-playres';

export function fixtureAss(name: JassubFixtureName): string {
  switch (name) {
    case 'updated':
      return JASSUB_UPDATED_ASS;
    case 'no-playres':
      return JASSUB_NO_PLAYRES_ASS;
    default:
      return JASSUB_GEOMETRY_ASS;
  }
}
