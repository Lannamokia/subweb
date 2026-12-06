import { audioEngine } from './audioEngine';
import { playback } from './playback';
import { useEditorStore } from '../store/editorStore';

export function clickLineAndSeek(
  id: string,
  mods: { ctrl: boolean; shift: boolean; alt: boolean },
): void {
  const store = useEditorStore.getState();
  store.clickLine(id, mods);
  const line = useEditorStore
    .getState()
    .lines.find((candidate) => candidate.id === id);
  if (!line) return;
  audioEngine.stop();
  playback.seek(line.startMs);
}
