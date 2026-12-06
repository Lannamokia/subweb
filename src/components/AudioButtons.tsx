/**
 * 音频按钮行：选区播放、前后/首尾 500ms、停止、自动提交、滚动、缩放、
 * 频谱/波形切换（共享缩放、滚动与播放状态）、强度与音量。
 */
import { runCommand } from '../store/commands';
import { useEditorStore } from '../store/editorStore';
import { audioEngine } from '../media/audioEngine';

export function AudioButtons() {
  const prefs = useEditorStore((s) => s.prefs);
  const setPrefs = useEditorStore((s) => s.setPrefs);

  const btn = (label: string, key: string, cmd: string, title: string) => (
    <button className="ctl-btn" title={title} onClick={() => runCommand(cmd)}>
      {label}
      <kbd>{key}</kbd>
    </button>
  );

  return (
    <div className="spectrum-controls" data-testid="audio-buttons">
      {btn('播放选区', 'S', 'audio.playSelection', '播放选区音频（后端定位 PCM）')}
      {btn('当前行', 'Space / R', 'audio.playLine', '播放当前选中行')}
      {btn('前500ms', 'Q', 'audio.before500', '播放选区前 500ms')}
      {btn('后500ms', 'W', 'audio.after500', '播放选区后 500ms')}
      {btn('首500ms', 'E', 'audio.first500', '播放选区首 500ms')}
      {btn('尾500ms', 'D', 'audio.last500', '播放选区尾 500ms')}
      {btn('到结尾', 'T', 'audio.playToEnd', '播放到结尾')}
      <button className="ctl-btn" title="停止 (H)" onClick={() => audioEngine.stop()}>
        停止<kbd>H</kbd>
      </button>
      <span className="tool-sep" />
      <label className="ctl-label">
        <input
          type="checkbox"
          checked={prefs.autoCommit}
          onChange={(e) => setPrefs({ autoCommit: e.target.checked })}
        />
        自动提交
      </label>
      <label className="ctl-label">
        <input
          type="checkbox"
          checked={prefs.commitNextLine}
          onChange={(e) => setPrefs({ commitNextLine: e.target.checked })}
        />
        提交后下一行
      </label>
      <label className="ctl-label">
        <input
          type="checkbox"
          checked={prefs.autoScroll}
          onChange={(e) => setPrefs({ autoScroll: e.target.checked })}
        />
        自动滚动
      </label>
      <span className="tool-sep" />
      <button
        className={`ctl-btn ${prefs.audioView === 'spectrum' ? 'active' : ''}`}
        title="频谱显示"
        data-testid="view-spectrum"
        onClick={() => setPrefs({ audioView: 'spectrum' })}
      >
        频谱
      </button>
      <button
        className={`ctl-btn ${prefs.audioView === 'waveform' ? 'active' : ''}`}
        title="波形显示（min/max 峰值，与频谱共享缩放/滚动/选区）"
        data-testid="view-waveform"
        onClick={() => setPrefs({ audioView: 'waveform' })}
      >
        波形
      </button>
      <span className="tool-sep" />
      <button className="ctl-btn" title="向左滚动 (A)" onClick={() => runCommand('audio.scrollLeft')}>
        ◀<kbd>A</kbd>
      </button>
      <button className="ctl-btn" title="向右滚动 (F)" onClick={() => runCommand('audio.scrollRight')}>
        ▶<kbd>F</kbd>
      </button>
      <button
        className="ctl-btn"
        title="放大"
        onClick={() => setPrefs({ pxPerSec: Math.min(600, prefs.pxPerSec * 1.25) })}
      >
        ＋
      </button>
      <button
        className="ctl-btn"
        title="缩小"
        onClick={() => setPrefs({ pxPerSec: Math.max(5, prefs.pxPerSec / 1.25) })}
      >
        －
      </button>
      <label className="ctl-label">
        强度
        <input
          type="range"
          min={0.3}
          max={2.5}
          step={0.1}
          value={prefs.intensity}
          style={{ width: 70 }}
          onChange={(e) => setPrefs({ intensity: Number(e.target.value) })}
        />
      </label>
      <label className="ctl-label">
        音量
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={prefs.volume}
          style={{ width: 70 }}
          onChange={(e) => {
            setPrefs({ volume: Number(e.target.value) });
            audioEngine.setVolume(Number(e.target.value));
          }}
        />
      </label>
    </div>
  );
}
