/**
 * 项目安全与审计后台：owner/管理员开关水印与审计、筛选/分页/导出审计、
 * 上传截图解码，以及按保留期清理旧记录。editor/viewer 只看到只读说明。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { DialogShell } from './Dialogs';
import { getRemoteBackend, isRemoteMode } from '../services/service';
import { useEditorStore } from '../store/editorStore';
import { useUiStore } from '../store/uiStore';
import type { AuditEntry, AuditFilters, DecodedWatermark } from '../types';

function formatTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(ms);
  }
}

function localInputToMs(value: string): number | undefined {
  if (!value) return undefined;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function ProjectSecurityDialog() {
  const closeDialog = useUiStore((state) => state.closeDialog);
  const meta = useEditorStore((state) => state.meta);
  const setMetaFlags = useEditorStore((state) => state.setMetaFlags);
  const toast = useEditorStore((state) => state.toast);
  const remoteMode = isRemoteMode();
  const remote = getRemoteBackend();

  const [role, setRole] = useState<'owner' | 'editor' | 'viewer' | null>(null);
  const [watermark, setWatermark] = useState(meta?.watermarkEnabled ?? false);
  const [audit, setAudit] = useState(meta?.auditEnabled ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const [action, setAction] = useState('');
  const [userId, setUserId] = useState('');
  const [fromText, setFromText] = useState('');
  const [toText, setToText] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize] = useState(50);
  const [total, setTotal] = useState(0);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [auditBusy, setAuditBusy] = useState(false);

  const [screenshot, setScreenshot] = useState<File | null>(null);
  const [decoded, setDecoded] = useState<DecodedWatermark | null>(null);
  const [decodeBusy, setDecodeBusy] = useState(false);

  const isOwner = role === 'owner';
  const filters = useMemo<AuditFilters>(
    () => ({
      userId: userId.trim() || undefined,
      action: action.trim() || undefined,
      from: localInputToMs(fromText),
      to: localInputToMs(toText),
      page,
      pageSize,
    }),
    [action, userId, fromText, toText, page, pageSize],
  );

  const loadAudit = useCallback(
    async (targetPage = page) => {
      if (!remoteMode) return;
      setAuditBusy(true);
      setError('');
      try {
        const result = await remote.listAudit({ ...filters, page: targetPage });
        setEntries(result.items);
        setTotal(result.total);
        setPage(result.page);
      } catch (err) {
        setError(err instanceof Error ? err.message : '加载审计记录失败');
      } finally {
        setAuditBusy(false);
      }
    },
    [filters, page, remote, remoteMode],
  );

  useEffect(() => {
    if (!remoteMode) return;
    void remote
      .projectRole()
      .then((value) => setRole(value))
      .catch(() => setRole(null));
  }, [remote, remoteMode]);

  useEffect(() => {
    if (!isOwner) return;
    void loadAudit(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwner]);

  useEffect(() => {
    setWatermark(meta?.watermarkEnabled ?? false);
    setAudit(meta?.auditEnabled ?? false);
  }, [meta?.watermarkEnabled, meta?.auditEnabled]);

  const saveSettings = () => {
    if (!isOwner) return;
    setSaving(true);
    setError('');
    void remote
      .updateProjectSettings({ watermarkEnabled: watermark, auditEnabled: audit })
      .then((next) => {
        setWatermark(next.watermarkEnabled);
        setAudit(next.auditEnabled);
        setMetaFlags({
          watermarkEnabled: next.watermarkEnabled,
          auditEnabled: next.auditEnabled,
        });
        toast('success', '项目安全设置已保存');
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : '保存失败'))
      .finally(() => setSaving(false));
  };

  const downloadCsv = () => {
    setAuditBusy(true);
    void remote
      .downloadAuditCsv(filters)
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'subweb-audit.csv';
        anchor.click();
        URL.revokeObjectURL(url);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : '导出失败'))
      .finally(() => setAuditBusy(false));
  };

  const purge = () => {
    if (!isOwner) return;
    if (!window.confirm('删除早于项目保留期的审计记录？此操作不可撤销。')) return;
    setAuditBusy(true);
    void remote
      .purgeAudit()
      .then((deleted) => {
        toast('success', `已清理 ${deleted} 条过期审计记录`);
        return loadAudit(1);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : '清理失败'))
      .finally(() => setAuditBusy(false));
  };

  const decode = () => {
    if (!screenshot || !isOwner) return;
    setDecodeBusy(true);
    setError('');
    setDecoded(null);
    void remote
      .decodeWatermark(screenshot)
      .then((result) => {
        setDecoded(result);
        toast(
          result.success ? 'success' : 'info',
          result.success
            ? `已还原水印：${result.userName ?? result.userId ?? '未知用户'}`
            : '截图中未检测到有效隐写水印',
        );
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : '截图解码失败'))
      .finally(() => setDecodeBusy(false));
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <DialogShell title="项目安全与审计" wide>
      <div className="dialog-body">
        {!remoteMode && (
          <p className="hint warn">
            水印与审计仅在后端模式（remote）可用；mock 演示不会签发 token 或写入审计。
          </p>
        )}
        <h3>访问控制与取证水印</h3>
        <p className="hint">
          水印包含当前用户、项目、会话与签发时间的可见文字，并在整视口绘制低色差像素码字。
          它用于截图溯源与威慑，**不能阻止录屏、拍照或裁剪**，也不是 DRM。
        </p>
        <label className="check-row">
          <input
            type="checkbox"
            checked={watermark}
            disabled={!remoteMode || !isOwner || saving}
            onChange={(event) => setWatermark(event.target.checked)}
          />
          启用可见 + 隐写水印（owner/管理员可改）
        </label>
        <label className="check-row">
          <input
            type="checkbox"
            checked={audit}
            disabled={!remoteMode || !isOwner || saving}
            onChange={(event) => setAudit(event.target.checked)}
          />
          启用项目访问审计（owner/管理员可改）
        </label>
        <p className="hint">
          当前角色：{role ?? '加载中…'}
          {role === 'editor' || role === 'viewer'
            ? '。editor/viewer 可查看水印与审计结果，但不能修改开关。'
            : ''}
        </p>
        {isOwner && (
          <div className="form-row">
            <button className="btn primary" disabled={saving} onClick={saveSettings}>
              {saving ? '保存中…' : '保存安全设置'}
            </button>
          </div>
        )}
        {!remoteMode && <p className="hint">切换到 remote 后端后可配置。</p>}
        {error && <p className="hint warn">{error}</p>}

        {isOwner && (
          <>
            <h3>截图取证解码</h3>
            <p className="hint">
              上传 PNG/JPEG 截图（含浏览器截图、缩放或偏移），服务端会在当前项目的 token
              索引中搜索码字、校验 CRC，并返回用户、会话、签发/过期时间与置信度。
            </p>
            <div className="form-row">
              <label>截图文件</label>
              <input
                type="file"
                accept="image/png,image/jpeg"
                onChange={(event) => setScreenshot(event.target.files?.[0] ?? null)}
              />
              <button
                className="btn primary"
                disabled={decodeBusy || !screenshot}
                onClick={decode}
              >
                {decodeBusy ? '解码中…' : '解码水印'}
              </button>
            </div>
            {decoded && (
              <div className="security-result" data-testid="watermark-decode-result">
                <p>
                  <strong>{decoded.success ? '检测成功' : '未检测到有效水印'}</strong>
                  {' · '}置信度 {(decoded.confidence * 100).toFixed(0)}% · 相关度{' '}
                  {decoded.correlation.toFixed(3)}
                </p>
                <p>
                  项目：{decoded.projectId} · 用户：{decoded.userName ?? '—'}（
                  {decoded.userId ?? '—'}）· 会话：{decoded.sessionShort ?? '—'}
                </p>
                <p>
                  签发：{formatTime(decoded.issuedAt)} · 过期：{formatTime(decoded.expiresAt)}
                  {decoded.expired ? ' · 已过期' : ''}
                </p>
                <p className="mono">图片 SHA-256：{decoded.imageSha256}</p>
                {decoded.diagnostics.length > 0 && (
                  <ul className="hint">
                    {decoded.diagnostics.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <h3>审计记录</h3>
            <div className="form-row">
              <label>用户 ID</label>
              <input value={userId} onChange={(event) => setUserId(event.target.value)} />
              <label>动作</label>
              <input
                value={action}
                placeholder="playback.start / export.ass"
                onChange={(event) => setAction(event.target.value)}
              />
            </div>
            <div className="form-row">
              <label>开始时间</label>
              <input
                type="datetime-local"
                value={fromText}
                onChange={(event) => setFromText(event.target.value)}
              />
              <label>结束时间</label>
              <input
                type="datetime-local"
                value={toText}
                onChange={(event) => setToText(event.target.value)}
              />
              <button
                className="btn"
                disabled={auditBusy}
                onClick={() => {
                  setPage(1);
                  void loadAudit(1);
                }}
              >
                查询
              </button>
              <button className="btn" disabled={auditBusy} onClick={downloadCsv}>
                导出 CSV
              </button>
              <button className="btn" disabled={auditBusy} onClick={purge}>
                清理过期记录
              </button>
            </div>
            <p className="hint">
              共 {total} 条 · 第 {page}/{totalPages} 页 · 审计保留期由服务端
              AUDIT_RETENTION_DAYS 控制。
            </p>
            <div className="audit-table" data-testid="project-audit">
              <table className="preview-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>用户</th>
                    <th>动作</th>
                    <th>目标</th>
                    <th>结果</th>
                    <th>IP</th>
                    <th>详情</th>
                  </tr>
                </thead>
                <tbody>
                  {entries.length === 0 ? (
                    <tr>
                      <td colSpan={7}>没有符合条件的审计记录。</td>
                    </tr>
                  ) : (
                    entries.map((entry) => (
                      <tr key={entry.id}>
                        <td>{formatTime(entry.createdAt)}</td>
                        <td>
                          {entry.userName}
                          <div className="hint mono">{entry.userId}</div>
                        </td>
                        <td className="mono">{entry.action}</td>
                        <td>
                          {entry.targetType}
                          {entry.targetId ? `:${entry.targetId}` : ''}
                        </td>
                        <td>{entry.result}</td>
                        <td className="mono">{entry.ip}</td>
                        <td>
                          <button
                            className="btn"
                            onClick={() =>
                              setExpanded(expanded === entry.id ? null : entry.id)
                            }
                          >
                            查看
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            {expanded && (
              <pre className="audit-detail">
                {JSON.stringify(entries.find((entry) => entry.id === expanded), null, 2)}
              </pre>
            )}
            <div className="form-row">
              <button
                className="btn"
                disabled={auditBusy || page <= 1}
                onClick={() => void loadAudit(page - 1)}
              >
                上一页
              </button>
              <button
                className="btn"
                disabled={auditBusy || page >= totalPages}
                onClick={() => void loadAudit(page + 1)}
              >
                下一页
              </button>
              <button className="btn" disabled={auditBusy} onClick={() => void loadAudit(page)}>
                刷新
              </button>
            </div>
          </>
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
