import { useState, useRef, useCallback, useEffect } from "react";
import { Link } from "react-router-dom";
import { stopGameAudio } from "./Game";
import AnswerInput from "../components/AnswerInput";
import ThinkTimer from "../components/ThinkTimer";
import { errorText } from "../utils/api";
import GameResultPrompt from "../components/GameResultPrompt";
import { useAuth } from "../context/AuthContext";
import { hasSeen, markSeen } from "../utils/onboarding";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

function getToken() {
  return localStorage.getItem("oidoMusical_token");
}

const PREVIEW_MS = 30000;
const THINK_MS = 30000; // time to type or hum the answer

const PHASES = {
  GENRE_SELECT: "GENRE_SELECT",
  PLAYING: "PLAYING",
  THINKING: "THINKING",
  REVEAL: "REVEAL",
  FINISHED: "FINISHED", // the run ended: how it went + offer to publish it
};

// Reuse module-level audio ref from Game.jsx via stopGameAudio
let _activeAudio = null;

export default function SoloGame() {
  const { user } = useAuth();
  const [phase, setPhase] = useState(PHASES.GENRE_SELECT);
  // Shown on reveals during this visit only if the user has never seen it.
  const [showHumBridge] = useState(() => !hasSeen(user.id, "hum-bridge"));

  // Reaching a reveal is a first win: it ends the home welcome and spends the hum link.
  useEffect(() => {
    if (phase !== PHASES.REVEAL) return;
    markSeen(user.id, "welcome");
    markSeen(user.id, "hum-bridge");
  }, [phase, user.id]);
  const [genres, setGenres] = useState(null);
  const [loadingGenres, setLoadingGenres] = useState(true);
  // Empty set = "Todas"
  const [selectedGenres, setSelectedGenres] = useState(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const [previewUrl, setPreviewUrl] = useState(null);
  const [progress, setProgress] = useState(0);
  const [thinkTime, setThinkTime] = useState(100);
  const [songInfo, setSongInfo] = useState(null);
  const [humEnabled, setHumEnabled] = useState(false);
  const [answerBusy, setAnswerBusy] = useState(null); // "typed" | "hum" while the server checks it
  const [answerMethod, setAnswerMethod] = useState(null); // how the player answered: "typed" | "hum"
  const [guess, setGuess] = useState(null); // { title, artist } answered (or heard in the hum)
  // "correct" | "wrong" | "timeout" | "give_up" | null (30s ended without stopping)
  const [answerResult, setAnswerResult] = useState(null);
  const [revealPlaying, setRevealPlaying] = useState(false); // the song plays on the reveal screen
  const [audioBlocked, setAudioBlocked] = useState(false); // the browser refused to autoplay the preview
  // A run is every round since "Jugar" until "Terminar partida". The server counts
  // its hits; finishing returns the result to publish.
  const [runActive, setRunActive] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [finishedResult, setFinishedResult] = useState(null);

  const audioRef = useRef(null);
  const progressIntervalRef = useRef(null);
  const thinkIntervalRef = useRef(null);
  const thinkEndRef = useRef(0);        // Date.now() when the think time runs out
  const answerBusyRef = useRef(false);
  const sessionTokenRef = useRef(null);
  const previewUrlRef = useRef(null);
  // Listening time accumulated across "Seguir escuchando" resumes
  const listenedMsRef = useRef(0);
  const segmentStartRef = useRef(null); // Date.now() of the current listening segment, null when paused
  const audioReadyRef = useRef(false);  // canplaythrough already fired
  const pausedRef = useRef(false);      // the player pressed PARAR
  const resolvedRef = useRef(false);    // the round was already answered or revealed
  const runActiveRef = useRef(false);   // mirrors runActive for the unmount cleanup

  // ── Helpers ──

  const clearAllTimers = useCallback(() => {
    if (progressIntervalRef.current) {
      clearInterval(progressIntervalRef.current);
      progressIntervalRef.current = null;
    }
    if (thinkIntervalRef.current) {
      clearInterval(thinkIntervalRef.current);
      thinkIntervalRef.current = null;
    }
  }, []);

  const stopAudio = useCallback(() => {
    stopGameAudio();
    if (_activeAudio) {
      _activeAudio.pause();
      _activeAudio.removeAttribute("src");
      _activeAudio.load();
      _activeAudio.onended = null;
      _activeAudio.onerror = null;
      _activeAudio = null;
    }
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute("src");
      audioRef.current.load();
      audioRef.current = null;
    }
    setAudioBlocked(false);
  }, []);

  // Plays the whole preview in a loop on the reveal screen, so the player
  // hears the song they were guessing. It can be paused with toggleReveal.
  const playReveal = useCallback(() => {
    stopAudio();
    const url = previewUrlRef.current;
    if (!url) return;
    const audio = new Audio(url);
    audio.loop = true;
    audio.addEventListener("play", () => setRevealPlaying(true));
    audio.addEventListener("pause", () => setRevealPlaying(false));
    audioRef.current = audio;
    _activeAudio = audio;
    audio.play().catch(() => setRevealPlaying(false));
  }, [stopAudio]);

  // Reveals the song without an answer. `result` says why (see answerResult).
  const autoReveal = useCallback(async (result = null) => {
    if (resolvedRef.current) return;
    resolvedRef.current = true;
    clearAllTimers();
    playReveal();
    setAnswerResult(result);
    setPhase(PHASES.REVEAL);
    const token = getToken();
    const st = sessionTokenRef.current;
    if (!st) return;
    try {
      const res = await fetch(`${API_URL}/game/reveal?sessionToken=${encodeURIComponent(st)}`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error("Error al revelar la cancion");
      const data = await res.json();
      setSongInfo(data.song);
    } catch (err) {
      setError(errorText(err));
    }
  }, [clearAllTimers, playReveal]);

  // Think countdown; when it runs out the song is revealed as a timeout
  const startThinkCountdown = useCallback((remainingMs) => {
    if (thinkIntervalRef.current) clearInterval(thinkIntervalRef.current);
    thinkEndRef.current = Date.now() + remainingMs;
    setThinkTime(Math.max((remainingMs / THINK_MS) * 100, 0));
    thinkIntervalRef.current = setInterval(() => {
      const left = thinkEndRef.current - Date.now();
      setThinkTime(Math.max((left / THINK_MS) * 100, 0));
      if (left <= 0) {
        clearInterval(thinkIntervalRef.current);
        thinkIntervalRef.current = null;
        autoReveal("timeout");
      }
    }, 100);
  }, [autoReveal]);

  // Starts (or resumes) a listening segment on the given audio. The song is
  // revealed automatically once the accumulated listening time reaches 30s.
  const startListening = useCallback((audio) => {
    if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
    setAudioBlocked(false);
    audio.play().catch((err) => {
      // Autoplay policy: don't spend the player's 30 s on silence, wait for a tap
      if (err?.name !== "NotAllowedError" || audioRef.current !== audio) return;
      clearInterval(progressIntervalRef.current);
      progressIntervalRef.current = null;
      segmentStartRef.current = null;
      setAudioBlocked(true);
    });
    segmentStartRef.current = Date.now();

    progressIntervalRef.current = setInterval(() => {
      const listened = listenedMsRef.current + (Date.now() - segmentStartRef.current);
      setProgress(Math.min((listened / PREVIEW_MS) * 100, 100));

      if (listened >= PREVIEW_MS) {
        clearInterval(progressIntervalRef.current);
        progressIntervalRef.current = null;
        listenedMsRef.current = PREVIEW_MS;
        segmentStartRef.current = null;
        audio.pause();
        autoReveal(null);
      }
    }, 100);
  }, [autoReveal]);

  const playPreview = useCallback((url) => {
    stopAudio();
    listenedMsRef.current = 0;
    segmentStartRef.current = null;
    audioReadyRef.current = false;
    pausedRef.current = false;

    const audio = new Audio(url);
    audioRef.current = audio;
    _activeAudio = audio;

    audio.addEventListener("canplaythrough", () => {
      if (audioRef.current !== audio) return;
      audioReadyRef.current = true;
      // If the player already pressed PARAR, wait for "Seguir escuchando"
      if (!pausedRef.current) startListening(audio);
    }, { once: true });

    audio.addEventListener("error", () => {
      clearAllTimers();
      // Drop the failed audio so "Seguir escuchando" loads the preview again
      if (audioRef.current === audio) audioRef.current = null;
      if (_activeAudio === audio) _activeAudio = null;
    }, { once: true });

    audio.load();
  }, [stopAudio, clearAllTimers, startListening]);

  // ── Cleanup on unmount ──

  useEffect(() => {
    return () => {
      clearAllTimers();
      stopAudio();
      // Leaving the page mid-run: the server still saves it (no prompt, the page is gone)
      if (runActiveRef.current) {
        const token = getToken();
        fetch(`${API_URL}/game/solo/finish`, {
          method: "POST",
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          keepalive: true,
        }).catch(() => {});
      }
    };
  }, [clearAllTimers, stopAudio]);

  // ── Fetch genres on mount ──

  useEffect(() => {
    async function load() {
      try {
        const token = getToken();
        const res = await fetch(`${API_URL}/game/genres`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) throw new Error();
        const data = await res.json();
        setGenres(data.genres);
      } catch {
        setError("No pudimos cargar los géneros. Podés jugar igual con «Todas».");
      } finally {
        setLoadingGenres(false);
      }
    }
    load();
  }, []);

  // ── Actions ──

  // Picking a genre deselects "Todas"; picking it again removes it; with
  // none left, "Todas" is selected again.
  const toggleGenre = (id) => {
    setSelectedGenres((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // `newRun` starts a new run on the server (the first song after "Jugar")
  const songUrl = (newRun = false) => {
    const params = new URLSearchParams();
    selectedGenres.forEach((id) => params.append("genre_ids", id));
    if (newRun) params.append("new_run", "true");
    const qs = params.toString();
    return `${API_URL}/game/song${qs ? `?${qs}` : ""}`;
  };

  const handlePlay = async () => {
    setLoading(true);
    setError(null);
    try {
      const token = getToken();
      const url = songUrl(!runActiveRef.current);
      const res = await fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(typeof errData.detail === "string" ? errData.detail : "No pudimos traer una canción. Probá de nuevo.");
      }
      const data = await res.json();
      runActiveRef.current = true;
      setRunActive(true);
      sessionTokenRef.current = data.sessionToken;
      resolvedRef.current = false;
      previewUrlRef.current = data.previewUrl;
      setPreviewUrl(data.previewUrl);
      setHumEnabled(!!data.humEnabled);
      setAnswerMethod(null);
      setGuess(null);
      setAnswerResult(null);
      setProgress(0);
      setThinkTime(100);
      setSongInfo(null);
      setPhase(PHASES.PLAYING);
      playPreview(data.previewUrl);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  };

  const handleStop = () => {
    clearAllTimers();
    // Pause (don't destroy) the audio so "Seguir escuchando" can resume it
    pausedRef.current = true;
    if (segmentStartRef.current !== null) {
      listenedMsRef.current += Date.now() - segmentStartRef.current;
      segmentStartRef.current = null;
    }
    if (audioRef.current) audioRef.current.pause();
    setError(null);
    setPhase(PHASES.THINKING);
    startThinkCountdown(THINK_MS);
  };

  const handleKeepListening = () => {
    clearAllTimers();
    setPhase(PHASES.PLAYING);
    pausedRef.current = false;
    const audio = audioRef.current;
    if (audio) {
      // If the audio hasn't loaded yet, canplaythrough will start it
      if (audioReadyRef.current) startListening(audio);
    } else if (previewUrl) {
      playPreview(previewUrl);
    }
  };

  const handleGiveUp = () => {
    autoReveal("give_up");
  };

  // Sends an answer for the server to check. The clock pauses meanwhile; if
  // the check fails (network, ACRCloud down) it isn't counted and resumes.
  const submitAnswer = async (method, send) => {
    if (resolvedRef.current || answerBusyRef.current) return;
    answerBusyRef.current = true;
    const remaining = Math.max(thinkEndRef.current - Date.now(), 0);
    clearAllTimers();
    setAnswerBusy(method);
    setError(null);
    try {
      const res = await send(getToken());
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(typeof errData.detail === "string" ? errData.detail : "Error al validar la respuesta");
      }
      const data = await res.json();
      if (resolvedRef.current) return;
      resolvedRef.current = true;
      playReveal();
      setAnswerResult(data.correct ? "correct" : "wrong");
      setAnswerMethod(method);
      setGuess(data.guess || data.heard || null);
      setSongInfo(data.song);
      setPhase(PHASES.REVEAL);
    } catch (err) {
      if (resolvedRef.current) return;
      setError(errorText(err));
      startThinkCountdown(remaining);
    } finally {
      answerBusyRef.current = false;
      setAnswerBusy(null);
    }
  };

  const handleAnswer = (track) => submitAnswer("typed", (token) =>
    fetch(`${API_URL}/game/answer`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ sessionToken: sessionTokenRef.current, trackId: track.id }),
    }));

  const handleHum = (blob, filename) => submitAnswer("hum", (token) => {
    const formData = new FormData();
    formData.append("sessionToken", sessionTokenRef.current);
    formData.append("audio", blob, filename);
    return fetch(`${API_URL}/game/hum`, {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: formData,
    });
  });

  const handleNextSong = async () => {
    clearAllTimers();
    stopAudio();
    setLoading(true);
    setError(null);
    try {
      const token = getToken();
      const url = songUrl();
      const res = await fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(typeof errData.detail === "string" ? errData.detail : "No pudimos traer una canción. Probá de nuevo.");
      }
      const data = await res.json();
      sessionTokenRef.current = data.sessionToken;
      resolvedRef.current = false;
      previewUrlRef.current = data.previewUrl;
      setPreviewUrl(data.previewUrl);
      setHumEnabled(!!data.humEnabled);
      setAnswerMethod(null);
      setGuess(null);
      setAnswerResult(null);
      setProgress(0);
      setThinkTime(100);
      setSongInfo(null);
      setPhase(PHASES.PLAYING);
      playPreview(data.previewUrl);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  };

  const toggleReveal = () => {
    const audio = audioRef.current;
    if (!audio) playReveal();
    else if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  };

  // Ends the run: the server saves it and returns the result to offer publishing it
  const handleFinish = async () => {
    clearAllTimers();
    stopAudio();
    setFinishing(true);
    setError(null);
    try {
      const token = getToken();
      const res = await fetch(`${API_URL}/game/solo/finish`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error("No se pudo terminar la partida");
      const data = await res.json();
      runActiveRef.current = false;
      setRunActive(false);
      handleChangeGenre();
      if (data.result) {
        setFinishedResult(data.result);
        setPhase(PHASES.FINISHED);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setFinishing(false);
    }
  };

  const handleChangeGenre = () => {
    clearAllTimers();
    stopAudio();
    setPhase(PHASES.GENRE_SELECT);
    setSongInfo(null);
    sessionTokenRef.current = null;
    previewUrlRef.current = null;
    setPreviewUrl(null);
    setAnswerMethod(null);
    setGuess(null);
    setAnswerResult(null);
    setProgress(0);
    setThinkTime(100);
  };

  // ── Render ──

  return (
    <div className="game-page">
      <div className="game-card">

        {/* GENRE SELECT */}
        {phase === PHASES.GENRE_SELECT && (
          <>
            <svg viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="game-icon-big">
              <path d="M9 18V5l12-2v13" />
              <circle cx="6" cy="18" r="3" />
              <circle cx="18" cy="16" r="3" />
            </svg>
            <h1>Modo Solitario</h1>
            <p className="subtitle">Escuchá un fragmento y adiviná la canción</p>

            <Link to="/game" className="game-back-link">Volver a salas</Link>

            {runActive && (
              <button className="btn game-btn-rindo" onClick={handleFinish} disabled={finishing}>
                {finishing ? "Terminando..." : "Terminar partida"}
              </button>
            )}

            {loadingGenres ? (
              <div className="game-loading-spinner"></div>
            ) : (
              <>
                <p className="game-genres-label">Elegí uno o más géneros:</p>
                <div className="game-genres-grid">
                  <button
                    className={`game-genre-card${selectedGenres.size === 0 ? " game-genre-selected" : ""}`}
                    aria-pressed={selectedGenres.size === 0}
                    onClick={() => setSelectedGenres(new Set())}
                  >
                    Todas
                  </button>
                  {genres && genres.map((g) => (
                    <button
                      key={g.id}
                      className={`game-genre-card${selectedGenres.has(g.id) ? " game-genre-selected" : ""}`}
                      aria-pressed={selectedGenres.has(g.id)}
                      onClick={() => toggleGenre(g.id)}
                    >
                      {g.name}
                    </button>
                  ))}
                </div>
                <button
                  className="btn btn-record"
                  onClick={handlePlay}
                  disabled={loading}
                  style={{ marginTop: "1rem" }}
                >
                  {loading ? "Cargando..." : "Jugar"}
                </button>
              </>
            )}

            {error && <p className="auth-error">{error}</p>}
          </>
        )}

        {/* PLAYING */}
        {phase === PHASES.PLAYING && (
          <>
            <div className="game-sound-wave">
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
            </div>
            <p className="game-prompt">Escuchando… tocá PARAR cuando sepas la canción</p>
            <div className="game-replay">
              <div className="game-progress-bar">
                <div className="game-progress-fill" style={{ width: `${progress}%` }}></div>
              </div>
            </div>
            {audioBlocked && (
              <button
                type="button"
                className="btn btn-record game-unmute"
                onClick={() => audioRef.current && startListening(audioRef.current)}
              >
                🔊 Tocá para escuchar
              </button>
            )}
            <button className="btn game-btn-parar" onClick={handleStop}>PARAR</button>
          </>
        )}

        {/* THINKING */}
        {phase === PHASES.THINKING && (
          <>
            <div className="game-listening">
              <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
              </svg>
            </div>
            <p className="game-prompt">¿Qué canción es?</p>
            <div className="game-replay">
              <div className="game-progress-bar game-progress-countdown">
                <div className="game-progress-fill" style={{ width: `${thinkTime}%` }}></div>
              </div>
              <ThinkTimer percent={thinkTime} paused={!!answerBusy} totalMs={THINK_MS} />
            </div>
            <AnswerInput
              onPick={handleAnswer}
              onHum={handleHum}
              humEnabled={humEnabled}
              busy={!!answerBusy}
              busyText={answerBusy === "hum" ? "Analizando tu tarareo..." : "Validando tu respuesta..."}
            />
            {error && <p className="auth-error">{error}</p>}
            <div className="game-thinking-buttons">
              <button className="btn btn-record" onClick={handleKeepListening} disabled={!!answerBusy}>Seguir escuchando</button>
              <button className="btn game-btn-rindo" onClick={handleGiveUp} disabled={!!answerBusy}>Me rindo</button>
            </div>
          </>
        )}

        {/* REVEAL */}
        {phase === PHASES.REVEAL && (
          <>
            <div className="game-result">
              {answerResult === "correct" ? (
                <div className="game-result-icon correct">
                  <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                    <polyline points="22 4 12 14.01 9 11.01" />
                  </svg>
                </div>
              ) : answerResult === "wrong" || answerResult === "timeout" ? (
                <div className="game-result-icon wrong">
                  <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="10" />
                    <line x1="15" y1="9" x2="9" y2="15" />
                    <line x1="9" y1="9" x2="15" y2="15" />
                  </svg>
                </div>
              ) : (
                <div className="game-result-icon reveal">
                  <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M9 18V5l12-2v13" />
                    <circle cx="6" cy="18" r="3" />
                    <circle cx="18" cy="16" r="3" />
                  </svg>
                </div>
              )}
              <p className="game-congrats">
                {answerResult === "correct" && "¡Correcto!"}
                {answerResult === "wrong" && "Incorrecto"}
                {answerResult === "timeout" && "Incorrecto: se acabó el tiempo"}
                {(answerResult === "give_up" || answerResult === null) && "La canción era:"}
              </p>
            </div>

            {answerResult === "correct" && answerMethod === "hum" && (
              <p className="game-round-notice">¡Te reconocimos por el tarareo!</p>
            )}
            {answerResult === "wrong" && (
              <p className="game-round-notice">
                {answerMethod === "hum"
                  ? (guess ? `Por tu tarareo escuchamos: ${guess.title} — ${guess.artist}` : "No reconocimos tu tarareo")
                  : guess && `Respondiste: ${guess.title} — ${guess.artist}`}
              </p>
            )}

            {songInfo && (
              <div className="game-song-card">
                {songInfo.cover && <img src={songInfo.cover} alt="" className="game-song-cover" />}
                <div className="game-song-info">
                  <span className="game-song-title">{songInfo.title}</span>
                  <span className="game-song-artist">{songInfo.artist}</span>
                  {songInfo.album && <span className="game-song-album">{songInfo.album}</span>}
                </div>
              </div>
            )}

            <div className={`game-sound-wave${revealPlaying ? "" : " paused"}`}>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
            </div>
            <button type="button" className="btn game-reveal-toggle" onClick={toggleReveal}>
              {revealPlaying ? "⏸ Pausar canción" : "▶ Escuchar canción"}
            </button>

            <div className="game-solo-actions">
              <button className="btn btn-record" onClick={handleNextSong} disabled={loading}>
                {loading ? "Cargando..." : "Siguiente canción"}
              </button>
              <button className="btn game-btn-rindo" onClick={handleChangeGenre}>
                Cambiar géneros
              </button>
              <button className="btn game-btn-rindo" onClick={handleFinish} disabled={finishing}>
                {finishing ? "Terminando..." : "Terminar partida"}
              </button>
            </div>

            {showHumBridge && (
              <p className="bridge">
                ¿Tenés otra canción en la cabeza?{" "}
                <Link to="/" className="auth-link">Tarareala y te decimos cuál es</Link>
              </p>
            )}

            {error && <p className="auth-error">{error}</p>}
          </>
        )}

        {/* FINISHED */}
        {phase === PHASES.FINISHED && finishedResult && (
          <>
            <svg viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="game-icon-big">
              <path d="M9 18V5l12-2v13" />
              <circle cx="6" cy="18" r="3" />
              <circle cx="18" cy="16" r="3" />
            </svg>
            <h1>Partida terminada</h1>
            <GameResultPrompt key={finishedResult.resultId} result={finishedResult} />
            <div className="game-solo-actions">
              <button className="btn btn-record" onClick={() => setPhase(PHASES.GENRE_SELECT)}>
                Jugar de nuevo
              </button>
              <Link to="/game" className="btn game-btn-rindo" style={{ textDecoration: "none", textAlign: "center" }}>
                Volver a salas
              </Link>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
