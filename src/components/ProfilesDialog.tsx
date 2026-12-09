import { useEffect, useState } from 'react';
import { DialogShell } from './Dialogs';
import { getRemoteBackend } from '../services/service';
import type {
  RemoteProfileInput,
  RemoteTranscodeProfile,
  RemoteTranscodeRendition,
} from '../services/remote/remoteBackend';
import { useEditorStore } from '../store/editorStore';
import { useUiStore } from '../store/uiStore';

function renditionsText(renditions: RemoteTranscodeRendition[]): string {
  return renditions
    .map(
      (rendition) =>
        `${rendition.height},${rendition.videoKbps},${rendition.maxrateKbps},${rendition.bufsizeKbps}`,
    )
    .join('\n');
}

function parseRenditions(text: string): RemoteTranscodeRendition[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [height, videoKbps, maxrateKbps, bufsizeKbps] = line
        .split(/[,\s]+/)
        .map((value) => Number(value));
      return {
        height: Number(height),
        videoKbps: Number(videoKbps),
        maxrateKbps: Number(maxrateKbps),
        bufsizeKbps: Number(bufsizeKbps),
      };
    });
}

function defaultInput(): RemoteProfileInput {
  return {
    name: '自定义档位',
    description: '',
    enabled: true,
    sortOrder: 100,
    renditions: [
      { height: 720, videoKbps: 3000, maxrateKbps: 3300, bufsizeKbps: 6000 },
      { height: 540, videoKbps: 1500, maxrateKbps: 1650, bufsizeKbps: 3000 },
      { height: 360, videoKbps: 700, maxrateKbps: 770, bufsizeKbps: 1400 },
    ],
    audioKbps: 192,
    audienceMax: 8,
    qsvLowPower: 'auto',
  };
}

function ProfileEditor({
  profile,
  admin,
  onSaved,
  onDeleted,
}: {
  profile: RemoteTranscodeProfile | (RemoteProfileInput & { id: string; isBuiltin: boolean });
  admin: boolean;
  onSaved: (profile: RemoteTranscodeProfile) => void;
  onDeleted: (id: string) => void;
}) {
  const initial: RemoteProfileInput = {
    name: profile.name,
    description: profile.description,
    enabled: profile.enabled,
    sortOrder: profile.sortOrder,
    renditions: profile.renditions,
    audioKbps: profile.audioKbps,
    audienceMax: profile.audienceMax,
    qsvLowPower: profile.qsvLowPower,
  };
  const [form, setForm] = useState(initial);
  const [renditions, setRenditions] = useState(renditionsText(profile.renditions));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const isNew = profile.id.startsWith('new-');
  const isBuiltin = 'isBuiltin' in profile ? profile.isBuiltin : false;
  const bandwidth = 'bandwidth' in profile ? profile.bandwidth : null;

  const field = (patch: Partial<RemoteProfileInput>) => setForm((current) => ({ ...current, ...patch }));
  return (
    <div className="profile-card" data-testid="profile-card">
      <div className="profile-head">
        <label className="profile-name-field">
          <span>名称</span>
          <input
            disabled={!admin}
            value={form.name}
            onChange={(event) => field({ name: event.target.value })}
          />
        </label>
        <label className="check-inline">
          <input
            type="checkbox"
            disabled={!admin}
            checked={form.enabled}
            onChange={(event) => field({ enabled: event.target.checked })}
          />
          启用
        </label>
        {isBuiltin && <span className="hw-badge hw-unknown">内置</span>}
      </div>
      <div className="profile-grid">
        <label>
          <span>排序</span>
          <input
            type="number"
            disabled={!admin}
            value={form.sortOrder}
            onChange={(event) => field({ sortOrder: Number(event.target.value) })}
          />
        </label>
        <label>
          <span>音频 kbps</span>
          <input
            type="number"
            disabled={!admin}
            value={form.audioKbps}
            onChange={(event) => field({ audioKbps: Number(event.target.value) })}
          />
        </label>
        <label>
          <span>建议人数上限</span>
          <input
            type="number"
            disabled={!admin}
            value={form.audienceMax}
            onChange={(event) => field({ audienceMax: Number(event.target.value) })}
          />
        </label>
        <label>
          <span>QSV low_power</span>
          <select
            disabled={!admin}
            value={form.qsvLowPower}
            onChange={(event) =>
              field({ qsvLowPower: event.target.value as RemoteProfileInput['qsvLowPower'] })
            }
          >
            <option value="auto">auto</option>
            <option value="on">on（必须）</option>
            <option value="off">off</option>
          </select>
        </label>
      </div>
      <label className="profile-block">
        <span>描述</span>
        <input
          disabled={!admin}
          value={form.description}
          onChange={(event) => field({ description: event.target.value })}
        />
      </label>
      <label className="profile-block">
        <span>视频档位（每行 height,video,maxrate,bufsize kbps）</span>
        <textarea
          disabled={!admin}
          rows={4}
          spellCheck={false}
          value={renditions}
          onChange={(event) => setRenditions(event.target.value)}
        />
      </label>
      {bandwidth && (
        <p className="hint">
          最高单路 {bandwidth.singleOverheadMbps.toFixed(2)} Mbps（含 5% 协议开销）·
          估算总上传 {bandwidth.estimatedTotalMbps.toFixed(2)} Mbps
        </p>
      )}
      {[...warnings, ...(bandwidth?.warnings ?? [])].map((warning) => (
        <p key={warning} className="hint warn">
          ⚠ {warning}
        </p>
      ))}
      {error && <p className="hint warn">{error}</p>}
      {admin && (
        <div className="profile-actions">
          <button
            className="btn primary"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError('');
              const input: RemoteProfileInput = {
                ...form,
                renditions: parseRenditions(renditions),
              };
              void getRemoteBackend()
                .saveProfile(input, isNew ? undefined : profile.id)
                .then((saved) => {
                  setWarnings(saved.bandwidth.warnings);
                  onSaved(saved);
                })
                .catch((err: unknown) =>
                  setError(err instanceof Error ? err.message : '保存失败'),
                )
                .finally(() => setBusy(false));
            }}
          >
            保存
          </button>
          {!isNew && !isBuiltin && (
            <button
              className="btn danger"
              disabled={busy}
              onClick={() => {
                if (!window.confirm(`删除档位「${form.name}」？`)) return;
                setBusy(true);
                void getRemoteBackend()
                  .deleteProfile(profile.id)
                  .then(() => onDeleted(profile.id))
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
      )}
    </div>
  );
}

export function ProfilesPanel() {
  const toast = useEditorStore((state) => state.toast);
  const [profiles, setProfiles] = useState<RemoteTranscodeProfile[]>([]);
  const [drafts, setDrafts] = useState<
    (RemoteProfileInput & { id: string; isBuiltin: boolean })[]
  >([]);
  const [admin, setAdmin] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    void getRemoteBackend()
      .me()
      .then((user) => {
        setAdmin(!!user?.isAdmin);
        return getRemoteBackend().listProfiles();
      })
      .then(setProfiles)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : '加载失败'));
  }, []);

  return (
    <div className="profiles-panel">
        <p className="hint">
          {admin
            ? '管理员可新增、修改、启用/禁用档位。保存后仅影响之后上传/重新转码的任务；运行中的任务使用上传时的配置快照。'
            : '当前账号为只读；仅管理员可以修改档位。'}
        </p>
        {error && <p className="hint warn">{error}</p>}
        {profiles.map((profile) => (
          <ProfileEditor
            key={profile.id}
            profile={profile}
            admin={admin}
            onSaved={(saved) => {
              setProfiles((current) =>
                current.map((item) => (item.id === saved.id ? saved : item)),
              );
              setDrafts((current) => current.filter((item) => item.id !== saved.id));
              toast('success', `档位「${saved.name}」已保存`);
            }}
            onDeleted={(id) => {
              setProfiles((current) => current.filter((item) => item.id !== id));
              toast('success', '档位已删除');
            }}
          />
        ))}
        {drafts.map((draft) => (
          <ProfileEditor
            key={draft.id}
            profile={draft}
            admin={admin}
            onSaved={(saved) => {
              setDrafts((current) => current.filter((item) => item.id !== draft.id));
              setProfiles((current) => [...current, saved]);
            }}
            onDeleted={(id) => setDrafts((current) => current.filter((item) => item.id !== id))}
          />
        ))}
        {admin && (
          <button
            className="btn"
            onClick={() =>
              setDrafts((current) => [
                ...current,
                { ...defaultInput(), id: `new-${Date.now()}`, isBuiltin: false },
              ])
            }
          >
            新增自定义档位
          </button>
        )}
    </div>
  );
}

export function ProfilesDialog() {
  const closeDialog = useUiStore((state) => state.closeDialog);
  return (
    <DialogShell title="转码档位设置" xl>
      <div className="dialog-body">
        <ProfilesPanel />
      </div>
      <div className="dialog-footer">
        <button className="btn" onClick={closeDialog}>
          关闭
        </button>
      </div>
    </DialogShell>
  );
}
