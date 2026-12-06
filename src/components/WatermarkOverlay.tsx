/**
 * 全视口水印层：
 * - SVG 平铺文字：用户名/短 ID、项目名/短 ID、签发时间/会话短哈希；
 * - 独立 Canvas：低色差隐写码字，仅用于截图取证，不进入 ASS 导出。
 * 两层都 pointer-events:none，覆盖视频、表格、菜单与对话框。
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useEditorStore } from '../store/editorStore';
import { getRemoteBackend, isRemoteMode } from '../services/service';
import { drawStegoPattern } from '../utils/watermark';
import type { WatermarkToken } from '../types';

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return new Date(ms).toISOString();
  }
}

function shortId(id: string): string {
  return id.replaceAll('-', '').slice(0, 8);
}

export function WatermarkOverlay() {
  const meta = useEditorStore((s) => s.meta);
  const enabled = isRemoteMode() && !!meta?.watermarkEnabled;
  const [token, setToken] = useState<WatermarkToken | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rawId = useId();
  const patternId = `wm-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const remote = getRemoteBackend();
  const cached = remote.cachedUser();

  useEffect(() => {
    if (!enabled) {
      setToken(null);
      return;
    }
    let cancelled = false;
    let sequence = 0;
    let timer: number | undefined;
    let media: MediaQueryList | null = null;

    const request = () => {
      const id = ++sequence;
      const width = Math.max(1, Math.round(window.innerWidth));
      const height = Math.max(1, Math.round(window.innerHeight));
      const dpr = window.devicePixelRatio || 1;
      void remote
        .issueWatermarkToken(width, height, dpr)
        .then((issued) => {
          if (!cancelled && id === sequence) setToken(issued);
        })
        .catch(() => {
          if (!cancelled && id === sequence) setToken(null);
        });
    };

    const schedule = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(request, 300);
    };

    const watchDpr = () => {
      media?.removeEventListener('change', onDprChange);
      media = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      media.addEventListener('change', onDprChange);
    };
    function onDprChange() {
      schedule();
      watchDpr();
    }

    request();
    watchDpr();
    window.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('resize', schedule);

    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      window.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('resize', schedule);
      media?.removeEventListener('change', onDprChange);
      setToken(null);
    };
  }, [enabled, meta?.id, remote]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!token) {
      canvas.width = 0;
      canvas.height = 0;
      return;
    }
    const width = Math.max(1, Math.round(token.viewportWidth * token.dpr));
    const height = Math.max(1, Math.round(token.viewportHeight * token.dpr));
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (context) drawStegoPattern(context, token.code, width, height);
    return () => {
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [token]);

  if (!enabled || !meta) return null;

  const userName = token?.userName ?? cached?.displayName ?? '未知用户';
  const userId = token?.userId ?? cached?.id ?? '';
  const session = token?.sessionShort ?? '';
  const issuedAt = token?.issuedAt ?? Date.now();
  const lineUser = session
    ? `${userName} · ${shortId(userId)} · ${session}`
    : `${userName} · ${shortId(userId)}`;
  const lineProject = `${meta.name} · ${shortId(meta.id)}`;
  const lineTime = formatTime(issuedAt);

  return (
    <>
      <svg className="watermark-visible" aria-hidden="true">
        <defs>
          <pattern
            id={patternId}
            width="420"
            height="190"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(-24)"
          >
            <text x="12" y="54" className="watermark-text">
              {lineProject}
            </text>
            <text x="12" y="88" className="watermark-text">
              {lineUser}
            </text>
            <text x="12" y="122" className="watermark-text">
              {lineTime}
            </text>
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill={`url(#${patternId})`} />
      </svg>
      <canvas ref={canvasRef} className="watermark-stego" aria-hidden="true" />
    </>
  );
}
