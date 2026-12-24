// Shared by the song recognizer and the game's "hum the answer" option.

// Ordered by preference. Safari (iOS/macOS) records audio/mp4 and may not support WebM.
const PREFERRED_MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/aac"];

export function pickMimeType() {
  if (typeof MediaRecorder.isTypeSupported !== "function") return undefined;
  return PREFERRED_MIME_TYPES.find((t) => MediaRecorder.isTypeSupported(t));
}

export function extensionFor(mimeType) {
  const base = (mimeType || "").split(";")[0].trim().toLowerCase();
  if (base === "audio/mp4" || base === "video/mp4" || base === "audio/x-m4a") return "m4a";
  if (base === "audio/aac") return "aac";
  return "webm";
}

export function micErrorText(err) {
  if (err?.name === "NotAllowedError" || err?.name === "SecurityError") {
    return "No se pudo acceder al micrófono. Revisá los permisos del navegador.";
  }
  if (err?.name === "NotFoundError") return "No se encontró ningún micrófono en este dispositivo.";
  return "No se pudo acceder al micrófono.";
}

// Shorter recordings can't be recognized: they're not sent, so they don't use up
// a recognition (the server also rejects recordings that are too small).
export const MIN_RECORDING_MS = 3000;
export const TOO_SHORT_TEXT = "La grabación es muy corta: tarareá al menos 3 segundos 🎤";
