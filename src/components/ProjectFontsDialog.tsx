import { useEffect, useState } from 'react';
import { DialogShell } from './Dialogs';
import { getRemoteBackend, isRemoteMode } from '../services/service';
import type { RemoteProjectFont } from '../services/remote/remoteBackend';
import {
  FontZipUnsupportedError,
  mockFontZipImport,
  type FontZipImportResult,
} from '../services/fontImport';
import { useEditorStore } from '../store/editorStore';
import { useUiStore } from '../store/uiStore';

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

function isZipFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return (
    name.endsWith('.zip') ||
    file.type === 'application/zip' ||
    file.type === 'application/x-zip-compressed'
  );
}

function ZipImportResultView({ result }: { result: FontZipImportResult }) {
  return (
    <div className="zip-result" data-testid="font-zip-result">
      <p>
        <strong>ZIP 导入结果</strong> · 共 {result.totalEntries} 个条目，识别字体{' '}
        {result.fontEntries} 个 · 成功 {result.imported.length} · 跳过{' '}
        {result.skipped.length} · 失败 {result.errors.length}
      </p>
      {result.source === 'mock-demo' && (
        <p className="hint warn" data-testid="font-zip-mock-banner">
          mock 演示：仅解析了 ZIP 目录结构，未真实解压或上传；remote
          模式由后端递归解压并逐个校验。
        </p>
      )}
      {result.imported.length > 0 && (
        <ul className="zip-list zip-ok">
          {result.imported.map((font) => (
            <li key={font.id}>✓ {font.originalName}</li>
          ))}
        </ul>
      )}
      {result.skipped.length > 0 && (
        <ul className="zip-list zip-skip">
          {result.skipped.map((entry) => (
            <li key={entry.name}>
              − {entry.name}：{entry.reason}
            </li>
          ))}
        </ul>
      )}
      {result.errors.length > 0 && (
        <ul className="zip-list zip-err">
          {result.errors.map((entry) => (
            <li key={entry.name}>
              ✗ {entry.name}：{entry.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ProjectFontsDialog() {
  const closeDialog = useUiStore((state) => state.closeDialog);
  const bumpFontRevision = useEditorStore((state) => state.bumpFontRevision);
  const toast = useEditorStore((state) => state.toast);
  const [fonts, setFonts] = useState<RemoteProjectFont[]>([]);
  const [canEdit, setCanEdit] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [zipProgress, setZipProgress] = useState<number | null>(null);
  const [zipResult, setZipResult] = useState<FontZipImportResult | null>(null);
  const remote = isRemoteMode();
  const projectId = remote ? getRemoteBackend().currentProjectId() : null;

  const reload = async () => {
    if (!remote) return;
    const list = await getRemoteBackend().listProjectFonts();
    setFonts(list);
  };

  useEffect(() => {
    if (!remote) return;
    void Promise.all([getRemoteBackend().projectRole(), getRemoteBackend().listProjectFonts()])
      .then(([role, list]) => {
        setCanEdit(role === 'owner' || role === 'editor');
        setFonts(list);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : '字体加载失败'));
  }, [remote]);

  const upload = () => {
    if (!file) return;
    setBusy(true);
    setError('');
    setZipResult(null);
    if (isZipFile(file)) {
      // ZIP 递归导入：remote 由后端解压；mock 仅演示目录解析
      const run = remote
        ? getRemoteBackend().importProjectFontsZip(file, setZipProgress)
        : mockFontZipImport(file);
      void run
        .then(async (result) => {
          setZipResult(result);
          setFile(null);
          if (remote) {
            await reload();
            bumpFontRevision();
            toast('success', `ZIP 导入完成：成功 ${result.imported.length} 个字体`);
          }
        })
        .catch((err: unknown) => {
          if (err instanceof FontZipUnsupportedError) {
            setError(
              '后端尚未提供 ZIP 递归导入接口（POST /fonts/import-zip）。' +
                '可先解压后逐个上传单字体；接口契约见 docs/FRONTEND_BACKEND_HANDOFF.md。',
            );
          } else {
            setError(err instanceof Error ? err.message : 'ZIP 导入失败');
          }
        })
        .finally(() => {
          setBusy(false);
          setZipProgress(null);
        });
      return;
    }
    if (!remote) {
      setError('mock 演示模式仅支持 ZIP 目录解析演示；单字体上传需要 remote 后端。');
      setBusy(false);
      return;
    }
    void getRemoteBackend()
      .uploadProjectFont(file)
      .then(async (font) => {
        setFile(null);
        await reload();
        bumpFontRevision();
        toast('success', `字体「${font.originalName}」已上传并刷新预览`);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : '上传失败'))
      .finally(() => setBusy(false));
  };

  return (
    <DialogShell title="项目字体" wide>
      <div className="dialog-body">
        <p className="hint">
          自定义字体按项目隔离存放在 `DATA_DIR/fonts/&lt;projectId&gt;/`，不会写入全局字体目录。
          JASSUB 仅加载当前项目的自定义字体与合法 ASS 内嵌字体。字体文件**不会嵌入导出的 ASS**；
          请随项目数据目录一起备份、迁移和下载。
        </p>
        <p className="hint">
          支持 TTF/OTF/WOFF/WOFF2 单字体，或包含字体的 .zip 压缩包（服务端递归遍历任意子目录，
          逐个校验并返回成功/跳过/错误明细）；TTC/OTC 集合字体当前预览链不能可靠选择字形，
          会被明确拒绝。family/subfamily 从字体 name 表解析，ASS Style/`\fn` 需使用对应 family。
        </p>
        {!remote && (
          <p className="hint warn">
            mock 演示模式：可选择 .zip 体验递归导入流程（仅解析目录，不上传）；单字体上传需
            remote 后端。
          </p>
        )}
        {error && <p className="hint warn">{error}</p>}
        <div className="font-table" data-testid="project-fonts">
          {fonts.length === 0 ? (
            <p className="hint">尚未上传项目字体。</p>
          ) : (
            fonts.map((font) => (
              <div className="font-row" key={font.id}>
                <div className="font-main">
                  <strong>{font.originalName}</strong>
                  <span className="hint">
                    {font.family ?? '（无 family）'}
                    {font.subfamily ? ` / ${font.subfamily}` : ''} · {font.format.toUpperCase()} ·{' '}
                    {sizeText(font.size)} · {font.uploadedByName}
                  </span>
                  <span className="hint mono">sha256 {font.sha256.slice(0, 16)}…</span>
                </div>
                {projectId && (
                  <a
                    className="btn"
                    href={`/api/projects/${projectId}/fonts/${font.id}`}
                    download={`font.${font.format}`}
                  >
                    下载
                  </a>
                )}
                {canEdit && (
                  <button
                    className="btn"
                    disabled={busy}
                    onClick={() => {
                      if (!window.confirm(`删除项目字体「${font.originalName}」？`)) return;
                      setBusy(true);
                      setError('');
                      void getRemoteBackend()
                        .deleteProjectFont(font.id)
                        .then(async () => {
                          await reload();
                          bumpFontRevision();
                          toast('success', '字体已删除，预览将回退到剩余/默认字体');
                        })
                        .catch((err: unknown) =>
                          setError(err instanceof Error ? err.message : '删除失败'),
                        )
                        .finally(() => setBusy(false));
                    }}
                  >
                    删除
                  </button>
                )}
              </div>
            ))
          )}
        </div>
        {(canEdit || !remote) && (
          <div className="form-row font-upload-row">
            <label>上传字体 / ZIP</label>
            <input
              type="file"
              accept=".ttf,.otf,.woff,.woff2,.zip,font/ttf,font/otf,font/woff,font/woff2,application/zip"
              data-testid="font-file-input"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                setZipResult(null);
              }}
            />
            <button
              className="btn primary"
              disabled={busy || !file}
              data-testid="font-upload-button"
              onClick={upload}
            >
              {busy
                ? zipProgress !== null
                  ? `上传中 ${Math.round(zipProgress * 100)}%`
                  : '处理中…'
                : file && isZipFile(file)
                  ? '导入 ZIP'
                  : '上传并刷新预览'}
            </button>
          </div>
        )}
        {zipProgress !== null && (
          <div
            className="progress-track"
            role="progressbar"
            aria-valuenow={Math.round(zipProgress * 100)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="progress-fill" style={{ width: `${Math.round(zipProgress * 100)}%` }} />
          </div>
        )}
        {zipResult && <ZipImportResultView result={zipResult} />}
        {remote && !canEdit && fonts.length > 0 && (
          <p className="hint">当前账号为 viewer，可下载字体用于预览，但不能上传或删除。</p>
        )}
      </div>
      <div className="dialog-footer">
        <button className="btn" onClick={closeDialog}>
          关闭
        </button>
      </div>
    </DialogShell>
  );
}
