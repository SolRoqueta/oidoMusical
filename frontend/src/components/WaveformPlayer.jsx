import { useState, useRef, useEffect, useCallback } from "react";

const BAR_COUNT = 40;

function extractWaveform(audioBuffer, bars) {
  const rawData = audioBuffer.getChannelData(0);
  const samplesPerBar = Math.floor(rawData.length / bars);
  const waveform = [];
  for (let i = 0; i < bars; i++) {
    let sum = 0;
    const start = i * samplesPerBar;
    for (let j = start; j < start + samplesPerBar; j++) {
      sum += Math.abs(rawData[j]);
    }
    waveform.push(sum / samplesPerBar);
  }
  const max = Math.max(...waveform) || 1;
  return waveform.map((v) => Math.max(0.08, v / max));
}

function formatTime(seconds) {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// Neutral flat bars when the audio can't be decoded (no fake waveform).
const FLAT_BAR = 0.3;
const SEEK_STEP = 5;

// `label` names what plays, for the play button ("grabación" by default).
export default function WaveformPlayer({ src, label = "grabación" }) {
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [waveform, setWaveform] = useState(null);
  const audioRef = useRef(null);
  const animRef = useRef(null);
  // Chromium reports Infinity as the duration of MediaRecorder WebM blobs; the
  // decoded buffer's duration is used instead.
  const decodedDurationRef = useRef(0);

  const getDuration = useCallback(() => {
    const d = audioRef.current?.duration;
    return Number.isFinite(d) && d > 0 ? d : decodedDurationRef.current;
  }, []);

  const tick = useCallback(() => {
    // Named inner loop: a callback can't reference its own const before it's declared.
    const step = () => {
      const audio = audioRef.current;
      if (audio && !audio.paused) {
        const d = getDuration();
        setProgress(d ? Math.min(1, audio.currentTime / d) : 0);
        setCurrentTime(audio.currentTime);
        animRef.current = requestAnimationFrame(step);
      }
    };
    step();
  }, [getDuration]);

  useEffect(() => {
    let cancelled = false;
    decodedDurationRef.current = 0;
    const audio = new Audio(src);
    audioRef.current = audio;

    const onDuration = () => {
      if (Number.isFinite(audio.duration)) setDuration(audio.duration);
    };
    const onPlay = () => {
      setPlaying(true);
      cancelAnimationFrame(animRef.current);
      animRef.current = requestAnimationFrame(tick);
    };
    const onPause = () => {
      setPlaying(false);
      cancelAnimationFrame(animRef.current);
    };
    const onEnded = () => {
      setPlaying(false);
      cancelAnimationFrame(animRef.current);
      setProgress(0);
      setCurrentTime(0);
    };
    audio.addEventListener("loadedmetadata", onDuration);
    audio.addEventListener("durationchange", onDuration);
    audio.addEventListener("play", onPlay);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("ended", onEnded);

    // Decode audio to extract waveform
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    fetch(src, controller ? { signal: controller.signal } : undefined)
      .then((res) => res.arrayBuffer())
      .then((buf) => {
        if (cancelled) return null;
        const Ctx = window.AudioContext || window.webkitAudioContext;
        const ctx = new Ctx();
        // Callback form: older Safari's decodeAudioData doesn't return a promise.
        return new Promise((resolve, reject) => ctx.decodeAudioData(buf, resolve, reject)).finally(
          () => ctx.close?.()
        );
      })
      .then((decoded) => {
        if (cancelled || !decoded) return;
        decodedDurationRef.current = decoded.duration;
        setWaveform(extractWaveform(decoded, BAR_COUNT));
        if (!(Number.isFinite(audio.duration) && audio.duration > 0)) setDuration(decoded.duration);
      })
      .catch(() => {
        if (!cancelled) setWaveform(Array(BAR_COUNT).fill(FLAT_BAR));
      });

    return () => {
      cancelled = true;
      controller?.abort();
      audio.removeEventListener("loadedmetadata", onDuration);
      audio.removeEventListener("durationchange", onDuration);
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("ended", onEnded);
      audio.pause();
      cancelAnimationFrame(animRef.current);
    };
  }, [src, tick]);

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!audio.paused) {
      audio.pause();
      return;
    }
    // `playing` follows the element's play/pause/ended events.
    const p = audio.play();
    if (p && typeof p.catch === "function") p.catch(() => setPlaying(false));
  };

  const seekTo = (time) => {
    const audio = audioRef.current;
    const d = getDuration();
    if (!audio || !d) return;
    const t = Math.max(0, Math.min(d, time));
    audio.currentTime = t;
    setProgress(t / d);
    setCurrentTime(t);
  };

  const handleBarClick = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(x * getDuration());
  };

  const handleBarKeyDown = (e) => {
    const audio = audioRef.current;
    if (!audio) return;
    let next;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") next = audio.currentTime + SEEK_STEP;
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = audio.currentTime - SEEK_STEP;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = getDuration();
    else return;
    e.preventDefault();
    seekTo(next);
  };

  return (
    <div className="waveform-player">
      <button
        type="button"
        className="wf-play-btn"
        onClick={togglePlay}
        aria-label={`${playing ? "Pausar" : "Reproducir"} ${label}`}
      >
        {playing ? (
          <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">
            <rect x="6" y="5" width="4" height="14" rx="1" />
            <rect x="14" y="5" width="4" height="14" rx="1" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">
            <path d="M8 5.14v13.72a1 1 0 001.5.86l11-6.86a1 1 0 000-1.72l-11-6.86A1 1 0 008 5.14z" />
          </svg>
        )}
      </button>

      <div className="wf-body">
        <div
          className="wf-bars"
          onClick={handleBarClick}
          onKeyDown={handleBarKeyDown}
          role="slider"
          tabIndex={0}
          aria-label="Posición"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(Math.min(currentTime, duration || currentTime))}
          aria-valuetext={`${formatTime(currentTime)} de ${formatTime(duration)}`}
        >
          {waveform
            ? waveform.map((h, i) => {
                const played = i / BAR_COUNT < progress;
                return (
                  <div
                    key={i}
                    className={`wf-bar ${played ? "wf-bar-played" : ""}`}
                    style={{ height: `${h * 100}%` }}
                  />
                );
              })
            : Array.from({ length: BAR_COUNT }, (_, i) => (
                <div key={i} className="wf-bar wf-bar-loading" style={{ height: "20%" }} />
              ))}
        </div>
        <span className="wf-time" aria-hidden="true">
          {formatTime(currentTime)} / {formatTime(duration)}
        </span>
      </div>
    </div>
  );
}
