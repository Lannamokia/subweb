import type HlsType from 'hls.js';

/**
 * Attach an isolated HLS/native-HLS video for the vertical-text preview.
 * The caller owns the <video> element and all UI state; this helper only wires
 * the network source and returns a synchronous cleanup function.
 */
export function attachPreviewVideo({
  video,
  assetId,
  cacheKey,
  onError,
  onLevelChange,
}: {
  video: HTMLVideoElement;
  assetId: string;
  cacheKey: string;
  onError: (message: string) => void;
  onLevelChange?: () => void;
}): () => void {
  const url = `/api/media/${assetId}/hls/master.m3u8?v=${encodeURIComponent(cacheKey)}`;
  let hls: HlsType | null = null;
  let cancelled = false;
  void (async () => {
    try {
      const module = await import('hls.js');
      if (cancelled) return;
      const Hls = module.default;
      if (Hls.isSupported()) {
        const instance = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          backBufferLength: 30,
        });
        hls = instance;
        instance.on(Hls.Events.LEVEL_SWITCHED, () => onLevelChange?.());
        instance.on(Hls.Events.ERROR, (_event, data) => {
          if (!cancelled && data.fatal) {
            onError(`HLS 播放失败：${data.details || data.type}`);
          }
        });
        instance.loadSource(url);
        instance.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = url;
      } else {
        onError('当前浏览器不支持 HLS 播放');
      }
    } catch (error) {
      if (!cancelled) {
        onError(error instanceof Error ? `HLS 加载失败：${error.message}` : 'HLS 加载失败');
      }
    }
  })();
  return () => {
    cancelled = true;
    const instance = hls;
    hls = null;
    instance?.destroy();
    video.removeAttribute('src');
    video.load();
  };
}
