import { useEffect, useRef, useState } from 'react';
import type HlsType from 'hls.js';
import type { RemoteProject } from '../services/remote/remoteBackend';
import type { MediaStatus } from '../types';
import { getRemoteBackend } from '../services/service';
import { formatClockMs } from '../utils/time';
import { CoverCropper } from './CoverCropper';
import { DialogShell } from './Dialogs';

function VideoFramePicker({ media, onUse }: { media: MediaStatus; onUse: (image: string) => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [timeMs, setTimeMs] = useState(0);
  const [durationMs, setDurationMs] = useState(media.durationMs);
  const [error, setError] = useState('');
  const [serverFrames, setServerFrames] = useState(false);
  const [notice, setNotice] = useState('');
  const frameUrl = `/api/media/${media.assetId ?? ''}/frame?ms=${Math.round(timeMs)}&v=${encodeURIComponent(media.cacheKey ?? '')}`;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !media.assetId || media.state !== 'ready') return;
    setServerFrames(false);
    setReady(false);
    const url = `/api/media/${media.assetId}/hls/master.m3u8?v=${encodeURIComponent(media.cacheKey ?? '')}`;
    let hls: HlsType | null = null;
    let cancelled = false;
    const metadata = () => {
      setDurationMs(video.duration * 1000 || media.durationMs);
      setReady(true);
    };
    video.addEventListener('loadedmetadata', metadata);
    void import('hls.js')
      .then(({ default: Hls }) => {
        if (cancelled) return;
        if (Hls.isSupported()) {
          hls = new Hls({ enableWorker: true, lowLatencyMode: false });
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (data.fatal) {
              setServerFrames(true);
              setReady(false);
              setNotice('当前浏览器无法直接解码，已切换为服务端精确选帧');
            }
          });
          hls.loadSource(url);
          hls.attachMedia(video);
        } else {
          video.src = url;
        }
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '视频加载失败'));
    return () => {
      cancelled = true;
      hls?.destroy();
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.removeEventListener('loadedmetadata', metadata);
    };
  }, [media.assetId, media.cacheKey, media.state, media.durationMs]);

  useEffect(() => {
    if (!playing || !serverFrames) return;
    const timer = window.setInterval(() => {
      setTimeMs((current) => {
        const next = Math.min(durationMs, current + 250);
        if (next >= durationMs) setPlaying(false);
        return next;
      });
    }, 250);
    return () => window.clearInterval(timer);
  }, [playing, serverFrames, durationMs]);

  const seek = (value: number) => {
    const video = videoRef.current;
    if (!video) return;
    const next = Math.max(0, Math.min(durationMs, value));
    if (!serverFrames) video.currentTime = next / 1000;
    setTimeMs(next);
  };

  const capture = () => {
    if (serverFrames) {
      onUse(frameUrl);
      return;
    }
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      setError('视频帧尚未就绪，请等待元数据加载后重试');
      return;
    }
    try {
      video.pause();
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法创建视频帧画布');
      context.drawImage(video, 0, 0);
      onUse(canvas.toDataURL('image/png'));
    } catch (reason) {
      setError(reason instanceof Error ? `无法读取视频帧：${reason.message}` : '无法读取视频帧');
    }
  };

  return (
    <div className="frame-picker" data-testid="frame-picker">
      <div className="frame-video-wrap">
        {serverFrames ? (
          <img src={frameUrl} alt="当前时间的视频帧" onLoad={() => setReady(true)} />
        ) : (
          <video
            ref={videoRef}
            crossOrigin="anonymous"
            muted
            playsInline
            preload="auto"
            onTimeUpdate={(event) => setTimeMs(event.currentTarget.currentTime * 1000)}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onError={() => {
              setServerFrames(true);
              setReady(false);
              setNotice('当前浏览器无法直接解码，已切换为服务端精确选帧');
            }}
          />
        )}
        {!ready && <div className="frame-loading">正在加载视频与当前转码画面…</div>}
      </div>
      <div className="frame-transport">
        <button
          type="button"
          className="btn"
          disabled={!ready}
          onClick={() => {
            if (serverFrames) {
              setPlaying((current) => !current);
              return;
            }
            const video = videoRef.current;
            if (!video) return;
            if (video.paused) void video.play().catch(() => setError('浏览器阻止了视频播放'));
            else video.pause();
          }}
        >
          {playing ? '暂停' : '播放'}
        </button>
        <button type="button" className="btn" disabled={!ready} onClick={() => seek(timeMs - 1000 / (media.fps || 25))}>
          上一帧
        </button>
        <button type="button" className="btn" disabled={!ready} onClick={() => seek(timeMs + 1000 / (media.fps || 25))}>
          下一帧
        </button>
        <span className="mono frame-time">{formatClockMs(timeMs)} / {formatClockMs(durationMs)}</span>
      </div>
      <input
        className="frame-scrubber"
        aria-label="视频选帧时间轴"
        type="range"
        min="0"
        max={Math.max(0, durationMs)}
        step="1"
        value={Math.min(timeMs, durationMs)}
        disabled={!ready}
        onChange={(event) => seek(Number(event.target.value))}
      />
      {notice && <p className="hint" data-testid="frame-server-fallback">{notice}</p>}
      {error && <p className="auth-error" role="alert">{error}</p>}
      <button type="button" className="btn primary frame-use" disabled={!ready} onClick={capture}>
        截取此帧并进入裁剪
      </button>
    </div>
  );
}

export function CoverDialog({
  project,
  onClose,
  onSaved,
}: {
  project: RemoteProject;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [tab, setTab] = useState<'upload' | 'frame'>('upload');
  const [imageSrc, setImageSrc] = useState<string | null>(null);
  const [localUrl, setLocalUrl] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [media, setMedia] = useState<MediaStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getRemoteBackend()
      .getProjectMedia(project.id)
      .then((result) => {
        if (!cancelled) setMedia(result);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : '项目媒体加载失败');
      });
    return () => {
      cancelled = true;
    };
  }, [project.id]);

  useEffect(() => () => {
    if (localUrl) URL.revokeObjectURL(localUrl);
  }, [localUrl]);

  const acceptImage = (source: string) => {
    setError('');
    setImageSrc(source);
  };

  return (
    <DialogShell title={`设置封面 · ${project.name}`} wide testId="cover-dialog" onClose={onClose}>
      <div className="dialog-body cover-dialog-body">
        {!imageSrc ? (
          <>
            <div className="cover-source-tabs" role="tablist" aria-label="封面来源">
              <button type="button" role="tab" aria-selected={tab === 'upload'} className={tab === 'upload' ? 'active' : ''} onClick={() => setTab('upload')}>
                上传本地图片
              </button>
              <button type="button" role="tab" aria-selected={tab === 'frame'} className={tab === 'frame' ? 'active' : ''} disabled={media?.state !== 'ready' || !media.assetId} onClick={() => setTab('frame')}>
                从视频中选帧
              </button>
            </div>
            {tab === 'upload' ? (
              <label className="cover-upload-drop" data-testid="cover-upload">
                <span className="cover-upload-icon" aria-hidden="true">＋</span>
                <strong>选择一张本地图片</strong>
                <span>下一步会进入统一的16:9裁剪器，不会直接上传原图</span>
                <input
                  type="file"
                  accept="image/*"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (!file) return;
                    if (!file.type.startsWith('image/')) {
                      setError('请选择浏览器支持的图片文件');
                      return;
                    }
                    if (file.size > 20 * 1024 * 1024) {
                      setError('本地图片不能超过20MB');
                      return;
                    }
                    const url = URL.createObjectURL(file);
                    setLocalUrl(url);
                    acceptImage(url);
                  }}
                />
              </label>
            ) : media?.state === 'ready' && media.assetId ? (
              <VideoFramePicker media={media} onUse={acceptImage} />
            ) : (
              <p className="hint">该项目尚未生成可播放的视频。</p>
            )}
            {error && <p className="auth-error" role="alert">{error}</p>}
          </>
        ) : (
          <>
            <button type="button" className="btn cover-back" onClick={() => setImageSrc(null)}>
              ← 重新选择图片或视频帧
            </button>
            <CoverCropper
              key={imageSrc}
              imageSrc={imageSrc}
              onSave={async (image) => {
                await getRemoteBackend().setProjectCover(project.id, image);
                await onSaved();
                onClose();
              }}
            />
          </>
        )}
      </div>
    </DialogShell>
  );
}
