/**
 * 编辑器核心 store（Zustand）。
 *
 * 写路径：组件 → action → 本地立即应用（乐观）→ EditOp 入撤销栈 → 发送到
 * EditorService（mock 持久化 + 广播）。撤销发送逆向 Mutation 列表（规划 10 节）。
 * 文本编辑走 500ms 防抖的 pendingEdit，切换行/提交/页面隐藏时 flush。
 */
import { create } from 'zustand';
import type {
  AssStyle,
  MediaStatus,
  OperationEntry,
  PresenceUser,
  ProjectMeta,
  SaveState,
  Speaker,
  SubtitleLine,
  ViewMode,
} from '../types';
import {
  SELF_USER,
  type ApplyConflict,
  type EditOp,
  type EditorService,
  type LinePatch,
  type Mutation,
  type RealtimeHandle,
  type VerticalTextMode,
  type VerticalTextResult,
} from '../services/api';
import { getEditorService, getRemoteBackend } from '../services/service';
import { applyMutation, type MutableState } from '../services/mutations';
import { HistoryRevertUnsupportedError, planRevert } from '../services/history';
import { isMediaProcessing } from '../utils/media';
import {
  planPairCompletion,
  resolvePairStyles,
  type PairRole,
} from '../utils/pairCompletion';
import { uuid, validateLineTimes } from '../utils/time';

export interface Selection {
  ids: string[];
  activeId: string | null;
  anchorId: string | null;
}

export interface ConflictInfo {
  lineId: string;
  serverLine: SubtitleLine;
  localPatch: LinePatch;
  localText?: string;
}

export interface Prefs {
  viewMode: ViewMode;
  leftWidthPct: number;
  gridHeightPx: number;
  speakerStripVisible: boolean;
  autoCommit: boolean;
  commitNextLine: boolean;
  autoScroll: boolean;
  intensity: number;
  volume: number;
  showOriginal: boolean;
  timeMode: 'time' | 'frame';
  /** 音频区显示：频谱或波形（共享缩放/滚动/播放状态） */
  audioView: 'spectrum' | 'waveform';
  pxPerSec: number;
  offsetMs: number;
  spectrumLevel: number;
}

export interface Toast {
  id: string;
  kind: 'info' | 'error' | 'success';
  message: string;
}

interface PendingEdit {
  ids: string[];
  before: Map<string, string>;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface EditorStore {
  ready: boolean;
  meta: ProjectMeta | null;
  styles: AssStyle[];
  speakers: Speaker[];
  lines: SubtitleLine[];
  revision: number;
  fontRevision: number;
  media: MediaStatus | null;
  selection: Selection;
  clipboard: { lines: SubtitleLine[] } | null;
  undoStack: EditOp[];
  redoStack: EditOp[];
  saveState: SaveState;
  conflicts: ConflictInfo[];
  presence: PresenceUser[];
  operations: OperationEntry[];
  toasts: Toast[];
  prefs: Prefs;
  videoTimeMs: number;
  playing: boolean;
  editingLineId: string | null;
  originalCache: Map<string, string>;
  /** Keyframe timestamps for the current media version. */
  keyframes: number[];

  init(): Promise<void>;
  /** 关闭实时通道并清空全部项目状态（退出登录/切换项目前调用） */
  teardown(): void;
  /** flush 待保存草稿并等待在途保存落定（切换项目/退出登录前的保护） */
  flushAndSettle(timeoutMs?: number): Promise<void>;
  toast(kind: Toast['kind'], message: string): void;
  dismissToast(id: string): void;

  clickLine(id: string, mods: { ctrl: boolean; shift: boolean; alt: boolean }): void;
  setActive(id: string | null): void;
  navigateGrid(
    direction: -1 | 1,
    step: number,
    mods: { ctrl: boolean; shift: boolean; alt: boolean },
  ): void;
  selectAll(): void;
  clearSelection(): void;

  updateLines(ids: string[], patch: LinePatch, summary?: string): void;
  setLineTimes(id: string, startMs: number, endMs: number): boolean;
  setDraftText(ids: string[], text: string): void;
  /** 是否存在尚未 flush 的防抖文本草稿（撤销命令据此判断可执行性） */
  hasPendingEdit(): boolean;
  flushPendingEdit(): void;
  showOriginalFor(ids: string[]): void;
  restoreOriginal(ids: string[]): void;
  clearText(ids: string[]): void;

  insertLine(afterId: string | null, before?: boolean): void;
  deleteLines(ids: string[]): void;
  duplicateLines(ids: string[]): void;
  duplicateEmptyAxis(role: PairRole): void;
  /**
   * 自动补全配对空轴。
   * @param scope 'selection' 只处理当前选择集；'project' 处理整个项目。
   */
  completePairs(scope: 'selection' | 'project'): void;
  moveLines(ids: string[], direction: -1 | 1): void;
  splitLine(id: string): void;
  joinLines(ids: string[]): void;
  copyLines(ids: string[]): void;
  pasteLines(): void;
  cutLines(ids: string[]): void;

  applySpeaker(name: string, ids?: string[]): void;
  /** 整体替换样式表（样式编辑器保存；含删除/重命名/新增） */
  replaceStyles(styles: AssStyle[], summary?: string): void;
  /** 配置项目默认中文/外文样式 */
  setDefaultStyles(patch: { chinese?: string; foreign?: string }): void;
  addSpeaker(name: string, color: string): Speaker | null;
  renameSpeaker(id: string, name: string): void;
  setSpeakerColor(id: string, color: string): void;
  mergeSpeakers(fromIds: string[], intoId: string): void;
  deleteSpeaker(id: string, mode: 'clear'): void;

  resolveConflict(lineId: string, choice: 'retry' | 'discard'): void;
  simulatePeerEditActiveLine(): void;
  /** 单步回溯一个历史操作（生成新记录，不删除历史；冲突时拒绝） */
  revertStep(operationId: string): Promise<void>;

  undo(): void;
  redo(): void;

  verticalText(options: {
    spacingRatio: number;
    mode: VerticalTextMode;
    allowMissingGlyphs: boolean;
    alignment?: number;
    centerX?: number;
    centerY?: number;
  }): Promise<VerticalTextResult>;
  /** Read-only preview: never mutates lines, revision, history or save state. */
  verticalTextPreview(options: {
    spacingRatio: number;
    mode: VerticalTextMode;
    allowMissingGlyphs: boolean;
    alignment?: number;
    centerX?: number;
    centerY?: number;
  }): Promise<VerticalTextResult>;
  flushSave(): Promise<void>;
  exportAss(): Promise<string>;
  attachMedia(
    file: File,
    profileId?: string,
    onUploadProgress?: (progress: { loaded: number; total: number; fraction: number }) => void,
  ): Promise<void>;
  cancelMedia(): Promise<void>;
  retranscodeMedia(profileId: string): Promise<void>;
  activateMediaVersion(assetId: string): Promise<MediaStatus>;
  resetDemo(): Promise<void>;

  setVideoTime(ms: number): void;
  setPlaying(playing: boolean): void;
  setMetaFlags(patch: Pick<ProjectMeta, 'watermarkEnabled' | 'auditEnabled'>): void;
  setPrefs(patch: Partial<Prefs>): void;
  refreshOperations(): Promise<void>;
  bumpFontRevision(): void;
  styleNames(): string[];
}

const PREFS_KEY = 'subweb-prefs-v1';

function loadPrefs(): Prefs {
  const defaults: Prefs = {
    viewMode: 'full',
    leftWidthPct: 52,
    gridHeightPx: 220,
    speakerStripVisible: true,
    autoCommit: true,
    commitNextLine: true,
    autoScroll: true,
    intensity: 1,
    volume: 0.8,
    showOriginal: false,
    timeMode: 'time',
    audioView: 'spectrum',
    pxPerSec: 60,
    offsetMs: 0,
    spectrumLevel: 1,
  };
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) return { ...defaults, ...(JSON.parse(raw) as Partial<Prefs>) };
  } catch {
    /* ignore */
  }
  return defaults;
}

function makeEmptyAxisLine(src: SubtitleLine, styleName: string): SubtitleLine {
  return {
    id: uuid(),
    comment: src.comment,
    layer: src.layer,
    startMs: src.startMs,
    endMs: src.endMs,
    style: styleName,
    actor: src.actor,
    marginL: src.marginL,
    marginR: src.marginR,
    marginV: src.marginV,
    effect: src.effect,
    text: '',
    version: 1,
    updatedBy: SELF_USER.name,
    updatedAt: Date.now(),
  };
}

let service: EditorService | null = null;
let realtime: RealtimeHandle | null = null;
let pending: PendingEdit | null = null;
const ownOpIds = new Set<string>();
/**
 * 会话代际：teardown（退出登录/切换项目）时递增。
 * 所有跨 await 的异步写回都必须校验代际，防止旧项目的响应
 * 在清理之后重新写入 store。
 */
let storeEpoch = 0;
let globalListenersInstalled = false;
let mediaPollTimer: ReturnType<typeof setTimeout> | null = null;
let mediaPollGeneration = 0;

export const useEditorStore = create<EditorStore>((set, get) => {
  function applyLocal(mutations: Mutation[]): void {
    const s = get();
    const draft: MutableState = {
      meta: { ...(s.meta as ProjectMeta) },
      styles: s.styles.map((x) => ({ ...x })),
      speakers: s.speakers.map((x) => ({ ...x })),
      lines: s.lines.map((x) => ({ ...x })),
    };
    for (const m of mutations) {
      applyMutation(draft, m, { checkVersions: false, userName: SELF_USER.name });
    }
    set({ meta: draft.meta, styles: draft.styles, speakers: draft.speakers, lines: draft.lines });
  }

  /**
   * 撤销/重做可能删除当前活动行（例如撤销一次“补全配对空轴”）。
   * 保留仍存在的选择；全部失效时按原索引回退到最近的有效行。
   */
  function repairSelection(previous: Selection, oldLines: SubtitleLine[]): void {
    const s = get();
    const existing = new Set(s.lines.map((line) => line.id));
    const liveIds = previous.ids.filter((id) => existing.has(id));
    let selection: Selection;
    if (liveIds.length) {
      const activeId =
        previous.activeId && existing.has(previous.activeId) ? previous.activeId : liveIds[0];
      const anchorId =
        previous.anchorId && existing.has(previous.anchorId) ? previous.anchorId : liveIds[0];
      selection = { ids: liveIds, activeId, anchorId };
    } else {
      const oldIndex = oldLines.findIndex((line) => line.id === previous.activeId);
      const fallback =
        s.lines.length > 0
          ? s.lines[Math.max(0, Math.min(oldIndex >= 0 ? oldIndex : 0, s.lines.length - 1))]
          : null;
      selection = fallback
        ? { ids: [fallback.id], activeId: fallback.id, anchorId: fallback.id }
        : { ids: [], activeId: null, anchorId: null };
    }
    set({ selection, editingLineId: selection.activeId });
    realtime?.setEditingLine(selection.activeId);
  }

  function stopMediaPolling(): void {
    mediaPollGeneration += 1;
    if (mediaPollTimer) clearTimeout(mediaPollTimer);
    mediaPollTimer = null;
  }

  /**
   * Poll the backend media pipeline while it is processing. WebSocket messages
   * only carry operations/presence, so progress is fetched at ~750ms. The
   * generation and store epoch guards stop the loop on project switch/logout.
   */
  function startMediaPolling(): void {
    if (!service || service.mode !== 'remote') return;
    const activeService = service;
    stopMediaPolling();
    const generation = mediaPollGeneration;
    const epoch = storeEpoch;
    let inFlight = false;

    function schedule(delayMs = 750): void {
      if (generation !== mediaPollGeneration || epoch !== storeEpoch) return;
      if (mediaPollTimer) clearTimeout(mediaPollTimer);
      mediaPollTimer = setTimeout(() => {
        mediaPollTimer = null;
        void tick();
      }, delayMs);
    }

    async function tick(): Promise<void> {
      if (generation !== mediaPollGeneration || epoch !== storeEpoch) return;
      if (inFlight) {
        schedule();
        return;
      }
      inFlight = true;
      try {
        const status = await getRemoteBackend().refreshMediaStatus();
        if (generation !== mediaPollGeneration || epoch !== storeEpoch) return;
        set({ media: status });
        if (status.state === 'ready') {
          try {
            const fresh = await activeService.loadSnapshot();
            if (generation !== mediaPollGeneration || epoch !== storeEpoch) return;
            set({ media: fresh.media, revision: fresh.revision });
          } catch {
            /* media is ready even if the snapshot refresh races a project switch */
          }
          get().toast('success', `媒体就绪（${status.backend}）`);
          return;
        }
        if (status.state === 'failed' || status.state === 'cancelled') {
          get().toast('error', `媒体处理失败：${status.error ?? status.state}`);
          return;
        }
        if (!isMediaProcessing(status.state)) return;
        schedule();
      } catch {
        // Keep polling through transient network errors; generation guards
        // still stop immediately on teardown/project switch.
        schedule();
      } finally {
        inFlight = false;
      }
    }

    void tick();
  }

  async function sendToBackend(mutations: Mutation[], op: EditOp): Promise<void> {
    if (!service) return;
    const epoch = storeEpoch;
    ownOpIds.add(op.id);
    set({ saveState: 'saving' });
    const result = await service.apply(mutations, {
      userId: SELF_USER.id,
      userName: SELF_USER.name,
      isUndo: op.summary.startsWith('撤销'),
      operationId: op.id,
      summary: op.summary,
      // 编辑历史单步回溯所需的逆操作：发送的 mutations 是正向则用 op.inverse，反之亦然
      inverseMutations: mutations === op.forward ? op.inverse : op.forward,
    });
    if (epoch !== storeEpoch) return; // 已退出/切换项目，丢弃旧响应
    if (result.ok) {
      set({ revision: result.revision, saveState: pending ? 'dirty' : 'saved' });
    } else if (result.reason === 'conflict') {
      const conflicts: ConflictInfo[] = result.conflicts.map((c: ApplyConflict) => ({
        lineId: c.lineId,
        serverLine: c.serverLine,
        localPatch: c.attemptedPatch,
        localText: c.attemptedPatch.text,
      }));
      set({ conflicts, saveState: 'error' });
    } else {
      set({ saveState: 'error' });
      get().toast('error', `保存失败：${result.message}`);
    }
  }

  /** 生成 EditOp：本地应用 + 入撤销栈 + 发送 */
  function dispatch(summary: string, forward: Mutation[], inverse: Mutation[]): void {
    const op: EditOp = { id: uuid(), summary, forward, inverse };
    applyLocal(forward);
    set((s) => ({ undoStack: [...s.undoStack, op], redoStack: [] }));
    void sendToBackend(forward, op);
  }

  function selectedIds(): string[] {
    return get().selection.ids;
  }

  function linesByIds(ids: string[]): SubtitleLine[] {
    const setIds = new Set(ids);
    return get().lines.filter((l) => setIds.has(l.id));
  }

  function captureOriginals(ids: string[]): void {
    const cache = new Map(get().originalCache);
    for (const l of linesByIds(ids)) {
      if (!cache.has(l.id)) cache.set(l.id, l.text);
    }
    set({ originalCache: cache });
  }

  return {
    ready: false,
    meta: null,
    styles: [],
    speakers: [],
    lines: [],
    revision: 0,
    fontRevision: 0,
    media: null,
    selection: { ids: [], activeId: null, anchorId: null },
    clipboard: null,
    undoStack: [],
    redoStack: [],
    saveState: 'saved',
    conflicts: [],
    presence: [],
    operations: [],
    toasts: [],
    prefs: loadPrefs(),
    videoTimeMs: 0,
    playing: false,
    editingLineId: null,
    originalCache: new Map(),
    keyframes: [],

    async init() {
      service = getEditorService();
      stopMediaPolling();
      const epoch = storeEpoch;
      let snap;
      try {
        snap = await service.loadSnapshot();
      } catch (err) {
        if (epoch !== storeEpoch) return;
        set({ ready: true });
        get().toast(
          'error',
          err instanceof Error ? `加载项目失败：${err.message}` : '加载项目失败',
        );
        return;
      }
      if (epoch !== storeEpoch) return; // 加载期间已切换/退出
      set({
        meta: snap.meta,
        styles: snap.styles,
        speakers: snap.speakers,
        lines: snap.lines,
        revision: snap.revision,
        media: snap.media,
        ready: true,
      });
      if (isMediaProcessing(snap.media.state)) {
        startMediaPolling();
      } else {
        stopMediaPolling();
      }
      realtime = service.connect({
        onEvent(ev) {
          if (ev.type === 'presence') {
            set({ presence: ev.users });
          } else if (ev.type === 'remote-operation') {
            if (ownOpIds.has(ev.entry.id)) return; // 自己的回声
            const hitPending =
              pending &&
              ev.mutations.some(
                (m) => m.kind === 'update-lines' && m.updates.some((u) => pending!.ids.includes(u.id)),
              );
            const localDraftText = hitPending && pending
              ? get().lines.find((l) => l.id === pending!.ids[0])?.text
              : undefined;
            applyLocal(ev.mutations);
            set((prev) => ({ operations: [...prev.operations, ev.entry] }));
            if (hitPending && pending) {
              const first = ev.mutations.find((m) => m.kind === 'update-lines');
              if (first && first.kind === 'update-lines') {
                const lineId = first.updates[0].id;
                const serverLine = get().lines.find((l) => l.id === lineId);
                if (serverLine) {
                  set((prev) => ({
                    conflicts: [
                      ...prev.conflicts,
                      {
                        lineId,
                        serverLine: { ...serverLine },
                        localPatch: { text: localDraftText ?? '' },
                        localText: localDraftText,
                      },
                    ],
                  }));
                }
              }
              pending = null;
              get().toast('error', '协作者修改了你正在编辑的行，出现冲突');
            } else {
              get().toast('info', ev.entry.summary);
            }
          } else if (ev.type === 'resync-required') {
            get().flushPendingEdit();
            void (async () => {
              if (!service) return;
              const resyncEpoch = storeEpoch;
              try {
                const fresh = await service.loadSnapshot();
                if (resyncEpoch !== storeEpoch) return;
                set({
                  meta: fresh.meta,
                  styles: fresh.styles,
                  speakers: fresh.speakers,
                  lines: fresh.lines,
                  revision: fresh.revision,
                  media: fresh.media,
                  saveState: 'saved',
                });
                if (isMediaProcessing(fresh.media.state)) {
                  startMediaPolling();
                } else {
                  stopMediaPolling();
                }
                get().toast('info', '连接已恢复，已从服务器同步最新版本');
              } catch {
                get().toast('error', '重新同步失败，请刷新页面');
              }
            })();
          }
        },
      });
      if (!globalListenersInstalled) {
        globalListenersInstalled = true;
        window.addEventListener('beforeunload', () => get().flushPendingEdit());
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'hidden') get().flushPendingEdit();
        });
      }
    },

    teardown() {
      storeEpoch += 1;
      stopMediaPolling();
      if (pending) {
        if (pending.timer) clearTimeout(pending.timer);
        pending = null;
      }
      realtime?.close();
      realtime = null;
      ownOpIds.clear();
      set({
        ready: false,
        meta: null,
        styles: [],
        speakers: [],
        lines: [],
        revision: 0,
        fontRevision: 0,
        media: null,
        selection: { ids: [], activeId: null, anchorId: null },
        clipboard: null,
        undoStack: [],
        redoStack: [],
        saveState: 'saved',
        conflicts: [],
        presence: [],
        operations: [],
        toasts: [],
        videoTimeMs: 0,
        playing: false,
        editingLineId: null,
        originalCache: new Map(),
        keyframes: [],
      });
    },

    async flushAndSettle(timeoutMs = 4000) {
      get().flushPendingEdit();
      const deadline = Date.now() + timeoutMs;
      // flushPendingEdit 通过 sendToBackend 发送，saveState 会经历 saving → saved/error
      while (get().saveState === 'saving' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    },

    toast(kind, message) {
      const id = uuid();
      set((s) => ({ toasts: [...s.toasts, { id, kind, message }] }));
      setTimeout(() => get().dismissToast(id), 4200);
    },
    dismissToast(id) {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    },

    clickLine(id, mods) {
      get().flushPendingEdit();
      const { lines, selection } = get();
      const order = lines.map((l) => l.id);
      if (mods.alt) {
        // Alt 单击：只改活动行，不改选择集
        set({ selection: { ...selection, activeId: id }, editingLineId: id });
        realtime?.setEditingLine(id);
        return;
      }
      let ids: string[];
      let anchorId = selection.anchorId;
      if (mods.ctrl) {
        ids = selection.ids.includes(id)
          ? selection.ids.filter((x) => x !== id)
          : [...selection.ids, id];
        anchorId = id;
      } else if (mods.shift && selection.anchorId) {
        const a = order.indexOf(selection.anchorId);
        const b = order.indexOf(id);
        ids = a >= 0 && b >= 0 ? order.slice(Math.min(a, b), Math.max(a, b) + 1) : [id];
      } else {
        ids = [id];
        anchorId = id;
      }
      set({ selection: { ids, activeId: id, anchorId }, editingLineId: id });
      realtime?.setEditingLine(id);
    },

    setActive(id) {
      set((s) => ({
        selection: {
          ids: id && !s.selection.ids.includes(id) ? [id] : s.selection.ids,
          activeId: id,
          anchorId: id ?? s.selection.anchorId,
        },
        editingLineId: id,
      }));
      realtime?.setEditingLine(id);
    },

    navigateGrid(direction, step, mods) {
      get().flushPendingEdit();
      const s = get();
      if (!s.lines.length) return;

      const current = s.lines.findIndex((l) => l.id === s.selection.activeId);
      const next = Math.max(
        0,
        Math.min(s.lines.length - 1, (current >= 0 ? current : 0) + direction * step),
      );
      const line = s.lines[next];

      if (!mods.ctrl && !mods.shift && !mods.alt) {
        set({
          selection: { ids: [line.id], activeId: line.id, anchorId: line.id },
          editingLineId: line.id,
        });
      } else if (mods.shift && !mods.ctrl && !mods.alt) {
        const anchor = s.selection.anchorId;
        const anchorIndex = s.lines.findIndex((l) => l.id === anchor);
        const ids =
          anchorIndex >= 0
            ? s.lines
                .slice(Math.min(anchorIndex, next), Math.max(anchorIndex, next) + 1)
                .map((l) => l.id)
            : [line.id];
        set({
          selection: { ids, activeId: line.id, anchorId: anchor ?? line.id },
          editingLineId: line.id,
        });
      } else {
        // Ctrl/Alt：只移动活动行，保留选择集；锚点跟随活动行（同 BaseGrid）。
        set({
          selection: { ...s.selection, activeId: line.id, anchorId: line.id },
          editingLineId: line.id,
        });
      }
      realtime?.setEditingLine(line.id);
    },

    selectAll() {
      const ids = get().lines.map((l) => l.id);
      set({ selection: { ids, activeId: ids[0] ?? null, anchorId: ids[0] ?? null } });
    },
    clearSelection() {
      set({ selection: { ids: [], activeId: null, anchorId: null }, editingLineId: null });
      realtime?.setEditingLine(null);
    },

    updateLines(ids, patch, summary) {
      const targets = linesByIds(ids);
      if (!targets.length) return;
      // 行内输入新说话人名时自动创建 Speaker（规划 7 节）
      const forward: Mutation[] = [];
      const newActor = patch.actor?.trim();
      if (newActor !== undefined && newActor && !get().speakers.some((s) => s.name === newActor)) {
        forward.push({
          kind: 'add-speaker',
          speaker: {
            id: uuid(),
            name: newActor,
            color: '#94a3b8',
            order: get().speakers.length,
            lineCount: 0,
          },
        });
      }
      forward.push({
        kind: 'update-lines',
        updates: targets.map((l) => ({ id: l.id, baseVersion: l.version, patch })),
      });
      const inverse: Mutation[] = [
        {
          kind: 'update-lines',
          updates: targets.map((l) => ({
            id: l.id,
            baseVersion: l.version + 1,
            patch: Object.fromEntries(
              Object.keys(patch).map((k) => [k, l[k as keyof SubtitleLine]]),
            ) as LinePatch,
          })),
        },
      ];
      dispatch(summary ?? `修改 ${targets.length} 行`, forward, inverse);
    },

    setLineTimes(id, startMs, endMs) {
      const v = validateLineTimes(startMs, endMs);
      if (!v.ok) {
        get().toast('error', v.message ?? '时间非法');
        return false;
      }
      get().updateLines([id], { startMs, endMs }, '修改时间轴');
      return true;
    },

    setDraftText(ids, text) {
      const targets = linesByIds(ids);
      if (!targets.length) return;
      if (!pending || pending.ids.join() !== ids.join()) {
        get().flushPendingEdit();
        pending = {
          ids: [...ids],
          before: new Map(targets.map((l) => [l.id, l.text])),
          timer: null,
        };
      }
      // 本地即时更新（防抖后才发后端）
      set((s) => ({
        lines: s.lines.map((l) => (ids.includes(l.id) ? { ...l, text } : l)),
        saveState: 'dirty',
      }));
      if (pending.timer) clearTimeout(pending.timer);
      pending.timer = setTimeout(() => get().flushPendingEdit(), 500);
    },

    hasPendingEdit() {
      return pending !== null;
    },

    flushPendingEdit() {
      if (!pending) return;
      const p = pending;
      pending = null;
      if (p.timer) clearTimeout(p.timer);
      const targets = linesByIds(p.ids);
      const updates = targets
        .filter((l) => l.text !== p.before.get(l.id))
        .map((l) => ({ id: l.id, baseVersion: l.version, patch: { text: l.text } }));
      if (!updates.length) {
        set({ saveState: 'saved' });
        return;
      }
      // 服务端应用后行版本 +1，本地同步递增，避免后续 baseVersion 过期
      const updatedIds = new Set(updates.map((u) => u.id));
      set((s) => ({
        lines: s.lines.map((l) => (updatedIds.has(l.id) ? { ...l, version: l.version + 1 } : l)),
      }));
      const op: EditOp = {
        id: uuid(),
        summary: updates.length > 1 ? `编辑 ${updates.length} 行文本` : '编辑文本',
        forward: [{ kind: 'update-lines', updates }],
        inverse: [
          {
            kind: 'update-lines',
            updates: updates.map((u) => ({
              id: u.id,
              baseVersion: u.baseVersion + 1,
              patch: { text: p.before.get(u.id) ?? '' },
            })),
          },
        ],
      };
      // 本地已是目标状态，仅入栈并发送
      set((s) => ({ undoStack: [...s.undoStack, op], redoStack: [] }));
      void sendToBackend(op.forward, op);
    },

    showOriginalFor(ids) {
      captureOriginals(ids);
      const first = get().originalCache.get(ids[0] ?? '');
      if (first !== undefined) get().toast('info', `原文：${first || '（空）'}`);
    },

    restoreOriginal(ids) {
      const cache = get().originalCache;
      const targets = linesByIds(ids).filter((l) => cache.has(l.id));
      if (!targets.length) {
        get().toast('info', '没有可还原的原文（先修改文本）');
        return;
      }
      dispatch(
        '还原原文',
        [
          {
            kind: 'update-lines',
            updates: targets.map((l) => ({ id: l.id, baseVersion: l.version, patch: { text: cache.get(l.id)! } })),
          },
        ],
        [
          {
            kind: 'update-lines',
            updates: targets.map((l) => ({ id: l.id, baseVersion: l.version + 1, patch: { text: l.text } })),
          },
        ],
      );
    },

    clearText(ids) {
      const targets = linesByIds(ids);
      if (!targets.length) return;
      captureOriginals(ids);
      get().updateLines(ids, { text: '' }, '清空文本');
    },

    insertLine(afterId, before = false) {
      const lines = get().lines;
      const ref = afterId ? lines.find((l) => l.id === afterId) : null;
      const newLine: SubtitleLine = {
        id: uuid(),
        comment: false,
        layer: 0,
        startMs: ref ? ref.endMs : 0,
        endMs: ref ? ref.endMs + 2000 : 2000,
        style: get().meta?.chineseStyle ?? 'Default',
        actor: '',
        marginL: 0,
        marginR: 0,
        marginV: 0,
        effect: '',
        text: '',
        version: 1,
        updatedBy: SELF_USER.name,
        updatedAt: Date.now(),
      };
      const anchor = before && ref ? (lines[lines.indexOf(ref) - 1]?.id ?? null) : (ref?.id ?? null);
      dispatch(
        '插入行',
        [{ kind: 'insert-lines', afterId: anchor, lines: [newLine] }],
        [{ kind: 'delete-lines', lines: [newLine] }],
      );
      set({ selection: { ids: [newLine.id], activeId: newLine.id, anchorId: newLine.id } });
    },

    deleteLines(ids) {
      const targets = linesByIds(ids);
      if (!targets.length) return;
      const firstIdx = get().lines.findIndex((l) => l.id === ids[0]);
      const prevId = firstIdx > 0 ? get().lines[firstIdx - 1].id : null;
      dispatch(
        `删除 ${targets.length} 行`,
        [{ kind: 'delete-lines', lines: targets }],
        [{ kind: 'insert-lines', afterId: prevId, lines: targets }],
      );
      const remaining = get().lines;
      const next = remaining[Math.min(firstIdx, remaining.length - 1)];
      set({
        selection: { ids: next ? [next.id] : [], activeId: next?.id ?? null, anchorId: next?.id ?? null },
      });
    },

    duplicateLines(ids) {
      const targets = linesByIds(ids);
      if (!targets.length) return;
      const copies = targets.map((l) => ({ ...l, id: uuid(), version: 1, updatedAt: Date.now() }));
      dispatch(
        `复制 ${copies.length} 行`,
        [{ kind: 'insert-lines', afterId: targets[targets.length - 1].id, lines: copies }],
        [{ kind: 'delete-lines', lines: copies }],
      );
      set({
        selection: { ids: copies.map((c) => c.id), activeId: copies[0].id, anchorId: copies[0].id },
      });
    },

    duplicateEmptyAxis(role) {
      const s = get();
      const ids = selectedIds();
      if (ids.length !== 1) {
        s.toast('error', '复制空轴需要且仅需要选中一行');
        return;
      }
      const src = linesByIds(ids)[0];
      if (!src) {
        s.toast('error', '源行不存在（可能已被撤销或删除）');
        return;
      }
      if (s.meta && s.meta.chineseStyle.trim() === s.meta.foreignStyle.trim()) {
        s.toast('error', '中文/外文默认样式相同，无法识别配对；请先配置为不同样式');
        return;
      }
      const styleName = role === 'chinese' ? s.meta?.chineseStyle : s.meta?.foreignStyle;
      if (!styleName || !s.styles.some((st) => st.name === styleName)) {
        s.toast('error', `${role === 'chinese' ? '中文' : '外文'}默认样式未配置或已删除，请在项目中重新配置`);
        return;
      }
      const sameTime = (line: SubtitleLine) =>
        line.startMs === src.startMs && line.endMs === src.endMs;
      const hasChinese = s.lines.some(
        (line) => line.style === s.meta?.chineseStyle && sameTime(line),
      );
      const hasForeign = s.lines.some(
        (line) => line.style === s.meta?.foreignStyle && sameTime(line),
      );
      if (hasChinese && hasForeign) {
        s.toast('info', '该起止时间已有中文/外文配对，未重复插入');
        return;
      }
      // 中文→外文固定顺序：只有“外文源行补中文”需要插在源行之前。
      const insertBefore = role === 'chinese' && src.style === s.meta?.foreignStyle;
      const srcIndex = s.lines.findIndex((line) => line.id === src.id);
      const beforeId = srcIndex > 0 ? s.lines[srcIndex - 1].id : null;
      const newLine = makeEmptyAxisLine(src, styleName);
      dispatch(
        `复制空轴（${role === 'chinese' ? '中文' : '外文'}样式）`,
        [{ kind: 'insert-lines', afterId: insertBefore ? beforeId : src.id, lines: [newLine] }],
        [{ kind: 'delete-lines', lines: [newLine] }],
      );
      set({ selection: { ids: [newLine.id], activeId: newLine.id, anchorId: newLine.id } });
      s.toast('success', `已复制空轴并套用「${styleName}」样式`);
    },

    completePairs(scope) {
      const s = get();
      const styles = resolvePairStyles(s.meta, s.styles);
      if (!styles.ok) {
        s.toast('error', styles.message);
        return;
      }

      const selected = scope === 'selection' ? s.selection.ids : null;
      if (selected && !selected.length) {
        s.toast('info', '请先选择要补全的字幕行');
        return;
      }
      const scopeLines = selected
        ? s.lines.filter((line) => selected.includes(line.id))
        : s.lines;
      if (!scopeLines.length) {
        s.toast('info', '没有可补全的字幕行');
        return;
      }

      const insertions = planPairCompletion(s.lines, selected, styles.config);
      if (!insertions.length) {
        s.toast('info', '没有需要补全的配对行（已配对或不是中文/外文样式）');
        return;
      }

      const byId = new Map(s.lines.map((line) => [line.id, line]));
      const sequence = s.lines.map((line) => line.id);
      const inserted: SubtitleLine[] = [];
      const forward: Mutation[] = [];

      for (const insertion of insertions) {
        const src = byId.get(insertion.sourceId);
        if (!src) continue;
        const styleName =
          insertion.role === 'chinese' ? styles.config.chineseStyle : styles.config.foreignStyle;
        const newLine = makeEmptyAxisLine(src, styleName);
        const pos = sequence.indexOf(insertion.sourceId);
        if (pos < 0) continue;
        const insertAt = insertion.before ? pos : pos + 1;
        const afterId = insertAt > 0 ? sequence[insertAt - 1] : null;
        forward.push({ kind: 'insert-lines', afterId, lines: [newLine] });
        sequence.splice(insertAt, 0, newLine.id);
        byId.set(newLine.id, newLine);
        inserted.push(newLine);
      }

      if (!inserted.length) {
        s.toast('info', '没有需要补全的配对行');
        return;
      }

      dispatch(
        `${scope === 'project' ? '补全项目配对空轴' : '补全选中行配对空轴'}（${inserted.length} 行）`,
        forward,
        [{ kind: 'delete-lines', lines: inserted }],
      );
      set({
        selection: {
          ids: inserted.map((line) => line.id),
          activeId: inserted[0].id,
          anchorId: inserted[0].id,
        },
      });
      s.toast('success', `已补全 ${inserted.length} 个配对空轴`);
    },

    moveLines(ids, direction) {
      if (!ids.length) return;
      dispatch(
        direction === -1 ? '上移行' : '下移行',
        [{ kind: 'move-lines', ids, direction }],
        [{ kind: 'move-lines', ids, direction: direction === -1 ? 1 : -1 }],
      );
    },

    splitLine(id) {
      const line = linesByIds([id])[0];
      if (!line) return;
      const mid = Math.round((line.startMs + line.endMs) / 2);
      const second: SubtitleLine = { ...line, id: uuid(), startMs: mid, version: 1, updatedAt: Date.now() };
      dispatch(
        '分割行',
        [
          { kind: 'update-lines', updates: [{ id, baseVersion: line.version, patch: { endMs: mid } }] },
          { kind: 'insert-lines', afterId: id, lines: [second] },
        ],
        [
          { kind: 'delete-lines', lines: [second] },
          { kind: 'update-lines', updates: [{ id, baseVersion: line.version + 1, patch: { endMs: line.endMs } }] },
        ],
      );
    },

    joinLines(ids) {
      const targets = linesByIds(ids);
      if (targets.length < 2) {
        get().toast('error', '连接需要至少两行');
        return;
      }
      const first = targets[0];
      const last = targets[targets.length - 1];
      const text = targets.map((l) => l.text).filter(Boolean).join(' ');
      dispatch(
        '连接行',
        [
          { kind: 'update-lines', updates: [{ id: first.id, baseVersion: first.version, patch: { endMs: last.endMs, text } }] },
          { kind: 'delete-lines', lines: targets.slice(1) },
        ],
        [
          { kind: 'insert-lines', afterId: first.id, lines: targets.slice(1) },
          {
            kind: 'update-lines',
            updates: [
              { id: first.id, baseVersion: first.version + 1, patch: { endMs: first.endMs, text: first.text } },
            ],
          },
        ],
      );
      set({ selection: { ids: [first.id], activeId: first.id, anchorId: first.id } });
    },

    copyLines(ids) {
      const targets = linesByIds(ids);
      if (!targets.length) return;
      set({ clipboard: { lines: targets.map((l) => ({ ...l })) } });
      const text = targets.map((l) => l.text).join('\n');
      if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(text).catch(() => {});
      get().toast('info', `已复制 ${targets.length} 行`);
    },

    pasteLines() {
      const clip = get().clipboard;
      if (!clip?.lines.length) return;
      const active = get().selection.activeId;
      const copies = clip.lines.map((l) => ({ ...l, id: uuid(), version: 1, updatedAt: Date.now() }));
      dispatch(
        `粘贴 ${copies.length} 行`,
        [{ kind: 'insert-lines', afterId: active, lines: copies }],
        [{ kind: 'delete-lines', lines: copies }],
      );
      set({
        selection: { ids: copies.map((c) => c.id), activeId: copies[0].id, anchorId: copies[0].id },
      });
    },

    cutLines(ids) {
      get().copyLines(ids);
      get().deleteLines(ids);
    },

    replaceStyles(styles, summary) {
      const previous = get().styles.map((s) => ({ ...s }));
      dispatch(
        summary ?? '更新样式表',
        [{ kind: 'replace-styles', styles: styles.map((s) => ({ ...s })) }],
        [{ kind: 'replace-styles', styles: previous }],
      );
    },

    setDefaultStyles(patch) {
      const meta = get().meta;
      if (!meta) return;
      const forward: Mutation = {
        kind: 'set-default-styles',
        chinese: patch.chinese,
        foreign: patch.foreign,
      };
      const inverse: Mutation = {
        kind: 'set-default-styles',
        chinese: meta.chineseStyle,
        foreign: meta.foreignStyle,
      };
      dispatch('修改默认样式', [forward], [inverse]);
    },

    applySpeaker(name, ids) {
      const targets = ids ?? selectedIds();
      if (!targets.length) {
        get().toast('error', '请先选择字幕行');
        return;
      }
      const trimmed = name.trim();
      if (!trimmed) return;
      if (/[\r\n]/.test(trimmed) || trimmed.includes(',')) {
        get().toast('error', '说话人名称不能包含换行或逗号');
        return;
      }
      get().updateLines(targets, { actor: trimmed }, `标注说话人「${trimmed}」（${targets.length} 行）`);
    },

    addSpeaker(name, color) {
      const trimmed = name.trim();
      if (!trimmed) return null;
      if (/[\r\n]/.test(trimmed) || trimmed.includes(',')) {
        get().toast('error', '说话人名称不能包含换行或逗号');
        return null;
      }
      if (get().speakers.some((s) => s.name === trimmed)) {
        get().toast('error', `说话人「${trimmed}」已存在`);
        return null;
      }
      const speaker: Speaker = {
        id: uuid(),
        name: trimmed,
        color,
        order: get().speakers.length,
        lineCount: 0,
      };
      dispatch(
        `新建说话人「${trimmed}」`,
        [{ kind: 'add-speaker', speaker }],
        [{ kind: 'delete-speaker', id: speaker.id, mode: 'clear' }],
      );
      return speaker;
    },

    renameSpeaker(id, name) {
      const trimmed = name.trim();
      const sp = get().speakers.find((s) => s.id === id);
      if (!sp || !trimmed || trimmed === sp.name) return;
      if (/[\r\n]/.test(trimmed) || trimmed.includes(',')) {
        get().toast('error', '说话人名称不能包含换行或逗号');
        return;
      }
      if (get().speakers.some((s) => s.name === trimmed)) {
        get().toast('error', `已存在同名说话人「${trimmed}」，请使用合并`);
        return;
      }
      dispatch(
        `重命名说话人「${sp.name}」→「${trimmed}」`,
        [{ kind: 'rename-speaker', id, name: trimmed }],
        [{ kind: 'rename-speaker', id, name: sp.name }],
      );
    },

    setSpeakerColor(id, color) {
      const sp = get().speakers.find((s) => s.id === id);
      if (!sp) return;
      dispatch(
        '修改说话人颜色',
        [{ kind: 'update-speaker', id, patch: { color } }],
        [{ kind: 'update-speaker', id, patch: { color: sp.color } }],
      );
    },

    mergeSpeakers(fromIds, intoId) {
      const speakers = get().speakers;
      const into = speakers.find((s) => s.id === intoId);
      const froms = speakers.filter((s) => fromIds.includes(s.id));
      if (!into || !froms.length) return;
      const fromNames = new Set(froms.map((f) => f.name));
      const affected = get().lines.filter((l) => fromNames.has(l.actor));
      dispatch(
        `合并说话人 ${froms.map((f) => f.name).join('、')} → ${into.name}`,
        [
          {
            kind: 'merge-speakers',
            fromIds,
            intoId,
            previousActors: affected.map((l) => ({ lineId: l.id, actor: l.actor })),
            previousSpeakers: froms.map((f) => ({ ...f })),
          },
        ],
        [
          // 恢复各行原 actor
          {
            kind: 'update-lines',
            updates: affected.map((l) => ({
              id: l.id,
              baseVersion: l.version + 1,
              patch: { actor: l.actor },
            })),
          },
          // 重建被合并掉的说话人
          ...froms.map((f) => ({ kind: 'add-speaker', speaker: { ...f } }) as Mutation),
        ],
      );
    },

    deleteSpeaker(id, mode) {
      const sp = get().speakers.find((s) => s.id === id);
      if (!sp) return;
      const affected = get().lines.filter((l) => l.actor === sp.name);
      dispatch(
        `删除说话人「${sp.name}」（清空 ${affected.length} 行）`,
        [{ kind: 'delete-speaker', id, mode }],
        [
          {
            kind: 'update-lines',
            updates: affected.map((l) => ({ id: l.id, baseVersion: l.version + 1, patch: { actor: sp.name } })),
          },
          { kind: 'add-speaker', speaker: { ...sp } },
        ],
      );
    },

    resolveConflict(lineId, choice) {
      const conflict = get().conflicts.find((c) => c.lineId === lineId);
      if (!conflict) return;
      if (choice === 'discard') {
        set((s) => ({
          lines: s.lines.map((l) => (l.id === lineId ? { ...conflict.serverLine } : l)),
          conflicts: s.conflicts.filter((c) => c.lineId !== lineId),
          saveState: 'saved',
        }));
      } else {
        const server = conflict.serverLine;
        const localText = conflict.localText ?? conflict.localPatch.text ?? server.text;
        set((s) => ({
          lines: s.lines.map((l) => (l.id === lineId ? { ...server } : l)),
          conflicts: s.conflicts.filter((c) => c.lineId !== lineId),
        }));
        get().updateLines([lineId], { text: localText }, '冲突后基于新版本重试');
      }
    },

    simulatePeerEditActiveLine() {
      const id = get().selection.activeId;
      if (!id) {
        get().toast('error', '先选中一行，再模拟协作者修改');
        return;
      }
      if (service?.mode === 'remote') {
        get().toast('info', '远程模式请使用另一个浏览器会话触发真实协作冲突');
        return;
      }
      // 注意：不 flush 本地草稿——正是“本地编辑中 + 远端同时修改”才构成冲突演示
      getEditorService().simulatePeerEdit?.(id);
    },

    async revertStep(operationId) {
      if (!service) return;
      get().flushPendingEdit();
      const entry = get().operations.find((op) => op.id === operationId);
      const summary = entry?.summary ?? '该操作';
      let detail;
      try {
        detail = await service.getOperationDetail?.(operationId) ?? null;
      } catch (err) {
        get().toast('error', err instanceof Error ? err.message : '无法读取操作明细');
        return;
      }
      if (!detail) {
        get().toast('error', '该操作没有可用的明细数据，无法回溯');
        return;
      }
      if (service.mode === 'remote') {
        // 服务端回滚端点会在一个事务内校验 baseRevision、逆操作与当前行版本，
        // 并追加新历史；不做本地乐观应用，避免冲突时留下假象。
        try {
          await getRemoteBackend().revertOperation(operationId);
          get().toast('success', `已回溯：${summary}`);
          await get().refreshOperations();
          const fresh = await service.loadSnapshot();
          set({
            meta: fresh.meta,
            styles: fresh.styles,
            speakers: fresh.speakers,
            lines: fresh.lines,
            revision: fresh.revision,
            media: fresh.media,
          });
        } catch (err) {
          if (err instanceof HistoryRevertUnsupportedError) {
            get().toast(
              'error',
              '后端尚未提供单步回滚接口（POST …/operations/{id}/revert）',
            );
          } else {
            get().toast('error', err instanceof Error ? err.message : '回滚失败');
          }
        }
        return;
      }
      if (!detail.inverse) {
        get().toast('error', '该操作缺少逆操作数据，无法回溯');
        return;
      }
      const plan = planRevert(detail, { lines: get().lines, speakers: get().speakers });
      if (!plan.ok) {
        get().toast('error', `无法回溯「${summary}」：${plan.reason}`);
        return;
      }
      // 回溯作为一条新操作：本地应用 + 入撤销栈 + 发送（带版本检查），历史只增不删
      dispatch(`回溯：${summary}`, plan.mutations, detail.forward);
      get().toast('success', `已回溯：${summary}（生成新记录）`);
    },

    undo() {
      get().flushPendingEdit();
      const s = get();
      const op = s.undoStack[s.undoStack.length - 1];
      if (!op) return;
      const previousSelection = s.selection;
      const oldLines = s.lines;
      applyLocal(op.inverse);
      repairSelection(previousSelection, oldLines);
      set((prev) => ({
        undoStack: prev.undoStack.slice(0, -1),
        redoStack: [...prev.redoStack, op],
      }));
      void sendToBackend(op.inverse, { ...op, id: uuid(), summary: `撤销：${op.summary}` });
    },

    redo() {
      // 与 undo 对称：先落定防抖草稿；若确有新编辑，redo 栈会被清空。
      get().flushPendingEdit();
      const s = get();
      const op = s.redoStack[s.redoStack.length - 1];
      if (!op) return;
      const previousSelection = s.selection;
      const oldLines = s.lines;
      applyLocal(op.forward);
      repairSelection(previousSelection, oldLines);
      set((prev) => ({
        redoStack: prev.redoStack.slice(0, -1),
        undoStack: [...prev.undoStack, op],
      }));
      void sendToBackend(op.forward, { ...op, id: uuid() });
    },

    async verticalTextPreview(options) {
      const service = getEditorService();
      if (!service.verticalTextPreview) {
        throw new Error('当前服务不支持竖排文字预览');
      }
      const s = get();
      const selected = new Set(s.selection.ids);
      const sourceLines = s.lines.filter((line) => selected.has(line.id));
      if (!sourceLines.length) throw new Error('请选择要转换的字幕行');
      return service.verticalTextPreview({
        lineIds: sourceLines.map((line) => line.id),
        expectedVersions: Object.fromEntries(
          sourceLines.map((line) => [line.id, line.version]),
        ),
        baseRevision: s.revision,
        spacingRatio: options.spacingRatio,
        mode: options.mode,
        allowMissingGlyphs: options.allowMissingGlyphs,
        alignment: options.alignment,
        centerX: options.centerX,
        centerY: options.centerY,
      });
    },

    async verticalText(options) {
      // 先落定防抖中的文本草稿，避免用旧 version/revision 发起转换。
      await get().flushAndSettle();
      const service = getEditorService();
      if (!service.verticalText) {
        throw new Error('当前服务不支持竖排文字');
      }
      const s = get();
      const selected = new Set(s.selection.ids);
      const sourceLines = s.lines.filter((line) => selected.has(line.id));
      if (!sourceLines.length) throw new Error('请选择要转换的字幕行');
      const operationId = uuid();
      const request = {
        operationId,
        lineIds: sourceLines.map((line) => line.id),
        expectedVersions: Object.fromEntries(
          sourceLines.map((line) => [line.id, line.version]),
        ),
        baseRevision: s.revision,
        spacingRatio: options.spacingRatio,
        mode: options.mode,
        allowMissingGlyphs: options.allowMissingGlyphs,
        alignment: options.alignment,
        centerX: options.centerX,
        centerY: options.centerY,
      };
      // Register before the HTTP request so a WS echo (which can arrive before
      // the response) does not apply the operation twice.
      ownOpIds.add(operationId);
      try {
        const result = await service.verticalText(request);
        const generatedIds = new Set(result.generatedLines.map((line) => line.id));
        const forward: Mutation[] = [];
        for (const source of sourceLines) {
          const group = result.generatedBySource[source.id] ?? [];
          if (group.length) {
            forward.push({ kind: 'insert-lines', afterId: source.id, lines: group });
          }
        }
        forward.push({ kind: 'delete-lines', lines: sourceLines });

        const blocks: { anchor: string | null; lines: SubtitleLine[] }[] = [];
        let block: SubtitleLine[] = [];
        let anchor: string | null = null;
        for (let index = 0; index < s.lines.length; index += 1) {
          const line = s.lines[index];
          if (selected.has(line.id)) {
            if (!block.length) anchor = index > 0 ? s.lines[index - 1].id : null;
            block.push(line);
          } else if (block.length) {
            blocks.push({ anchor, lines: block });
            block = [];
          }
        }
        if (block.length) blocks.push({ anchor, lines: block });
        const inverse: Mutation[] = [
          { kind: 'delete-lines', lines: result.generatedLines },
          ...blocks.map((item) => ({
            kind: 'insert-lines',
            afterId: item.anchor,
            lines: item.lines,
          }) as Mutation),
        ];
        applyLocal(forward);
        const activeId = result.generatedLines[0]?.id ?? null;
        set((state) => ({
          revision: result.revision,
          undoStack: [
            ...state.undoStack,
            {
              id: operationId,
              summary: `竖排文字（${sourceLines.length} 行 → ${result.generatedLines.length} 行）`,
              forward,
              inverse,
            },
          ],
          redoStack: [],
          saveState: 'saved',
          selection: {
            ids: [...generatedIds],
            activeId,
            anchorId: activeId,
          },
          editingLineId: activeId,
          conflicts: [],
        }));
        realtime?.setEditingLine(activeId);
        get().toast('success', `竖排文字完成：生成 ${result.generatedLines.length} 行`);
        return result;
      } catch (error) {
        ownOpIds.delete(operationId);
        get().toast('error', error instanceof Error ? error.message : '竖排文字转换失败');
        throw error;
      }
    },

    async flushSave() {
      get().flushPendingEdit();
      set({ saveState: 'saved' });
      get().toast(
        'success',
        service?.mode === 'remote' ? '已保存到服务器' : '已保存（mock 持久化到 localStorage）',
      );
    },

    async attachMedia(
      file: File,
      profileId?: string,
      onUploadProgress?: (progress: { loaded: number; total: number; fraction: number }) => void,
    ) {
      if (service?.mode !== 'remote') {
        get().toast('info', 'mock 演示模式不支持上传媒体；请使用 Docker/remote 模式');
        return;
      }
      if (!file.size) {
        get().toast('error', '视频文件为空');
        return;
      }
      const epoch = storeEpoch;
      get().toast('info', '正在上传视频…');
      try {
        const remote = getRemoteBackend();
        const uploaded = await remote.uploadMedia(file, profileId, onUploadProgress);
        if (epoch !== storeEpoch) return;
        set({ media: uploaded });
        if (isMediaProcessing(uploaded.state)) {
          startMediaPolling();
        } else if (uploaded.state === 'ready') {
          get().toast('success', `媒体就绪（${uploaded.backend}）`);
        }
      } catch (err) {
        get().toast('error', err instanceof Error ? err.message : '上传失败');
      }
    },

    async exportAss() {
      if (!service) return '';
      get().flushPendingEdit();
      return service.exportAss();
    },

    async cancelMedia() {
      if (service?.mode !== 'remote') return;
      const epoch = storeEpoch;
      const remote = getRemoteBackend();
      stopMediaPolling();
      try {
        await remote.cancelMedia();
        for (let attempt = 0; attempt < 50; attempt += 1) {
          const media = await remote.refreshMediaStatus();
          if (epoch !== storeEpoch) return;
          set({ media });
          if (media.state === 'cancelled') {
            get().toast('success', '转码任务已取消，FFmpeg 子进程已停止');
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        get().toast('info', '已请求取消，正在等待媒体任务停止');
        startMediaPolling();
      } catch (err) {
        get().toast('error', err instanceof Error ? err.message : '取消转码失败');
        startMediaPolling();
      }
    },

    async retranscodeMedia(profileId: string) {
      if (service?.mode !== 'remote') {
        get().toast('info', '仅 remote 模式支持重新转码');
        return;
      }
      const epoch = storeEpoch;
      try {
        const remote = getRemoteBackend();
        const queued = await remote.retranscodeMedia(profileId);
        if (epoch !== storeEpoch) return;
        set({ media: queued });
        get().toast('info', '已排队重新转码');
        if (isMediaProcessing(queued.state)) {
          startMediaPolling();
        }
      } catch (err) {
        get().toast('error', err instanceof Error ? err.message : '重新转码失败');
      }
    },

    async activateMediaVersion(assetId: string) {
      const activeService = service;
      if (!activeService?.activateMediaVersion) {
        throw new Error('当前后端不支持媒体版本切换');
      }
      const epoch = storeEpoch;
      // Invalidate any in-flight media poll before switching versions.
      stopMediaPolling();
      let status: MediaStatus;
      try {
        status = await activeService.activateMediaVersion(assetId);
      } catch (error) {
        if (epoch === storeEpoch && isMediaProcessing(get().media?.state)) {
          startMediaPolling();
        }
        throw error;
      }
      if (epoch !== storeEpoch) throw new Error('会话已切换，媒体版本未应用');
      set({ media: status });
      if (isMediaProcessing(status.state)) startMediaPolling();
      try {
        const keyframes = await activeService.getKeyframes();
        if (epoch === storeEpoch) set({ keyframes });
      } catch {
        /* keyframes are optional for playback */
      }
      get().toast('success', '已切换媒体版本');
      return status;
    },

    async resetDemo() {
      if (service?.mode === 'remote') {
        get().toast('info', '远程模式不支持重置演示数据');
        return;
      }
      stopMediaPolling();
      await service?.resetDemo?.();
      const snap = await service!.loadSnapshot();
      set({
        meta: snap.meta,
        styles: snap.styles,
        speakers: snap.speakers,
        lines: snap.lines,
        revision: snap.revision,
        media: snap.media,
        undoStack: [],
        redoStack: [],
        selection: { ids: [], activeId: null, anchorId: null },
        conflicts: [],
        originalCache: new Map(),
      });
      get().toast('success', '已重置为演示数据');
    },

    setVideoTime(ms) {
      set({ videoTimeMs: ms });
    },
    setPlaying(playing) {
      set({ playing });
    },

    setMetaFlags(patch) {
      set((state) => (state.meta ? { meta: { ...state.meta, ...patch } } : {}));
    },

    setPrefs(patch) {
      set((s) => {
        const prefs = { ...s.prefs, ...patch };
        try {
          localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
        } catch {
          /* ignore */
        }
        return { prefs };
      });
    },

    bumpFontRevision() {
      set((state) => ({ fontRevision: state.fontRevision + 1 }));
    },

    async refreshOperations() {
      if (!service) return;
      const epoch = storeEpoch;
      const ops = await service.listOperations(0);
      if (epoch !== storeEpoch) return;
      set({ operations: ops });
    },

    styleNames() {
      return get().styles.map((s) => s.name);
    },
  };
});

export type EditorStoreApi = typeof useEditorStore;

// 供 E2E/诊断读取编辑器状态（只读用途；生产构建同样存在，避免双份构建）
if (typeof window !== 'undefined') {
  (window as unknown as { __subwebEditorStore?: EditorStoreApi }).__subwebEditorStore =
    useEditorStore;
}
