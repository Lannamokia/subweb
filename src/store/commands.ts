/**
 * 命令注册表：菜单、工具栏、右键菜单、快捷键共用同一命令定义（规划 6 节）。
 * 每个命令声明生效的焦点上下文与键位；快捷键分发见 hotkeys.ts。
 */
import type { FocusContext } from '../types';
import { audioEngine } from '../media/audioEngine';
import { playback } from '../media/playback';
import { clickLineAndSeek } from '../media/lineNavigation';
import { isRemoteMode } from '../services/service';
import { getEditorService } from '../services/service';
import { findNearestKeyframe } from '../utils/keyframes';
import { useEditorStore } from './editorStore';
import { useSessionStore } from './sessionStore';
import { useThemeStore } from './themeStore';
import { useUiStore } from './uiStore';

export interface Command {
  id: string;
  label: string;
  contexts: FocusContext[];
  keys?: string[];
  menu?: string[];
  enabled?: () => boolean;
  run: () => void;
}

const S = () => useEditorStore.getState();

function activeLine() {
  const s = S();
  return s.lines.find((l) => l.id === s.selection.activeId) ?? null;
}

function hasSelection(): boolean {
  return S().selection.ids.length > 0;
}

function singleSelection(): boolean {
  return S().selection.ids.length === 1;
}

/** 相邻行导航 */
function gotoLine(direction: -1 | 1): void {
  const s = S();
  const idx = s.lines.findIndex((l) => l.id === s.selection.activeId);
  const next = s.lines[idx + direction];
  if (next) clickLineAndSeek(next.id, { ctrl: false, shift: false, alt: false });
}

export async function loadKeyframes(): Promise<void> {
  const keyframes = await getEditorService().getKeyframes();
  useEditorStore.setState({ keyframes });
}
export function getKeyframesSync(): number[] {
  return useEditorStore.getState().keyframes;
}
/** 切换项目/退出登录时清空关键帧缓存，避免串项目 */
export function clearKeyframes(): void {
  useEditorStore.setState({ keyframes: [] });
}

function seekBoundary(direction: -1 | 1): void {
  const s = S();
  const t = s.videoTimeMs;
  const bounds = s.lines.flatMap((l) => [l.startMs, l.endMs]).sort((a, b) => a - b);
  const target =
    direction === 1 ? bounds.find((b) => b > t + 1) : [...bounds].reverse().find((b) => b < t - 1);
  if (target !== undefined) playback.seek(target);
}

function commitAndAdvance(): void {
  const s = S();
  s.flushPendingEdit();
  if (s.prefs.commitNextLine) gotoLine(1);
  s.toast('success', '已提交');
}

export const commands: Command[] = [
  // —— 文件 ——
  {
    id: 'project.new',
    label: '新建项目（导入 ASS）…',
    contexts: [],
    menu: ['文件'],
    run: () => useUiStore.getState().openDialog('wizard'),
  },
  {
    id: 'project.save',
    label: '保存',
    contexts: ['global'],
    keys: ['Ctrl+S', 'F2'],
    menu: ['文件'],
    run: () => void S().flushSave(),
  },
  {
    id: 'project.export',
    label: '导出 ASS…',
    contexts: ['global'],
    keys: ['Ctrl+Shift+S'],
    menu: ['文件'],
    run: () => useUiStore.getState().openDialog('export'),
  },
  {
    id: 'project.addMedia',
    label: '媒体与转码档位…',
    contexts: [],
    menu: ['文件'],
    // mock 也可打开：对象存储直传提供状态机演示
    run: () => useUiStore.getState().openDialog('media'),
  },
  {
    id: 'project.fonts',
    label: '项目字体…',
    contexts: [],
    menu: ['文件'],
    // mock 模式也可打开：提供 ZIP 递归导入的目录解析演示
    run: () => useUiStore.getState().openDialog('fonts'),
  },
  {
    id: 'project.security',
    label: '项目安全与审计…',
    contexts: [],
    menu: ['文件'],
    enabled: () => isRemoteMode(),
    run: () => useUiStore.getState().openDialog('security'),
  },
  {
    id: 'project.transcodeProfiles',
    label: '转码档位设置…',
    contexts: [],
    menu: ['文件'],
    enabled: () => isRemoteMode(),
    run: () => useUiStore.getState().openDialog('profiles'),
  },
  {
    id: 'project.hardware',
    label: '转码硬件后端…',
    contexts: [],
    menu: ['文件'],
    run: () => useUiStore.getState().openDialog('hardware'),
  },
  {
    id: 'session.gallery',
    label: '退出到项目画廊',
    contexts: [],
    menu: ['文件'],
    enabled: () => isRemoteMode(),
    run: () => void useSessionStore.getState().returnToGallery(),
  },
  {
    id: 'session.logout',
    label: '退出登录',
    contexts: [],
    run: () => void useSessionStore.getState().logout(),
  },
  {
    id: 'project.resetDemo',
    label: '重置演示数据',
    contexts: [],
    menu: ['文件'],
    run: () => void S().resetDemo(),
  },
  // —— 编辑 ——
  {
    id: 'edit.undo',
    label: '撤销',
    contexts: ['grid', 'audio', 'video', 'global'],
    keys: ['Ctrl+Z'],
    menu: ['编辑'],
    enabled: () => S().undoStack.length > 0 || S().hasPendingEdit(),
    run: () => S().undo(),
  },
  {
    id: 'edit.redo',
    label: '重做',
    contexts: ['grid', 'audio', 'video', 'global'],
    keys: ['Ctrl+Y', 'Ctrl+Shift+Z'],
    menu: ['编辑'],
    enabled: () => S().redoStack.length > 0,
    run: () => S().redo(),
  },
  {
    id: 'edit.find',
    label: '查找…',
    contexts: ['global'],
    keys: ['Ctrl+F'],
    menu: ['编辑'],
    run: () => useUiStore.getState().openDialog('find'),
  },
  {
    id: 'edit.replace',
    label: '查找替换…',
    contexts: ['global'],
    keys: ['Ctrl+H'],
    menu: ['编辑'],
    run: () => useUiStore.getState().openDialog('find'),
  },
  // —— 行剪贴板（原版 Default：表格/音频/视频/普通控件；文本输入委托原生） ——
  {
    id: 'grid.copy',
    label: '复制行',
    contexts: ['global'],
    keys: ['Ctrl+C'],
    menu: ['编辑'],
    enabled: hasSelection,
    run: () => S().copyLines(S().selection.ids),
  },
  {
    id: 'grid.cut',
    label: '剪切行',
    contexts: ['global'],
    keys: ['Ctrl+X'],
    menu: ['编辑'],
    enabled: hasSelection,
    run: () => S().cutLines(S().selection.ids),
  },
  {
    id: 'grid.paste',
    label: '粘贴行',
    contexts: ['global'],
    keys: ['Ctrl+V'],
    menu: ['编辑'],
    enabled: () => !!S().clipboard?.lines.length,
    run: () => S().pasteLines(),
  },
  {
    id: 'sub.selectAll',
    label: '全选行',
    contexts: ['grid'],
    keys: ['Ctrl+A'],
    menu: ['编辑'],
    enabled: () => S().lines.length > 0,
    run: () => S().selectAll(),
  },
  // —— 字幕行操作 ——
  {
    id: 'sub.insertAfter',
    label: '在后面插入行',
    contexts: ['grid'],
    keys: ['Ctrl+Enter'],
    menu: ['字幕'],
    run: () => S().insertLine(S().selection.activeId),
  },
  {
    id: 'sub.insertBefore',
    label: '在前面插入行',
    contexts: ['grid'],
    menu: ['字幕'],
    run: () => S().insertLine(S().selection.activeId, true),
  },
  {
    id: 'sub.duplicate',
    label: '复制行（完整）',
    contexts: ['global'],
    keys: ['Ctrl+D'],
    menu: ['字幕'],
    enabled: hasSelection,
    run: () => S().duplicateLines(S().selection.ids),
  },
  {
    id: 'sub.duplicateEmptyCN',
    label: '复制为中文样式空轴',
    contexts: ['grid', 'audio', 'video', 'editbox', 'global'],
    keys: ['Ctrl+Alt+C'],
    menu: ['字幕'],
    enabled: singleSelection,
    run: () => S().duplicateEmptyAxis('chinese'),
  },
  {
    id: 'sub.duplicateEmptyForeign',
    label: '复制为外文样式空轴',
    contexts: ['grid', 'audio', 'video', 'editbox', 'global'],
    keys: ['Ctrl+Alt+F'],
    menu: ['字幕'],
    enabled: singleSelection,
    run: () => S().duplicateEmptyAxis('foreign'),
  },
  {
    id: 'sub.completePairsSelection',
    label: '补全选中行的配对空轴（自动中/外）',
    contexts: [],
    menu: ['字幕'],
    enabled: hasSelection,
    run: () => S().completePairs('selection'),
  },
  {
    id: 'sub.completePairsProject',
    label: '补全整个项目的配对空轴（自动中/外）',
    contexts: [],
    menu: ['字幕'],
    enabled: () => S().lines.length > 0,
    run: () => S().completePairs('project'),
  },
  {
    id: 'sub.split',
    label: '分割行',
    contexts: ['global'],
    keys: ['Ctrl+Shift+D'],
    menu: ['字幕'],
    enabled: singleSelection,
    run: () => {
      const id = S().selection.activeId;
      if (id) S().splitLine(id);
    },
  },
  {
    id: 'sub.join',
    label: '连接行',
    contexts: ['grid'],
    keys: ['Ctrl+J'],
    menu: ['字幕'],
    enabled: () => S().selection.ids.length >= 2,
    run: () => S().joinLines(S().selection.ids),
  },
  {
    id: 'sub.delete',
    label: '删除行',
    contexts: ['grid'],
    keys: ['Delete', 'Ctrl+R'],
    menu: ['字幕'],
    enabled: hasSelection,
    run: () => S().deleteLines(S().selection.ids),
  },
  {
    id: 'sub.clearText',
    label: '清空文本',
    contexts: ['grid'],
    menu: ['字幕'],
    enabled: hasSelection,
    run: () => S().clearText(S().selection.ids),
  },
  {
    id: 'sub.restoreOriginal',
    label: '还原原文',
    contexts: ['grid', 'editbox'],
    menu: ['字幕'],
    enabled: hasSelection,
    run: () => S().restoreOriginal(S().selection.ids),
  },
  {
    id: 'sub.showOriginal',
    label: '显示原文',
    contexts: ['grid', 'editbox'],
    menu: ['字幕'],
    enabled: hasSelection,
    run: () => S().showOriginalFor(S().selection.ids),
  },
  // —— 时间轴 ——
  // Enter 不再绑定到 audio commit：主界面统一走 editbox.nextLine 的 next/create。
  {
    id: 'timing.commit',
    label: '提交并前进',
    contexts: ['audio'],
    keys: ['G'],
    menu: ['时间轴'],
    run: commitAndAdvance,
  },
  {
    id: 'timing.commitReset',
    label: '提交并重置下一行时长',
    contexts: ['audio'],
    keys: ['Shift+G'],
    menu: ['时间轴'],
    run: () => {
      commitAndAdvance();
    },
  },
  {
    id: 'timing.snapStart',
    label: '起点吸附到当前帧',
    contexts: ['global'],
    keys: ['Ctrl+3'],
    menu: ['时间轴'],
    enabled: singleSelection,
    run: () => {
      const line = activeLine();
      if (line) S().updateLines([line.id], { startMs: Math.round(S().videoTimeMs) }, '起点吸附当前帧');
    },
  },
  {
    id: 'timing.snapEnd',
    label: '终点吸附到当前帧',
    contexts: ['global'],
    keys: ['Ctrl+4'],
    menu: ['时间轴'],
    enabled: singleSelection,
    run: () => {
      const line = activeLine();
      if (line) S().updateLines([line.id], { endMs: Math.round(S().videoTimeMs) }, '终点吸附当前帧');
    },
  },
  {
    id: 'grid.moveUp',
    label: '上移选中行',
    contexts: ['global'],
    keys: ['Alt+ArrowUp'],
    menu: ['时间轴'],
    enabled: hasSelection,
    run: () => S().moveLines(S().selection.ids, -1),
  },
  {
    id: 'grid.moveDown',
    label: '下移选中行',
    contexts: ['global'],
    keys: ['Alt+ArrowDown'],
    menu: ['时间轴'],
    enabled: hasSelection,
    run: () => S().moveLines(S().selection.ids, 1),
  },
  // —— 视频 ——
  {
    id: 'video.togglePlay',
    label: '全局播放/暂停视频',
    contexts: ['global'],
    keys: ['Ctrl+P'],
    menu: ['视频'],
    run: () => {
      audioEngine.stop();
      playback.toggle();
    },
  },
  {
    id: 'video.prevFrame',
    label: '前一帧',
    contexts: ['grid', 'video'],
    keys: ['ArrowLeft'],
    menu: ['视频'],
    run: () => playback.stepFrame(-1),
  },
  {
    id: 'video.nextFrame',
    label: '后一帧',
    contexts: ['grid', 'video'],
    keys: ['ArrowRight'],
    menu: ['视频'],
    run: () => playback.stepFrame(1),
  },
  {
    id: 'video.prevBoundary',
    label: '前一个字幕边界',
    contexts: ['grid', 'video'],
    keys: ['Ctrl+ArrowLeft'],
    menu: ['视频'],
    run: () => seekBoundary(-1),
  },
  {
    id: 'video.nextBoundary',
    label: '后一个字幕边界',
    contexts: ['grid', 'video'],
    keys: ['Ctrl+ArrowRight'],
    menu: ['视频'],
    run: () => seekBoundary(1),
  },
  {
    id: 'video.prevKeyframe',
    label: '前一个关键帧',
    contexts: ['grid', 'video'],
    keys: ['Shift+ArrowLeft'],
    menu: ['视频'],
    run: () => {
      const k = findNearestKeyframe(getKeyframesSync(), S().videoTimeMs, -1);
      if (k !== null) playback.seek(k);
    },
  },
  {
    id: 'video.nextKeyframe',
    label: '后一个关键帧',
    contexts: ['grid', 'video'],
    keys: ['Shift+ArrowRight'],
    menu: ['视频'],
    run: () => {
      const k = findNearestKeyframe(getKeyframesSync(), S().videoTimeMs, 1);
      if (k !== null) playback.seek(k);
    },
  },
  {
    id: 'video.bigBack',
    label: '大步后退',
    contexts: ['grid', 'video'],
    keys: ['Alt+ArrowLeft'],
    menu: ['视频'],
    run: () => playback.seek(S().videoTimeMs - 5000),
  },
  {
    id: 'video.bigForward',
    label: '大步前进',
    contexts: ['grid', 'video'],
    keys: ['Alt+ArrowRight'],
    menu: ['视频'],
    run: () => playback.seek(S().videoTimeMs + 5000),
  },
  {
    id: 'video.seekLineStart',
    label: '视频跳到当前行起点',
    contexts: ['global'],
    keys: ['Ctrl+1'],
    menu: ['视频'],
    enabled: () => !!activeLine(),
    run: () => {
      const line = activeLine();
      if (line) playback.seek(line.startMs);
    },
  },
  {
    id: 'video.seekLineEnd',
    label: '视频跳到当前行终点',
    contexts: ['global'],
    keys: ['Ctrl+2'],
    menu: ['视频'],
    enabled: () => !!activeLine(),
    run: () => {
      const line = activeLine();
      if (line) playback.seek(line.endMs);
    },
  },
  // —— 音频（频谱上下文单键） ——
  {
    id: 'audio.playSelection',
    label: '播放选区',
    contexts: ['audio'],
    keys: ['S'],
    menu: ['音频'],
    enabled: () => !!activeLine(),
    run: () => audioEngine.playSelection(),
  },
  {
    id: 'audio.playLine',
    label: '播放当前选中行',
    // 原版 Audio 上下文；表格通过 BaseGrid 的 Audio 回落获得同一单键。
    contexts: ['audio'],
    keys: ['Space', 'R'],
    menu: ['音频'],
    enabled: () => !!activeLine(),
    run: () => audioEngine.playCurrentLine(),
  },
  // Q/W/E/D：原版为 Audio 本地；按用户明确要求提升为主界面 Default。
  // 分发器对文本控件保留原生输入，因此 INPUT/TEXTAREA/SELECT/contenteditable 不受影响。
  {
    id: 'audio.before500',
    label: '播放选区前 500ms',
    contexts: ['global'],
    keys: ['Q'],
    menu: ['音频'],
    enabled: () => !!activeLine(),
    run: () => audioEngine.playBefore500(),
  },
  {
    id: 'audio.after500',
    label: '播放选区后 500ms',
    contexts: ['global'],
    keys: ['W'],
    menu: ['音频'],
    enabled: () => !!activeLine(),
    run: () => audioEngine.playAfter500(),
  },
  {
    id: 'audio.first500',
    label: '播放选区首 500ms',
    contexts: ['global'],
    keys: ['E'],
    menu: ['音频'],
    enabled: () => !!activeLine(),
    run: () => audioEngine.playFirst500(),
  },
  {
    id: 'audio.last500',
    label: '播放选区尾 500ms',
    contexts: ['global'],
    keys: ['D'],
    menu: ['音频'],
    enabled: () => !!activeLine(),
    run: () => audioEngine.playLast500(),
  },
  {
    id: 'audio.playToEnd',
    label: '播放到结尾',
    contexts: ['audio'],
    keys: ['T'],
    menu: ['音频'],
    enabled: () => !!activeLine(),
    run: () => audioEngine.playToEnd(),
  },
  {
    id: 'audio.stop',
    label: '停止',
    contexts: ['audio'],
    keys: ['H'],
    menu: ['音频'],
    run: () => audioEngine.stop(),
  },
  {
    id: 'audio.scrollLeft',
    label: '向左滚动',
    contexts: ['audio'],
    keys: ['A'],
    menu: ['音频'],
    run: () => {
      const p = S().prefs;
      S().setPrefs({ offsetMs: Math.max(0, p.offsetMs - 2000 / (p.pxPerSec / 60)), autoScroll: false });
    },
  },
  {
    id: 'audio.scrollRight',
    label: '向右滚动',
    contexts: ['audio'],
    keys: ['F'],
    menu: ['音频'],
    run: () => {
      const p = S().prefs;
      S().setPrefs({ offsetMs: p.offsetMs + 2000 / (p.pxPerSec / 60), autoScroll: false });
    },
  },
  {
    id: 'audio.prevLine',
    label: '上一行',
    contexts: ['audio'],
    keys: ['Z', 'ArrowLeft'],
    menu: ['音频'],
    run: () => gotoLine(-1),
  },
  {
    id: 'audio.nextLine',
    label: '下一行',
    contexts: ['audio'],
    keys: ['X', 'ArrowRight'],
    menu: ['音频'],
    run: () => gotoLine(1),
  },
  {
    id: 'audio.leadIn',
    label: '添加 Lead-in（起点提前 500ms）',
    contexts: ['audio'],
    keys: ['C'],
    menu: ['音频'],
    enabled: () => !!activeLine(),
    run: () => {
      const line = activeLine();
      if (line) {
        S().updateLines([line.id], { startMs: Math.max(0, line.startMs - 500) }, '添加 Lead-in');
      }
    },
  },
  {
    id: 'audio.leadOut',
    label: '添加 Lead-out（终点延后 500ms）',
    contexts: ['audio'],
    keys: ['V'],
    menu: ['音频'],
    enabled: () => !!activeLine(),
    run: () => {
      const line = activeLine();
      if (line) S().updateLines([line.id], { endMs: line.endMs + 500 }, '添加 Lead-out');
    },
  },
  // —— 视图 ——
  {
    id: 'view.full',
    label: '完整视图',
    contexts: [],
    menu: ['查看'],
    run: () => S().setPrefs({ viewMode: 'full' }),
  },
  {
    id: 'view.subtitlesOnly',
    label: '仅字幕',
    contexts: [],
    menu: ['查看'],
    run: () => S().setPrefs({ viewMode: 'subtitles-only' }),
  },
  {
    id: 'view.videoSubtitles',
    label: '视频 + 字幕',
    contexts: [],
    menu: ['查看'],
    run: () => S().setPrefs({ viewMode: 'video-subtitles' }),
  },
  {
    id: 'view.audioSubtitles',
    label: '音频 + 字幕',
    contexts: [],
    menu: ['查看'],
    run: () => S().setPrefs({ viewMode: 'audio-subtitles' }),
  },
  {
    id: 'view.theme',
    label: '切换浅色/深色主题',
    contexts: [],
    menu: ['查看'],
    run: () => useThemeStore.getState().toggleTheme(),
  },
  {
    id: 'view.shortcuts',
    label: '快捷键设置…',
    contexts: [],
    menu: ['查看'],
    run: () => useUiStore.getState().openDialog('shortcuts'),
  },
  {
    id: 'view.history',
    label: '编辑历史（单步回溯）…',
    contexts: [],
    menu: ['查看'],
    run: () => useUiStore.getState().openDialog('history'),
  },
  {
    id: 'sub.styles',
    label: '样式管理…',
    contexts: [],
    menu: ['字幕'],
    run: () => useUiStore.getState().openDialog('styles'),
  },
  {
    id: 'project.members',
    label: '成员与在线状态…',
    contexts: [],
    menu: ['文件'],
    run: () => useUiStore.getState().openDialog('members'),
  },
  // —— 编辑框 ——
  {
    id: 'editbox.nextLine',
    label: '下一行（必要时创建）',
    // 编辑框本地绑定；同时作为主界面 Default，供表格/频谱/视频/普通非文本控件使用。
    contexts: ['editbox', 'global'],
    keys: ['Enter'],
    run: () => {
      const s = S();
      s.flushPendingEdit();
      const idx = s.lines.findIndex((l) => l.id === s.selection.activeId);
      if (idx >= 0 && idx === s.lines.length - 1) {
        s.insertLine(s.selection.activeId);
      } else {
        gotoLine(1);
      }
    },
  },
  // —— 帮助 ——
  // —— 自动化 ——
  {
    id: 'tools.verticalText',
    label: '竖排文字…',
    contexts: [],
    menu: ['自动化'],
    enabled: hasSelection,
    run: () => {
      void (async () => {
        const editor = S();
        try {
          // Preview reads the server snapshot; persist pending text first and
          // never open the dialog on a failed/timeout/still-dirty save.
          await editor.flushAndSettle();
          const after = S();
          if (after.saveState !== 'saved' || after.conflicts.length > 0) {
            after.toast('error', '文本尚未保存，已取消打开竖排预览');
            return;
          }
          useUiStore.getState().openDialog('verticalText');
        } catch (error) {
          S().toast(
            'error',
            error instanceof Error ? error.message : '保存文本失败，已取消打开竖排预览',
          );
        }
      })();
    },
  },
  {
    id: 'help.about',
    label: '关于',
    contexts: [],
    menu: ['帮助'],
    run: () => useUiStore.getState().openDialog('about'),
  },
];

export function allCommands(): Command[] {
  return commands;
}

export function commandById(id: string): Command | undefined {
  return commands.find((c) => c.id === id);
}

export function runCommand(id: string): void {
  const cmd = commandById(id);
  if (cmd && (!cmd.enabled || cmd.enabled())) cmd.run();
}
