/**
 * 媒体与转码档位 + 项目存储：
 * - 项目存储后端（服务端本地 / 对象存储）展示与 owner 切换；切换只影响之后
 *   上传的媒体，已有媒体迁移需后端任务，绝不假装即时迁移；
 * - 对象存储项目走浏览器分片直传（预签名 URL，密钥不出服务端），带进度、
 *   取消与失败重试；remote 未实现时明确提示，不上传到错误端点；
 * - mock 演示完整直传状态机并明确标注“演示直传，未连接 S3”。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { DialogShell } from './Dialogs';
import { getEditorService, getRemoteBackend, isRemoteMode } from '../services/service';
import type { RemoteTranscodeProfile } from '../services/remote/remoteBackend';
import type { MediaVersion } from '../types';
import {
  StorageUnsupportedError,
  type ProjectStorageBackend,
  type ProjectStorageInfo,
} from '../services/storage';
import {
  createMockFetch,
  createMockSigner,
  DirectMultipartUploader,
  type UploadState,
} from '../services/directUpload';
import { useEditorStore } from '../store/editorStore';
import { useUiStore } from '../store/uiStore';
import { isMediaProcessing, mediaProgressText, mediaStageLabel } from '../utils/media';

function bandwidthText(profile: RemoteTranscodeProfile | undefined): string {
  if (!profile) return '';
  const estimate = profile.bandwidth;
  return `最高单路 ${estimate.singleOverheadMbps.toFixed(2)} Mbps（含 5% 协议开销）· 建议 ≤${estimate.audienceMax} 人 · 估算总上传 ${estimate.estimatedTotalMbps.toFixed(2)} Mbps`;
}

const MOCK_PROJECT_STORAGE_KEY = 'subweb-demo-project-storage';

function mockProjectStorage(): ProjectStorageInfo {
  let backend: ProjectStorageBackend = 'local';
  try {
    backend = localStorage.getItem(MOCK_PROJECT_STORAGE_KEY) === 'object' ? 'object' : 'local';
  } catch {
    /* ignore */
  }
  return { backend, objectStorageAllowed: true, existingMediaCount: null, source: 'mock-demo' };
}

function formatVersionTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(ms);
  }
}

function versionSpec(version: MediaVersion): string {
  const resolution = version.width > 0 && version.height > 0 ? `${version.width}×${version.height}` : '—';
  const duration = version.durationMs > 0 ? `${(version.durationMs / 1000).toFixed(1)}s` : '—';
  return `${resolution} · ${duration} · ${version.profileName || '默认档位'} · ${version.backend}`;
}

function localUploadState(
  file: File,
  loaded: number,
  phase: UploadState['phase'] = 'uploading',
): UploadState {
  return {
    phase,
    progress: file.size > 0 ? loaded / file.size : 0,
    uploadedBytes: loaded,
    totalBytes: file.size,
    partsDone: 0,
    partsTotal: 1,
    retries: 0,
    error: null,
  };
}

export function MediaDialog() {
  const closeDialog = useUiStore((state) => state.closeDialog);
  const media = useEditorStore((state) => state.media);
  const attachMedia = useEditorStore((state) => state.attachMedia);
  const retranscodeMedia = useEditorStore((state) => state.retranscodeMedia);
  const cancelMedia = useEditorStore((state) => state.cancelMedia);
  const toast = useEditorStore((state) => state.toast);
  const [profiles, setProfiles] = useState<RemoteTranscodeProfile[]>([]);
  const [selected, setSelected] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [role, setRole] = useState<'owner' | 'editor' | 'viewer' | null>(null);
  const [storage, setStorage] = useState<ProjectStorageInfo | null>(null);
  const [storageUnsupported, setStorageUnsupported] = useState(false);
  const [uploadState, setUploadState] = useState<UploadState | null>(null);
  const [versions, setVersions] = useState<MediaVersion[]>([]);
  const [versionsError, setVersionsError] = useState('');
  const [versionBusy, setVersionBusy] = useState<string | null>(null);
  const uploaderRef = useRef<DirectMultipartUploader | null>(null);
  const remote = isRemoteMode();

  const loadVersions = useCallback(async () => {
    const editor = getEditorService();
    if (!editor.listMediaVersions) {
      setVersions([]);
      return;
    }
    setVersions(await editor.listMediaVersions());
  }, []);

  useEffect(() => {
    void loadVersions().catch((err: unknown) =>
      setVersionsError(err instanceof Error ? err.message : '媒体版本加载失败'),
    );
  }, [loadVersions]);

  useEffect(() => {
    if (!remote) {
      setStorage(mockProjectStorage());
      setRole('owner');
      return;
    }
    void getRemoteBackend()
      .listProfiles()
      .then((list) => {
        setProfiles(list);
        setSelected(list.find((profile) => profile.enabled)?.id ?? list[0]?.id ?? '');
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : '档位加载失败'));
    void getRemoteBackend()
      .projectRole()
      .then((value) => setRole(value))
      .catch(() => setRole(null));
    void getRemoteBackend()
      .getProjectStorage()
      .then((info) => setStorage(info))
      .catch((err: unknown) => {
        if (err instanceof StorageUnsupportedError) setStorageUnsupported(true);
      });
  }, [remote]);

  useEffect(() => {
    if (!remote) return;
    const timer = window.setTimeout(() => {
      void loadVersions().catch(() => {
        /* the primary load surface already reports errors */
      });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [remote, media?.assetId, media?.state, loadVersions]);

  // 关闭对话框/切换项目时取消进行中的直传
  useEffect(
    () => () => {
      void uploaderRef.current?.cancel();
    },
    [],
  );

  const isOwner = role === 'owner';
  const objectBackend = storage?.backend === 'object';

  const switchStorage = (backend: ProjectStorageBackend) => {
    if (!storage || backend === storage.backend) return;
    if (!remote) {
      try {
        localStorage.setItem(MOCK_PROJECT_STORAGE_KEY, backend);
      } catch {
        /* ignore */
      }
      setStorage({ ...storage, backend });
      toast('success', `项目存储已切换为${backend === 'object' ? '对象存储' : '服务端本地'}（mock 演示）`);
      return;
    }
    setBusy(true);
    setError('');
    void getRemoteBackend()
      .setProjectStorage(backend)
      .then((info) => {
        setStorage(info);
        toast('success', '项目存储后端已切换（只影响之后上传的媒体）');
      })
      .catch((err: unknown) => {
        if (err instanceof StorageUnsupportedError) setStorageUnsupported(true);
        else setError(err instanceof Error ? err.message : '切换存储失败');
      })
      .finally(() => setBusy(false));
  };

  const directUpload = (target: File) => {
    setBusy(true);
    setError('');
    setUploadState(null);
    const signer = remote
      ? getRemoteBackend().createDirectUploadSigner()
      : createMockSigner();
    const uploader = new DirectMultipartUploader(signer, {
      concurrency: 3,
      maxRetries: 2,
      fetchImpl: remote ? undefined : createMockFetch(),
      onChange: setUploadState,
    });
    uploaderRef.current = uploader;
    void uploader
      .start(target)
      .then(async () => {
        if (!remote) {
          toast('success', '演示直传完成（未连接 S3，未上传真实文件）');
          return;
        }
        toast('success', '直传完成，服务端正在校验并排队转码');
        const status = await getRemoteBackend().refreshMediaStatus();
        useEditorStore.setState({ media: status });
        await loadVersions();
      })
      .catch((err: unknown) => {
        if (err instanceof StorageUnsupportedError) {
          setError(
            '后端尚未提供浏览器直传接口（multipart initiate/sign/complete），' +
              '未上传任何数据；接口契约见 docs/FRONTEND_BACKEND_HANDOFF.md。',
          );
        } else if (uploader.getState().phase !== 'aborted') {
          setError(err instanceof Error ? err.message : '直传失败');
        }
      })
      .finally(() => {
        setBusy(false);
        uploaderRef.current = null;
      });
  };

  const cancelUpload = () => {
    void uploaderRef.current?.cancel();
  };

  const canEditMedia = role === 'owner' || role === 'editor';

  const activateVersion = (version: MediaVersion) => {
    if (version.active || versionBusy || !canEditMedia || version.state !== 'ready') return;
    setVersionBusy(version.assetId);
    setVersionsError('');
    void useEditorStore
      .getState()
      .activateMediaVersion(version.assetId)
      .then(async () => {
        await loadVersions();
      })
      .catch((err: unknown) =>
        setVersionsError(err instanceof Error ? err.message : '切换媒体版本失败'),
      )
      .finally(() => setVersionBusy(null));
  };

  const deleteVersion = (version: MediaVersion) => {
    if (
      version.active ||
      versionBusy ||
      !canEditMedia ||
      isMediaProcessing(version.state) ||
      !window.confirm(`确定删除媒体版本「${version.originalName}」及其全部转码/频谱产物？此操作不可撤销。`)
    ) {
      return;
    }
    const editor = getEditorService();
    if (!editor.deleteMediaVersion) {
      setVersionsError('当前后端不支持删除媒体版本');
      return;
    }
    setVersionBusy(version.assetId);
    setVersionsError('');
    void editor
      .deleteMediaVersion(version.assetId)
      .then(async () => {
        const status = remote
          ? await getRemoteBackend().refreshMediaStatus()
          : getEditorService().getMediaStatus();
        useEditorStore.setState({ media: status });
        await loadVersions();
        toast('success', `已删除媒体版本「${version.originalName}」`);
      })
      .catch((err: unknown) =>
        setVersionsError(err instanceof Error ? err.message : '删除媒体版本失败'),
      )
      .finally(() => setVersionBusy(null));
  };

  const profile = profiles.find((item) => item.id === selected);
  const uploading =
    uploadState !== null &&
    ['initiating', 'uploading', 'completing'].includes(uploadState.phase);
  const cancellable = ['queued', 'probing', 'spectrum', 'transcoding'].includes(
    media?.state ?? 'none',
  );

  return (
    <DialogShell title="媒体、转码档位与存储" xl testId="media-dialog">
      <div className="dialog-body">
        {!remote && <p className="hint warn">mock 演示模式：转码为演示；对象存储直传为状态机演示，未连接 S3。</p>}
        <p className="hint" data-testid="media-processing-status">
          当前媒体：{mediaProgressText(media ?? null)}
          {media && media.state !== 'ready' && media.backend ? ` · 后端 ${media.backend}` : ''}
          {media?.renditions?.length ? ` · ${media.renditions.join('/')}` : ''}
        </p>

        <h3>媒体版本</h3>
        {versionsError && (
          <p className="hint warn" role="alert" data-testid="media-versions-error">
            {versionsError}
          </p>
        )}
        {!canEditMedia && (
          <p className="hint">只有项目 owner/editor 可以切换或删除版本；你可以查看全部版本。</p>
        )}
        <div className="media-version-list" data-testid="media-version-list">
          {versions.length === 0 ? (
            <p className="hint">暂无媒体版本。</p>
          ) : (
            versions.map((version) => {
              const processing = isMediaProcessing(version.state);
              const stateText = processing
                ? `${mediaStageLabel(version.state)} ${Math.round(version.progress * 100)}%`
                : mediaStageLabel(version.state);
              return (
                <div
                  key={version.assetId}
                  className={`media-version-row${version.active ? ' active' : ''}`}
                  data-testid={`media-version-${version.assetId}`}
                >
                  <div className="media-version-main">
                    <div className="media-version-title">
                      <strong>{version.originalName || '未命名媒体'}</strong>
                      {version.active && <span className="hw-badge hw-ok">当前</span>}
                      <span className={`hw-badge ${processing ? 'hw-unknown' : 'hw-used'}`}>
                        {stateText}
                      </span>
                      {version.error && <span className="hw-badge hw-fail">有错误</span>}
                    </div>
                    <div className="media-version-meta">
                      {formatVersionTime(version.createdAt)} · {versionSpec(version)}
                    </div>
                  </div>
                  <div className="media-version-actions">
                    <button
                      className="btn"
                      disabled={
                        version.active ||
                        processing ||
                        version.state !== 'ready' ||
                        !canEditMedia ||
                        versionBusy !== null
                      }
                      title={
                        version.active
                          ? '已是当前版本'
                          : version.state !== 'ready'
                            ? '只能切换到已就绪的版本'
                            : !canEditMedia
                              ? '需要项目 editor/owner 权限'
                              : '切换到此版本'
                      }
                      data-testid={`media-version-activate-${version.assetId}`}
                      onClick={() => activateVersion(version)}
                    >
                      {version.active ? '当前版本' : '切换'}
                    </button>
                    <button
                      className="btn danger"
                      disabled={
                        version.active ||
                        processing ||
                        !canEditMedia ||
                        versionBusy !== null
                      }
                      title={
                        version.active
                          ? '请先切换到其他版本'
                          : processing
                            ? '请先取消处理中的任务'
                            : !canEditMedia
                              ? '需要项目 editor/owner 权限'
                              : '删除此版本及其全部产物'
                      }
                      data-testid={`media-version-delete-${version.assetId}`}
                      onClick={() => deleteVersion(version)}
                    >
                      删除
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
        <p className="hint">
          切换版本只改变项目当前播放的媒体；旧版本仍保留磁盘产物，确认不再需要后可在上方删除。
          删除会清理该版本的源文件、HLS、PCM、频谱和关键帧，但不会影响其他版本。
        </p>

        <h3>项目存储</h3>
        {storageUnsupported && (
          <p className="hint warn" data-testid="storage-unsupported-hint">
            后端尚未提供项目存储设置接口；当前媒体保存在服务端本地（DATA_DIR）。
          </p>
        )}
        {storage && !storageUnsupported && (
          <div className="form-row storage-row" data-testid="project-storage-row">
            <label>存储后端</label>
            <select
              value={storage.backend}
              disabled={!isOwner || busy || !storage.objectStorageAllowed}
              data-testid="project-storage-select"
              onChange={(event) => switchStorage(event.target.value as ProjectStorageBackend)}
            >
              <option value="local">服务端本地存储（DATA_DIR）</option>
              <option value="object" disabled={!storage.objectStorageAllowed}>
                对象存储（浏览器直传{storage.objectStorageAllowed ? '' : '，全局未允许'}）
              </option>
            </select>
            {storage.source === 'mock-demo' && <span className="hw-badge hw-unknown">演示</span>}
          </div>
        )}
        <p className="hint">
          切换只影响之后上传的媒体；已有媒体迁移需要后端迁移任务，不会即时搬迁。
          对象存储项目由浏览器分片直传（预签名 URL），播放经私有签名 URL 或 CDN，
          不再占用 Rust 服务器上行带宽。仅项目 owner 可修改存储后端。
        </p>

        <h3>转码档位</h3>
        <div className="form-row">
          <label>转码档位</label>
          <select value={selected} onChange={(event) => setSelected(event.target.value)}>
            {profiles.map((item) => (
              <option key={item.id} value={item.id} disabled={!item.enabled}>
                {item.name}
                {item.enabled ? '' : '（已禁用）'}
              </option>
            ))}
          </select>
        </div>
        {profile && (
          <>
            <p className="hint">{profile.description}</p>
            <p className="hint">{bandwidthText(profile)}</p>
            {profile.bandwidth.warnings.map((warning) => (
              <p key={warning} className="hint warn">
                ⚠ {warning}
              </p>
            ))}
            <p className="hint">
              ABR 每个观众同一时刻只下载一个视频档 + 音频；估算不含其他网络业务，实际取决于并发与播放器行为。
            </p>
          </>
        )}

        <h3>上传</h3>
        <div className="form-row">
          <label>上传新视频</label>
          <input
            type="file"
            accept="video/*,.mkv,.mp4,.mov,.webm"
            data-testid="media-file-input"
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          />
        </div>
        {objectBackend && !remote && (
          <p className="hint warn" data-testid="direct-upload-demo-banner">
            演示直传：完整走 initiate → 预签名分片 → 并发 PUT → complete 状态机，未连接 S3。
          </p>
        )}
        {uploadState && (
          <div className="upload-status" data-testid="upload-status">
            <div
              className="progress-track"
              role="progressbar"
              aria-valuenow={Math.round(uploadState.progress * 100)}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className="progress-fill"
                style={{ width: `${Math.round(uploadState.progress * 100)}%` }}
              />
            </div>
            <p className="hint">
              {uploadState.phase === 'initiating' && '初始化直传…'}
              {uploadState.phase === 'uploading' &&
                (objectBackend
                  ? `分片 ${uploadState.partsDone}/${uploadState.partsTotal} · ${Math.round(uploadState.progress * 100)}%`
                  : `上传中 ${(uploadState.uploadedBytes / 1024 / 1024).toFixed(1)} / ${(uploadState.totalBytes / 1024 / 1024).toFixed(1)} MiB · ${Math.round(uploadState.progress * 100)}%`)}
              {uploadState.phase === 'completing' && '通知服务端校验并入队…'}
              {uploadState.phase === 'done' &&
                (objectBackend ? '直传完成' : '上传完成，后台转码中…')}
              {uploadState.phase === 'aborted' && '已取消（已通知服务端 abort）'}
              {uploadState.phase === 'failed' && `失败：${uploadState.error}`}
              {uploadState.retries > 0 ? ` · 重试 ${uploadState.retries} 次` : ''}
            </p>
            {uploading && objectBackend && (
              <button className="btn" data-testid="upload-cancel" onClick={cancelUpload}>
                取消上传
              </button>
            )}
          </div>
        )}
        {error && <p className="hint warn">{error}</p>}
      </div>
      <div className="dialog-footer">
        <button className="btn" onClick={closeDialog}>
          关闭
        </button>
        {remote && cancellable && (
          <button
            className="btn danger"
            data-testid="cancel-transcode"
            disabled={uploading}
            onClick={() => {
              void cancelMedia();
            }}
          >
            取消转码
          </button>
        )}
        {remote && (
          <button
            className="btn"
            disabled={busy || !media?.assetId || !selected}
            onClick={() => {
              setBusy(true);
              void retranscodeMedia(selected).finally(() => setBusy(false));
              closeDialog();
            }}
          >
            用所选档位重新转码
          </button>
        )}
        {objectBackend ? (
          <button
            className="btn primary"
            disabled={busy || !file || uploading}
            data-testid="direct-upload-button"
            onClick={() => {
              if (!file) return;
              directUpload(file);
            }}
          >
            {uploading ? '直传中…' : '浏览器直传到对象存储'}
          </button>
        ) : (
          remote && (
            <button
              className="btn primary"
              disabled={busy || !file || !selected}
              onClick={() => {
                if (!file) return;
                setBusy(true);
                setError('');
                setUploadState(localUploadState(file, 0, 'initiating'));
                void attachMedia(file, selected, (progress) => {
                  setUploadState(
                    localUploadState(
                      file,
                      progress.loaded,
                      progress.fraction >= 1 ? 'done' : 'uploading',
                    ),
                  );
                })
                  .then(() => loadVersions())
                  .catch(() => {
                    /* attachMedia reports its own error toast */
                  })
                  .finally(() => setBusy(false));
              }}
            >
              上传并转码
            </button>
          )
        )}
      </div>
    </DialogShell>
  );
}
