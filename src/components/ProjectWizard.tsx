/**
 * 项目创建/导入向导（前端流程 + mock 解析）。
 * 步骤：1 项目名 + ASS 来源与解析预览 → 2 中/外文默认样式映射 → 3 媒体（mock）。
 * 不假装上传成功：ASS 文本在浏览器内解析预览，媒体明确标注为演示媒体。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { DialogShell } from './Dialogs';
import { parseAssPreview } from '../utils/ass';
import { SAMPLE_ASS } from '../services/sampleAss';
import { getMockBackend } from '../services/mock/mockBackend';
import { getRemoteBackend, isRemoteMode } from '../services/service';
import { useUiStore } from '../store/uiStore';
import { useSessionStore } from '../store/sessionStore';
import type { FormEvent } from 'react';

export function ProjectWizard() {
  const closeDialog = useUiStore((s) => s.closeDialog);
  const [step, setStep] = useState(0);
  const [name, setName] = useState('新项目');
  const [assText, setAssText] = useState(SAMPLE_ASS);
  const [chineseStyle, setChineseStyle] = useState('');
  const [foreignStyle, setForeignStyle] = useState('');
  const [sameConfirmed, setSameConfirmed] = useState(false);
  const [mediaChoice, setMediaChoice] = useState<'demo' | 'later'>(isRemoteMode() ? 'later' : 'demo');
  const [watermarkEnabled, setWatermarkEnabled] = useState(false);
  const [auditEnabled, setAuditEnabled] = useState(false);
  const [storageAllowed, setStorageAllowed] = useState(false);
  const [storageBackend, setStorageBackend] = useState<'local' | 'object'>('local');
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const remote = isRemoteMode();

  const preview = useMemo(() => {
    try {
      return parseAssPreview(assText);
    } catch {
      return null;
    }
  }, [assText]);

  // 对象存储可用性（全局管理员开启后，创建者可选择；未实现接口时隐藏）
  useEffect(() => {
    if (remote) {
      void getRemoteBackend()
        .getStorageAvailability()
        .then((info) => setStorageAllowed(info.objectStorageAllowed))
        .catch(() => setStorageAllowed(false));
    } else {
      setStorageAllowed(true); // mock 演示
    }
  }, [remote]);

  const styles = preview?.styles.map((s) => s.name) ?? [];
  const effectiveChinese = chineseStyle || styles.find((s) => s === '中文') || styles[0] || '';
  const effectiveForeign = foreignStyle || styles.find((s) => s === '外文') || styles[0] || '';
  const sameStyle = effectiveChinese === effectiveForeign;

  const canNext =
    step === 0
      ? name.trim().length > 0 && !!preview && preview.lineCount > 0
      : step === 1
        ? !!effectiveChinese && !!effectiveForeign && (!sameStyle || sameConfirmed)
        : true;

  return (
    <DialogShell
      title={`新建项目（导入 ASS）— 步骤 ${step + 1}/3`}
      wide
      testId="project-wizard"
    >
      <div className="dialog-body">
          {step === 0 && (
            <>
              <div className="form-row">
                <label>项目名称</label>
                <input type="text" value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              <div className="form-row">
                <label>ASS 来源</label>
                <button className="btn" onClick={() => fileRef.current?.click()}>
                  选择本地 .ass 文件…
                </button>
                <button className="btn" onClick={() => setAssText(SAMPLE_ASS)}>
                  使用示例稿件
                </button>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".ass,.ssa,text/plain"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (!f) return;
                    const reader = new FileReader();
                    reader.onload = () => setAssText(String(reader.result ?? ''));
                    reader.readAsText(f);
                  }}
                />
              </div>
              <p className="hint">
                {remote
                  ? '创建项目时会将 ASS 上传到服务器重新解析并校验；本地预览仅用于选择样式。'
                  : '当前为纯前端 mock 环境，文件不会上传到服务器；解析在浏览器内完成。'}
              </p>
              {preview && (
                <>
                  <table className="preview-table">
                    <tbody>
                      <tr>
                        <th>标题</th>
                        <td>{preview.scriptInfo.Title ?? '（无）'}</td>
                        <th>行数</th>
                        <td>{preview.lineCount}</td>
                      </tr>
                      <tr>
                        <th>样式</th>
                        <td>{styles.join('、')}</td>
                        <th>说话人(Actor)</th>
                        <td>{preview.actors.join('、') || '（无）'}</td>
                      </tr>
                    </tbody>
                  </table>
                  {preview.warnings.map((w) => (
                    <p key={w} className="hint warn">
                      ⚠ {w}
                    </p>
                  ))}
                  <table className="preview-table">
                    <thead>
                      <tr>
                        <th>开始</th>
                        <th>结束</th>
                        <th>样式</th>
                        <th>Actor</th>
                        <th>文本（前 5 行预览）</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.dialogues.slice(0, 5).map((d, i) => (
                        <tr key={i}>
                          <td>{(d.startMs / 1000).toFixed(2)}s</td>
                          <td>{(d.endMs / 1000).toFixed(2)}s</td>
                          <td>{d.style}</td>
                          <td>{d.actor}</td>
                          <td>{d.text.slice(0, 40)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              )}
            </>
          )}
          {step === 1 && (
            <>
              <p className="hint">
                明确选择“中文默认样式”和“外文默认样式”（规划 2.3：不按名称或文字自动猜测）。
                Ctrl+Alt+C / Ctrl+Alt+F 复制空轴时将分别套用这两个样式。
              </p>
              <div className="form-row">
                <label>中文默认样式</label>
                <select value={effectiveChinese} onChange={(e) => setChineseStyle(e.target.value)}>
                  {styles.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-row">
                <label>外文默认样式</label>
                <select value={effectiveForeign} onChange={(e) => setForeignStyle(e.target.value)}>
                  {styles.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>
              {sameStyle && (
                <label className="hint warn" style={{ display: 'block', marginBottom: 8 }}>
                  <input
                    type="checkbox"
                    checked={sameConfirmed}
                    onChange={(e) => setSameConfirmed(e.target.checked)}
                  />{' '}
                  两种默认样式相同，我已确认
                </label>
              )}
            </>
          )}
          {step === 2 && (
            <>
              {storageAllowed && (
                <div className="form-row">
                  <label>项目存储</label>
                  <select
                    value={storageBackend}
                    data-testid="wizard-storage-select"
                    onChange={(e) => setStorageBackend(e.target.value as 'local' | 'object')}
                  >
                    <option value="local">服务端本地存储（DATA_DIR）</option>
                    <option value="object">对象存储（浏览器直传，不占服务器带宽）</option>
                  </select>
                </div>
              )}
              {storageAllowed && storageBackend === 'object' && (
                <p className="hint">
                  对象存储只影响本项目之后上传的媒体；视频经浏览器分片直传到 S3 兼容存储，
                  播放走私有签名 URL / CDN。{!remote && '（mock 演示，不连接真实 S3）'}
                </p>
              )}
              <div className="form-row">
                <label>视频媒体</label>
                <select
                  value={mediaChoice}
                  onChange={(e) => setMediaChoice(e.target.value as 'demo' | 'later')}
                >
                  {!remote && (
                    <option value="demo">使用内置演示媒体（约 6 分钟，已转码就绪）</option>
                  )}
                  <option value="later">稍后添加（字幕编辑不受影响）</option>
                </select>
              </div>
              {remote ? (
                <p className="hint">
                  创建项目后通过“文件 → 媒体与转码档位”上传真实视频，后台将执行 ffprobe、多码率
                  HLS、定位 PCM 和频谱生成；字幕编辑不会被媒体任务阻塞。
                </p>
              ) : mediaChoice === 'demo' ? (
                <table className="preview-table">
                  <thead>
                    <tr>
                      <th>音轨</th>
                      <th>语言</th>
                      <th>编码</th>
                      <th>声道</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>0（默认）</td>
                      <td>jpn</td>
                      <td>aac</td>
                      <td>2</td>
                    </tr>
                    <tr>
                      <td>1</td>
                      <td>zho</td>
                      <td>aac</td>
                      <td>2</td>
                    </tr>
                  </tbody>
                </table>
              ) : (
                <p className="hint">项目创建后可随时添加视频；媒体任务不阻塞字幕编辑（规划 5 节）。</p>
              )}
              {remote && (
                <>
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={watermarkEnabled}
                      onChange={(e) => setWatermarkEnabled(e.target.checked)}
                    />
                    创建后启用可见 + 隐写水印（owner/管理员可稍后修改）
                  </label>
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={auditEnabled}
                      onChange={(e) => setAuditEnabled(e.target.checked)}
                    />
                    创建后启用项目访问审计（记录打开、播放、导出与截图解码）
                  </label>
                </>
              )}
              <p className="hint warn">
                {remote
                  ? '媒体状态会显示“排队/探测/转码/频谱/就绪/失败”，失败时可通过媒体 API 重试或重新上传。'
                  : 'mock 环境不会真实上传或转码视频；正式环境由 Rust Worker 处理。'}
              </p>
            </>
          )}
        </div>
        {submitError && <p className="hint warn">{submitError}</p>}
        <div className="dialog-footer">
          <button className="btn" onClick={closeDialog}>
            取消
          </button>
          {step > 0 && (
            <button className="btn" onClick={() => setStep(step - 1)}>
              上一步
            </button>
          )}
          {step < 2 ? (
            <button className="btn primary" disabled={!canNext} onClick={() => setStep(step + 1)}>
              下一步
            </button>
          ) : (
            <button
              className="btn primary"
              disabled={!canNext || busy}
              onClick={(event: FormEvent) => {
                event.preventDefault();
                setBusy(true);
                setSubmitError('');
                void (async () => {
                  try {
                    if (remote) {
                      await getRemoteBackend().createProject(
                        name.trim(),
                        assText,
                        effectiveChinese,
                        effectiveForeign,
                        { watermarkEnabled, auditEnabled },
                      );
                      if (storageBackend === 'object') {
                        await getRemoteBackend()
                          .setProjectStorage('object')
                          .catch((err: unknown) =>
                            setSubmitError(
                              err instanceof Error
                                ? `项目已创建，但切换对象存储失败：${err.message}`
                                : '项目已创建，但切换对象存储失败',
                            ),
                          );
                      }
                    } else {
                      getMockBackend().importProject(
                        name.trim(),
                        assText,
                        effectiveChinese,
                        effectiveForeign,
                      );
                      try {
                        localStorage.setItem('subweb-demo-project-storage', storageBackend);
                      } catch {
                        /* ignore */
                      }
                    }
                    closeDialog();
                    if (remote) {
                      const projectId = getRemoteBackend().storedProjectId();
                      if (projectId) useSessionStore.getState().enterProject(projectId);
                    } else {
                      window.location.reload();
                    }
                  } catch (err) {
                    setSubmitError(err instanceof Error ? err.message : '创建项目失败');
                    setBusy(false);
                  }
                })();
              }}
            >
              {busy ? '创建中…' : '创建项目'}
            </button>
          )}
        </div>
    </DialogShell>
  );
}
