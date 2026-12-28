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

// A recording whose loudest moment stays below this level is silence (muted or dead
// mic, nobody hummed): it's not sent, so it doesn't use up a recognition or an
// attempt (#137). -55 dBFS is conservative on purpose: browsers record with
// noise suppression and auto gain on, so a quiet room lands around -70..-60 dBFS
// and even a soft hum is around -40..-25 dBFS. Only the loudest ~40 ms window
// counts, so any real sound in the clip lets it through.
export const SILENCE_DBFS = -55;
export const SILENT_TEXT = "No se escuchó nada, probá de nuevo más cerca del micrófono 🎤";

// Measures the stream's level while recording. Returns { isSilent(), stop() }, or
// null when Web Audio isn't available. isSilent() is false when it couldn't measure
// (e.g. the audio context never started), so a real hum is never dropped by mistake.
export function startLevelMeter(stream) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  let ctx;
  try {
    ctx = new Ctx();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    if (typeof analyser.getFloatTimeDomainData !== "function") throw new Error("no float data");
    // Routed to the output muted: some browsers only process nodes that reach it
    const mute = ctx.createGain();
    mute.gain.value = 0;
    source.connect(analyser);
    analyser.connect(mute);
    mute.connect(ctx.destination);
    const buf = new Float32Array(analyser.fftSize);
    let peakRms = 0;
    let samples = 0;
    ctx.resume?.().catch(() => {});
    const timer = setInterval(() => {
      if (ctx.state !== "running") return;
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      peakRms = Math.max(peakRms, Math.sqrt(sum / buf.length));
      samples++;
    }, 50);
    let stopped = false;
    return {
      isSilent: () => samples >= 10 && 20 * Math.log10(peakRms || 1e-12) < SILENCE_DBFS,
      stop: () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        ctx.close().catch(() => {});
      },
    };
  } catch {
    ctx?.close().catch(() => {});
    return null;
  }
}
