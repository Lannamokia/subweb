/**
 * 无 H.264 依赖的 JASSUB 几何验收页：?jassub-test=1
 * 使用 canvas-only 模式 + 合成时钟，测试 PlayRes/内容矩形/DPR/ABR 切换。
 */
import { useEffect, useRef, useState } from 'react';
import { JassubPreview, type PreviewLayout } from '../media/jassubPreview';
import { fixtureAss, type JassubFixtureName } from '../media/jassubFixture';
import { buildPreviewDocument, resolvePlayRes } from '../utils/previewAss';
import type { AssStyle, ProjectMeta, SubtitleLine } from '../types';

interface ColorBounds {
  count: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface Measurement {
  width: number;
  height: number;
  alphaPixels: number;
  red: ColorBounds;
  green: ColorBounds;
  yellow: ColorBounds;
  blue: ColorBounds;
  magenta: ColorBounds;
  white: ColorBounds;
}

interface HarnessApi {
  ready: boolean;
  info(): {
    layout: PreviewLayout;
    diagnostics: string[];
    playRes: { x: number; y: number };
    resources: string[];
    canvasCount: number;
  };
  setViewport(width: number, height: number, dpr?: number | null): Promise<void>;
  setRendition(width: number, height: number): Promise<void>;
  setVariant(name: JassubFixtureName): Promise<void>;
  setAssVariant(name: JassubFixtureName): Promise<void>;
  setAss(ass: string): Promise<void>;
  setProject(meta: ProjectMeta, styles: AssStyle[], lines: SubtitleLine[]): Promise<void>;
  measure(timeMs: number): Promise<Measurement>;
  destroy(): Promise<void>;
}

declare global {
  interface Window {
    __subwebJassub?: HarnessApi;
  }
}

const EMPTY: ColorBounds = { count: 0, x0: 0, y0: 0, x1: 0, y1: 0 };

function classify(data: Uint8ClampedArray, width: number, height: number): Measurement {
  const colors: Record<'red' | 'green' | 'yellow' | 'blue' | 'magenta' | 'white', ColorBounds> = {
    red: { ...EMPTY },
    green: { ...EMPTY },
    yellow: { ...EMPTY },
    blue: { ...EMPTY },
    magenta: { ...EMPTY },
    white: { ...EMPTY },
  };
  let alphaPixels = 0;
  const bounds = (box: ColorBounds, x: number, y: number) => {
    if (box.count === 0) {
      box.x0 = x;
      box.y0 = y;
      box.x1 = x;
      box.y1 = y;
    } else {
      box.x0 = Math.min(box.x0, x);
      box.y0 = Math.min(box.y0, y);
      box.x1 = Math.max(box.x1, x);
      box.y1 = Math.max(box.y1, y);
    }
    box.count += 1;
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const r = data[offset] ?? 0;
      const g = data[offset + 1] ?? 0;
      const b = data[offset + 2] ?? 0;
      const a = data[offset + 3] ?? 0;
      if (a < 32) continue;
      alphaPixels += 1;
      if (r > 150 && g < 100 && b < 100) bounds(colors.red, x, y);
      else if (g > 150 && r < 100 && b < 100) bounds(colors.green, x, y);
      else if (r > 150 && g > 150 && b < 100) bounds(colors.yellow, x, y);
      else if (b > 150 && r < 100 && g < 100) bounds(colors.blue, x, y);
      else if (r > 150 && b > 150 && g < 100) bounds(colors.magenta, x, y);
      else if (r > 170 && g > 170 && b > 170) bounds(colors.white, x, y);
    }
  }
  return { width, height, alphaPixels, ...colors };
}

export function JassubHarness() {
  const stageRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<JassubPreview | null>(null);
  const renditionRef = useRef({ width: 1920, height: 1080 });
  const [stage, setStage] = useState({ width: 800, height: 600 });
  const [variant, setVariant] = useState<JassubFixtureName>('geometry');
  const [ready, setReady] = useState(false);
  const [diagnostics, setDiagnostics] = useState<string[]>([]);
  const activePlayRes = resolvePlayRes(
    variant === 'no-playres' ? {} : { PlayResX: '1920', PlayResY: '1080' },
  );

  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    let cancelled = false;
    let preview: JassubPreview | null = null;
    const ass = fixtureAss(variant);
    const playRes = activePlayRes;
    setReady(false);
    void (async () => {
      preview = new JassubPreview({
        container: layer,
        ass,
        playRes,
        getIntrinsic: () => renditionRef.current,
        onDiagnostic: (message) => {
          setDiagnostics((previous) =>
            previous.includes(message) ? previous : [...previous, message],
          );
        },
      });
      previewRef.current = preview;
      await preview.ready;
      if (cancelled) {
        await preview.destroy();
        return;
      }
      await preview.refreshLayout();
      preview.draw(0, true);
      setDiagnostics(preview.diagnostics);
      setReady(true);
    })().catch((error: unknown) => {
      setDiagnostics([error instanceof Error ? error.message : 'JASSUB 初始化失败']);
    });
    return () => {
      cancelled = true;
      previewRef.current = null;
      if (preview) void preview.destroy();
    };
    // variant/dpr 变化时重建实例，验证销毁/清理不会叠加 worker
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [variant, activePlayRes.x, activePlayRes.y]);

  useEffect(() => {
    if (!ready) return;
    const preview = previewRef.current;
    if (!preview) return;
    const api: HarnessApi = {
      get ready() {
        return ready;
      },
      info() {
        return {
          layout: preview.getLayout(),
          diagnostics: preview.diagnostics,
          playRes: { x: activePlayRes.x, y: activePlayRes.y },
          resources: performance
            .getEntriesByType('resource')
            .map((entry) => entry.name)
            .filter((name) => name.includes('.wasm') || name.includes('worker')),
          canvasCount: document.querySelectorAll('.jassub-canvas').length,
        };
      },
      async setViewport(width, height, nextDpr) {
        setStage({ width, height });
        if (nextDpr !== undefined) preview.setDevicePixelRatio(nextDpr);
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await preview.refreshLayout();
      },
      async setRendition(width, height) {
        renditionRef.current = { width, height };
        await preview.refreshLayout();
      },
      async setAssVariant(name) {
        await preview.setAss(fixtureAss(name));
      },
      async setVariant(name) {
        const expected = name === 'no-playres' ? 384 : 1920;
        setVariant(name);
        for (let attempt = 0; attempt < 120; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const current = window.__subwebJassub;
          if (current?.ready && current.info().playRes.x === expected) return;
        }
        throw new Error(`JASSUB variant ${name} did not become ready`);
      },
      async setAss(ass) {
        await preview.setAss(ass);
      },
      async setProject(meta, styles, lines) {
        await preview.setAss(buildPreviewDocument(meta, styles, lines).ass);
      },
      async measure(timeMs) {
        const capture = await preview.capture(timeMs);
        if (!capture) throw new Error('JASSUB capture returned no data');
        return classify(capture.data, capture.width, capture.height);
      },
      async destroy() {
        await preview.destroy();
      },
    };
    window.__subwebJassub = api;
    return () => {
      if (window.__subwebJassub === api) delete window.__subwebJassub;
    };
  }, [ready, activePlayRes.x, activePlayRes.y]);

  return (
    <div className="jassub-harness">
      <div
        ref={stageRef}
        className="jassub-harness-stage"
        data-testid="jassub-stage"
        data-ready={ready}
        style={{ width: stage.width, height: stage.height }}
      >
        <div ref={layerRef} className="jassub-harness-layer" />
      </div>
      <div className="jassub-harness-diagnostics" data-testid="jassub-diagnostics">
        {diagnostics.join(' | ')}
      </div>
    </div>
  );
}
