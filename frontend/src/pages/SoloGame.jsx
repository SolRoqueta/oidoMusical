import { useState, useRef, useCallback, useEffect } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { stopGameAudio } from "./Game";
import VariantAnswer from "../components/VariantAnswer";
import GameResultPrompt from "../components/GameResultPrompt";
import { announceAchievements } from "../utils/achievements";
import { SOLO_VARIANTS, variantById, answerPrompt, answerPayload, decadeLabel, guessText } from "../utils/gameVariants";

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
  // ?post=<id>: "Jugar esta canción" from a song post, its song is the first round (#58)
  const [searchParams, setSearchParams] = useSearchParams();
  const challengePostId = searchParams.get("post");
  const [phase, setPhase] = useState(PHASES.GENRE_SELECT);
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
  // A run is every round since "Jugar" until "Terminar partida". The server counts
  // its hits; finishing returns the result to publish.
  const [runActive, setRunActive] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [finishedResult, setFinishedResult] = useState(null);
  const [variant, setVariant] = useState("normal");          // picked before playing (#80)
  const [roundVariant, setRoundVariant] = useState("normal"); // the current song's, as the server sent it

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
  // Round length and audible part of it, from the server ("Solo la intro" plays only the start)
  const roundMsRef = useRef(PREVIEW_MS);
  const listenMsRef = useRef(PREVIEW_MS);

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
      setError(err.message);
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
  // revealed automatically once the accumulated time reaches the round length
  // (30s); the audio stops after the audible part ("Solo la intro": 3s).
  const startListening = useCallback((audio) => {
    if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
    const roundMs = roundMsRef.current;
    const listenMs = listenMsRef.current;
    if (listenedMsRef.current < listenMs) audio.play().catch(() => {});
    segmentStartRef.current = Date.now();

    progressIntervalRef.current = setInterval(() => {
      const listened = listenedMsRef.current + (Date.now() - segmentStartRef.current);
      setProgress(Math.min((listened / roundMs) * 100, 100));
      if (listened >= listenMs) audio.pause();

      if (listened >= roundMs) {
        clearInterval(progressIntervalRef.current);
        progressIntervalRef.current = null;
        listenedMsRef.current = roundMs;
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
    audio.addEventListener("timeupdate", () => {
      if (audio.currentTime * 1000 >= listenMsRef.current) audio.pause();
    });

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
        setError("No se pudieron cargar los generos");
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
  const songUrl = (newRun = false, postId = null) => {
    const params = new URLSearchParams();
    selectedGenres.forEach((id) => params.append("genre_ids", id));
    if (newRun) params.append("new_run", "true");
    if (postId) params.append("post_id", postId);
    if (variant !== "normal") params.append("variant", variant);
    const qs = params.toString();
    return `${API_URL}/game/song${qs ? `?${qs}` : ""}`;
  };

  const startRound = (data) => {
    sessionTokenRef.current = data.sessionToken;
    resolvedRef.current = false;
    setRoundVariant(data.variant || "normal");
    roundMsRef.current = (data.roundSeconds || PREVIEW_MS / 1000) * 1000;
    listenMsRef.current = (data.listenSeconds || PREVIEW_MS / 1000) * 1000;
  };

  const handlePlay = async () => {
    setLoading(true);
    setError(null);
    try {
      const token = getToken();
      const url = songUrl(!runActiveRef.current, challengePostId);
      const res = await fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      // The post's song is only for the first round (and isn't retried if it failed)
      if (challengePostId) setSearchParams({}, { replace: true });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(challengePostId && typeof errData.detail === "string" ? errData.detail : "No hay canciones disponibles");
      }
      const data = await res.json();
      runActiveRef.current = true;
      setRunActive(true);
      startRound(data);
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
      setError(err.message);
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
      announceAchievements(data.achievements);
    } catch (err) {
      if (resolvedRef.current) return;
      setError(err.message);
      startThinkCountdown(remaining);
    } finally {
      answerBusyRef.current = false;
      setAnswerBusy(null);
    }
  };

  const handleAnswer = (pick) => submitAnswer("typed", (token) =>
    fetch(`${API_URL}/game/answer`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ sessionToken: sessionTokenRef.current, ...answerPayload(roundVariant, pick) }),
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
      if (!res.ok) throw new Error("No hay canciones disponibles");
      const data = await res.json();
      startRound(data);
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
      setError(err.message);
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
      announceAchievements(data.achievements);
      handleChangeGenre();
      if (data.result) {
        setFinishedResult(data.result);
        setPhase(PHASES.FINISHED);
      }
    } catch (err) {
      setError(err.message);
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
            <p className="subtitle">Escucha y adivina la cancion</p>

            <Link to="/game" className="game-back-link">Volver a salas</Link>

            {challengePostId && (
              <p className="game-challenge-notice">🎵 La primera canción es la de la publicación. Después siguen las de los géneros que elijas.</p>
            )}

            {runActive && (
              <button className="btn game-btn-rindo" onClick={handleFinish} disabled={finishing}>
                {finishing ? "Terminando..." : "Terminar partida"}
              </button>
            )}

            {loadingGenres ? (
              <div className="game-loading-spinner"></div>
            ) : (
              <>
                <p className="game-genres-label">Variante:</p>
                <div className="variant-options">
                  {SOLO_VARIANTS.map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      className={`game-mode-card variant-card${variant === v.id ? " game-mode-selected" : ""}`}
                      onClick={() => setVariant(v.id)}
                      aria-pressed={variant === v.id}
                    >
                      <span className="game-mode-emoji" aria-hidden="true">{v.emoji}</span>
                      <span className="game-mode-label">{v.label}</span>
                      <span className="game-mode-desc">{v.description}</span>
                    </button>
                  ))}
                </div>
                {variantById(variant).rule && <p className="variant-hint">{variantById(variant).rule}</p>}
                <p className="game-genres-label">Elegí uno o más géneros:</p>
                <div className="game-genres-grid">
                  <button
                    className={`game-genre-card${selectedGenres.size === 0 ? " game-genre-selected" : ""}`}
                    onClick={() => setSelectedGenres(new Set())}
                  >
                    Todas
                  </button>
                  {genres && genres.map((g) => (
                    <button
                      key={g.id}
                      className={`game-genre-card${selectedGenres.has(g.id) ? " game-genre-selected" : ""}`}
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
            <p className="game-prompt">Escuchando... presiona PARAR cuando sepas la cancion</p>
            {roundVariant !== "normal" && (
              <p className="variant-hint">{variantById(roundVariant).emoji} {variantById(roundVariant).label}: {variantById(roundVariant).description}</p>
            )}
            <div className="game-replay">
              <div className="game-progress-bar">
                <div className="game-progress-fill" style={{ width: `${progress}%` }}></div>
              </div>
            </div>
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
            <p className="game-prompt">{answerPrompt(roundVariant)}</p>
            <div className="game-replay">
              <div className="game-progress-bar game-progress-countdown">
                <div className="game-progress-fill" style={{ width: `${thinkTime}%` }}></div>
              </div>
            </div>
            <VariantAnswer
              variant={roundVariant}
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
                {answerResult === "timeout" && "Incorrecto: se acabo el tiempo"}
                {(answerResult === "give_up" || answerResult === null) && "La cancion era:"}
              </p>
            </div>

            {answerResult === "correct" && answerMethod === "hum" && (
              <p className="game-round-notice">¡Te reconocimos por el tarareo!</p>
            )}
            {answerResult === "wrong" && (
              <p className="game-round-notice">
                {answerMethod === "hum"
                  ? (guess ? `Por tu tarareo escuchamos: ${guess.title} — ${guess.artist}` : "No reconocimos tu tarareo")
                  : guess && `Respondiste: ${guessText(guess)}`}
              </p>
            )}

            {songInfo && (
              <div className="game-song-card">
                {songInfo.cover && <img src={songInfo.cover} alt="Cover" className="game-song-cover" />}
                <div className="game-song-info">
                  <span className="game-song-title">{songInfo.title}</span>
                  <span className="game-song-artist">{songInfo.artist}</span>
                  {songInfo.album && <span className="game-song-album">{songInfo.album}</span>}
                  {roundVariant === "decade" && songInfo.year && (
                    <span className="game-song-album">{songInfo.year} · los {decadeLabel(Math.floor(songInfo.year / 10) * 10)}</span>
                  )}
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
                {loading ? "Cargando..." : "Siguiente cancion"}
              </button>
              <button className="btn game-btn-rindo" onClick={handleChangeGenre}>
                Cambiar géneros o variante
              </button>
              <button className="btn game-btn-rindo" onClick={handleFinish} disabled={finishing}>
                {finishing ? "Terminando..." : "Terminar partida"}
              </button>
            </div>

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
