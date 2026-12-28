// Module-level audio ref for the multiplayer game, so it can be stopped from
// outside (e.g. route change, or the solo game starting its own audio).
export const activeGameAudio = { current: null };

export function stopGameAudio() {
  if (activeGameAudio.current) {
    activeGameAudio.current.pause();
    activeGameAudio.current.onended = null;
    activeGameAudio.current.onerror = null;
    activeGameAudio.current = null;
  }
}
