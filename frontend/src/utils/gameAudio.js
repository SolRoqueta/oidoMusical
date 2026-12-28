// Multiplayer round audio, module-level so it can be stopped from outside the
// room page (route change, solo mode) without importing the page itself.
export const gameAudio = { current: null };

export function stopGameAudio() {
  const audio = gameAudio.current;
  if (audio) {
    audio.pause();
    audio.onended = null;
    audio.onerror = null;
    gameAudio.current = null;
  }
}
