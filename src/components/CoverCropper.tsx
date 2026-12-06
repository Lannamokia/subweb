import { useEffect, useMemo, useRef, useState } from 'react';
import { clampOffset, coverLayout, sourceCrop, type CropOffset } from '../media/coverCrop';

export function CoverCropper({
  imageSrc,
  onSave,
}: {
  imageSrc: string;
  onSave: (image: Blob) => Promise<void>;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const dragRef = useRef<{ pointerId: number; x: number; y: number; offset: CropOffset } | null>(null);
  const [viewport, setViewport] = useState({ width: 640, height: 360 });
  const [natural, setNatural] = useState({ width: 1, height: 1 });
  const [loaded, setLoaded] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState<CropOffset>({ x: 0, y: 0 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const update = () => setViewport({ width: element.clientWidth, height: element.clientHeight });
    const observer = new ResizeObserver(update);
    observer.observe(element);
    update();
    return () => observer.disconnect();
  }, []);

  const layout = useMemo(
    () =>
      coverLayout(natural.width, natural.height, viewport.width, viewport.height, zoom, offset),
    [natural, viewport, zoom, offset],
  );

  const save = async () => {
    const image = imageRef.current;
    if (!image || !loaded || busy) return;
    setBusy(true);
    setError('');
    try {
      const crop = sourceCrop(
        natural.width,
        natural.height,
        viewport.width,
        viewport.height,
        zoom,
        offset,
      );
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('当前浏览器无法创建封面画布');
      context.fillStyle = '#101827';
      context.fillRect(0, 0, 1280, 720);
      context.drawImage(
        image,
        crop.x,
        crop.y,
        crop.width,
        crop.height,
        0,
        0,
        1280,
        720,
      );
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', 0.92),
      );
      if (!blob) throw new Error('封面 JPEG 导出失败');
      await onSave(blob);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '封面保存失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cover-cropper" data-testid="cover-cropper">
      <div
        className="cover-crop-viewport"
        ref={viewportRef}
        data-testid="cover-crop-viewport"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, offset };
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          const base = coverLayout(
            natural.width,
            natural.height,
            viewport.width,
            viewport.height,
            zoom,
            drag.offset,
          );
          const x = drag.offset.x + event.clientX - drag.x;
          const y = drag.offset.y + event.clientY - drag.y;
          setOffset({
            x: clampOffset(x, base.width, viewport.width),
            y: clampOffset(y, base.height, viewport.height),
          });
        }}
        onPointerUp={() => {
          dragRef.current = null;
        }}
        onPointerCancel={() => {
          dragRef.current = null;
        }}
      >
        <img
          ref={imageRef}
          src={imageSrc}
          alt="封面裁剪预览"
          draggable={false}
          style={{
            width: layout.width,
            height: layout.height,
            left: layout.left,
            top: layout.top,
          }}
          onLoad={(event) => {
            const image = event.currentTarget;
            setNatural({ width: image.naturalWidth, height: image.naturalHeight });
            setLoaded(true);
            setZoom(1);
            setOffset({ x: 0, y: 0 });
          }}
        />
        <span className="cover-crop-hint">拖动调整构图 · 16:9</span>
      </div>
      <div className="cover-crop-controls">
        <label>
          <span>缩放</span>
          <input
            aria-label="封面缩放"
            type="range"
            min="1"
            max="4"
            step="0.01"
            value={zoom}
            onChange={(event) => setZoom(Number(event.target.value))}
          />
          <span className="mono">{Math.round(zoom * 100)}%</span>
        </label>
        <button
          type="button"
          className="btn"
          onClick={() => {
            setZoom(1);
            setOffset({ x: 0, y: 0 });
          }}
        >
          重置裁剪
        </button>
      </div>
      {error && <p className="auth-error" role="alert">{error}</p>}
      <div className="dialog-footer">
        <span className="hint">输出 1280 × 720 JPEG</span>
        <button type="button" className="btn primary" disabled={busy || !loaded} onClick={() => void save()}>
          {busy ? '正在保存…' : '保存封面'}
        </button>
      </div>
    </div>
  );
}
