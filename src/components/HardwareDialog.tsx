/**
 * 转码硬件后端设置：探测状态（已探测/可用/不可用/实际使用/低功耗）、
 * 后端与 QSV low_power 配置、三家 Docker GPU 配置指导。
 *
 * remote 模式调用 GET /api/transcoder/hardware 等真实接口；后端未实现时
 * 明确显示“后端尚未提供探测数据”，绝不伪造本机可用性。mock 模式展示
 * 明确标注的演示数据。
 */
import { useCallback, useEffect, useState } from 'react';
import { DialogShell } from './Dialogs';
import { GpuGuide } from './GpuGuide';
import { getRemoteBackend, isRemoteMode } from '../services/service';
import {
  getMockHardwareStatus,
  HARDWARE_BACKEND_LABELS,
  HARDWARE_BACKEND_ORDER,
  HardwareUnsupportedError,
  type HardwareBackendStatus,
  type HardwareSettingsInput,
  type HardwareStatus,
} from '../services/hardware';
import { useEditorStore } from '../store/editorStore';
import { useUiStore } from '../store/uiStore';

function StatusBadge({ backend }: { backend: HardwareBackendStatus }) {
  if (!backend.probed || backend.available === null) {
    return <span className="hw-badge hw-unknown">未探测</span>;
  }
  return backend.available ? (
    <span className="hw-badge hw-ok">可用</span>
  ) : (
    <span className="hw-badge hw-fail">不可用</span>
  );
}

export function HardwarePanel() {
  const toast = useEditorStore((s) => s.toast);
  const media = useEditorStore((s) => s.media);
  const remote = isRemoteMode();
  const [status, setStatus] = useState<HardwareStatus | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState('');
  const [admin, setAdmin] = useState(false);
  const [form, setForm] = useState<HardwareSettingsInput>({
    backend: 'auto',
    qsvLowPower: 'auto',
  });
  const [busy, setBusy] = useState(false);

  const applyStatus = useCallback((next: HardwareStatus) => {
    setStatus(next);
    setForm({ backend: next.configuredBackend, qsvLowPower: next.configuredQsvLowPower });
  }, []);

  useEffect(() => {
    if (!remote) {
      applyStatus(getMockHardwareStatus());
      return;
    }
    let cancelled = false;
    void getRemoteBackend()
      .me()
      .then((user) => {
        if (!cancelled) setAdmin(!!user?.isAdmin);
        return getRemoteBackend().getHardwareStatus();
      })
      .then((next) => {
        if (!cancelled) applyStatus(next);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof HardwareUnsupportedError) {
          setUnsupported(true);
        } else {
          setError(err instanceof Error ? err.message : '硬件状态加载失败');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [remote, applyStatus]);

  const probe = () => {
    setBusy(true);
    setError('');
    void getRemoteBackend()
      .probeHardware()
      .then((next) => {
        applyStatus(next);
        toast('success', '已完成真实编码探测');
      })
      .catch((err: unknown) => {
        if (err instanceof HardwareUnsupportedError) setUnsupported(true);
        else setError(err instanceof Error ? err.message : '探测失败');
      })
      .finally(() => setBusy(false));
  };

  const save = () => {
    setBusy(true);
    setError('');
    void getRemoteBackend()
      .updateHardwareSettings(form)
      .then((next) => {
        applyStatus(next);
        toast('success', '硬件后端设置已保存');
      })
      .catch((err: unknown) => {
        if (err instanceof HardwareUnsupportedError) setUnsupported(true);
        else setError(err instanceof Error ? err.message : '保存失败');
      })
      .finally(() => setBusy(false));
  };

  const backendByKind = new Map(status?.backends.map((b) => [b.backend, b]) ?? []);
  const lastUsed = status?.lastUsed ?? null;
  const mediaBackend =
    media && media.state !== 'none' && media.backend !== 'none' ? media.backend : null;

  return (
    <div className="hardware-panel">
        {!remote && (
          <p className="hint warn" data-testid="hardware-mock-banner">
            以下为 mock 演示数据，不代表本机真实探测结果；remote 模式连接后端后展示真实状态。
          </p>
        )}
        {unsupported && (
          <div className="hw-unsupported" data-testid="hardware-unsupported">
            <strong>后端尚未提供探测数据。</strong>
            <p className="hint">
              当前 Rust 服务还没有 <code>GET /api/transcoder/hardware</code> 等硬件探测接口，
              前端不会伪造本机可用性。接口契约见 <code>docs/FRONTEND_BACKEND_HANDOFF.md</code>
              ；部署层面的 GPU 配置可先按下方指导完成。
            </p>
          </div>
        )}
        {error && <p className="hint warn">{error}</p>}

        {status && (
          <>
            <section className="hw-section">
              <h3>后端状态</h3>
              <p className="hint">
                配置：<code>{status.configuredBackend}</code> · QSV low_power：
                <code>{status.configuredQsvLowPower}</code>
                {status.probedAt
                  ? ` · 探测于 ${new Date(status.probedAt).toLocaleString('zh-CN', { hour12: false })}`
                  : ' · 尚未探测'}
              </p>
              <div className="hw-grid">
                {HARDWARE_BACKEND_ORDER.map((kind) => {
                  const backend = backendByKind.get(kind);
                  const isLastUsed =
                    lastUsed?.backend === kind || mediaBackend === kind;
                  const lowPowerActive =
                    kind === 'qsv' &&
                    (lastUsed?.backend === 'qsv'
                      ? lastUsed.lowPower
                      : mediaBackend === 'qsv'
                        ? media?.qsvLowPowerUsed === true
                        : backend?.lowPower === true);
                  return (
                    <div className="hw-card" key={kind} data-testid={`hw-card-${kind}`}>
                      <div className="hw-card-head">
                        <strong>{HARDWARE_BACKEND_LABELS[kind]}</strong>
                        {backend ? (
                          <StatusBadge backend={backend} />
                        ) : (
                          <span className="hw-badge hw-unknown">无数据</span>
                        )}
                      </div>
                      <div className="hw-card-meta">
                        <code>{backend?.encoder ?? '—'}</code>
                        {isLastUsed && <span className="hw-badge hw-used">实际使用</span>}
                        {kind === 'qsv' && (
                          <span
                            className={`hw-badge ${lowPowerActive ? 'hw-lp-on' : 'hw-lp-off'}`}
                            title="QSV low_power 低功耗编码"
                          >
                            {lowPowerActive ? '低功耗' : '普通功耗'}
                          </span>
                        )}
                      </div>
                      {backend?.detail && <p className="hint">{backend.detail}</p>}
                    </div>
                  );
                })}
              </div>
            </section>

            <section className="hw-section">
              <h3>后端选择</h3>
              <div className="hw-settings">
                <label>
                  转码后端
                  <select
                    value={form.backend}
                    disabled={!remote || !admin || busy}
                    data-testid="hardware-backend-select"
                    onChange={(event) =>
                      setForm((current) => ({
                        ...current,
                        backend: event.target.value as HardwareSettingsInput['backend'],
                      }))
                    }
                  >
                    <option value="auto">auto（真实探测后自动选择）</option>
                    <option value="nvenc">nvenc（NVIDIA，失败即报错）</option>
                    <option value="qsv">qsv（Intel，失败即报错）</option>
                    <option value="vaapi">vaapi（AMD/Intel，失败即报错）</option>
                    <option value="cpu">cpu（libx264）</option>
                  </select>
                </label>
                <label>
                  QSV low_power
                  <select
                    value={form.qsvLowPower}
                    disabled={!remote || !admin || busy}
                    onChange={(event) =>
                      setForm((current) => ({
                        ...current,
                        qsvLowPower: event.target
                          .value as HardwareSettingsInput['qsvLowPower'],
                      }))
                    }
                  >
                    <option value="auto">auto（先探测，失败回退普通 QSV）</option>
                    <option value="on">on（必须支持，否则任务失败）</option>
                    <option value="off">off（禁用）</option>
                  </select>
                </label>
                {remote && admin && (
                  <div className="hw-actions">
                    <button className="btn" disabled={busy} onClick={probe}>
                      重新探测
                    </button>
                    <button className="btn primary" disabled={busy} onClick={save}>
                      保存设置
                    </button>
                  </div>
                )}
              </div>
              {remote && !admin && (
                <p className="hint">当前账号非管理员，仅可查看；修改需管理员权限。</p>
              )}
              {!remote && (
                <p className="hint">演示模式下的选择不会保存；remote 模式由管理员修改。</p>
              )}
            </section>
          </>
        )}

        <section className="hw-section">
          <h3>Docker GPU 配置指导</h3>
          <p className="hint">
            容器内使用的 FFmpeg 已包含 NVIDIA/Intel/AMD 三家硬件编码支持（预编译，随镜像分发）；
            宿主只需按下面对应厂商的步骤准备驱动与设备透传。
          </p>
          <GpuGuide />
        </section>
    </div>
  );
}

export function HardwareDialog() {
  const closeDialog = useUiStore((s) => s.closeDialog);
  return (
    <DialogShell title="转码硬件后端" xl testId="hardware-dialog">
      <div className="dialog-body">
        <HardwarePanel />
      </div>
      <div className="dialog-footer">
        <button className="btn primary" onClick={closeDialog}>
          关闭
        </button>
      </div>
    </DialogShell>
  );
}
