import { useState, useRef, useCallback, useEffect, useId } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { stopGameAudio } from "./Game";
import AnswerInput from "../components/AnswerInput";
import GameResultPrompt from "../components/GameResultPrompt";
import TimerBar from "../components/TimerBar";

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
  // The listening audio couldn't play: "error" (play() rejected / load failed)
  // or "paused" (paused from outside, e.g. OS media controls). The bar stops
  // meanwhile and a "Reproducir" button retries from the user's gesture.
  const [audioIssue, setAudioIssue] = useState(null);
  const [statusMsg, setStatusMsg] = useState(""); // polite live region (phase changes)
  const genresLabelId = useId();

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
  const mountedRef = useRef(false);     // false once the page unmounted: async work must bail out
  const headingRef = useRef(null);      // the current phase's heading, focused on phase change
  const prevPhaseRef = useRef(PHASES.GENRE_SELECT); // the first render doesn't move the focus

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
    if (!mountedRef.current) return;
    stopAudio();
    const url = previewUrlRef.current;
    if (!url) return;
    const audio = new Audio(url);
    audio.loop = true;
    audio.addEventListener("play", () => setRevealPlaying(true));
    audio.addEventListener("playing", () => {
      if (audioRef.current === audio) setAudioIssue(null);
    });
    audio.addEventListener("pause", () => setRevealPlaying(false));
    audio.addEventListener("error", () => {
      if (audioRef.current !== audio || !mountedRef.current) return;
      // Drop it so "Escuchar canción" loads it again
      audioRef.current = null;
      if (_activeAudio === audio) _activeAudio = null;
      setRevealPlaying(false);
      setAudioIssue("error");
    }, { once: true });
    audioRef.current = audio;
    _activeAudio = audio;
    audio.play().catch(() => {
      if (audioRef.current !== audio || !mountedRef.current) return;
      setRevealPlaying(false);
      setAudioIssue("error");
    });
  }, [stopAudio]);

  // Reveals the song without an answer. `result` says why (see answerResult).
  const autoReveal = useCallback(async (result = null) => {
    if (resolvedRef.current || !mountedRef.current) return;
    resolvedRef.current = true;
    clearAllTimers();
    setAudioIssue(null);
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
      if (!mountedRef.current) return;
      setSongInfo(data.song);
    } catch (err) {
      if (!mountedRef.current) return;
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

  // Closes the current listening segment (the audio stopped sounding): its
  // time is added to the total and the bar stops.
  const endSegment = useCallback(() => {
    if (progressIntervalRef.current) {
      clearInterval(progressIntervalRef.current);
      progressIntervalRef.current = null;
    }
    if (segmentStartRef.current !== null) {
      listenedMsRef.current += Date.now() - segmentStartRef.current;
      segmentStartRef.current = null;
    }
  }, []);

  // Opens a listening segment once the audio is actually sounding ("playing"),
  // so the bar never advances without sound. The song is revealed
  // automatically once the accumulated listening time reaches 30s.
  const beginSegment = useCallback((audio) => {
    if (segmentStartRef.current !== null) return; // already counting
    if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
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

  // Starts (or resumes) playing the listening audio. The bar starts on the
  // "playing" event; if play() is rejected (autoplay blocked, Safari) the
  // player gets a "Reproducir" button.
  const startListening = useCallback((audio) => {
    if (!mountedRef.current) return;
    setAudioIssue(null);
    audio.play().catch(() => {
      // PARAR / revealed / replaced in the meantime: the rejection is ours
      if (!mountedRef.current || audioRef.current !== audio || pausedRef.current || resolvedRef.current) return;
      endSegment();
      setAudioIssue("error");
    });
  }, [endSegment]);

  // `fromGesture`: called from a click (the "Reproducir" retry), so play()
  // is called right away, inside the gesture, instead of on canplaythrough.
  const playPreview = useCallback((url, fromGesture = false) => {
    if (!mountedRef.current) return;
    stopAudio();
    listenedMsRef.current = 0;
    segmentStartRef.current = null;
    audioReadyRef.current = false;
    pausedRef.current = false;

    const audio = new Audio(url);
    audioRef.current = audio;
    _activeAudio = audio;

    const isCurrent = () => mountedRef.current && audioRef.current === audio;

    audio.addEventListener("canplaythrough", () => {
      if (!isCurrent()) return;
      audioReadyRef.current = true;
      // If the player already pressed PARAR, wait for "Seguir escuchando"
      if (!pausedRef.current && !fromGesture) startListening(audio);
    }, { once: true });

    // The bar only advances while the audio is really sounding
    audio.addEventListener("playing", () => {
      if (!isCurrent() || pausedRef.current || resolvedRef.current) return;
      setAudioIssue(null);
      beginSegment(audio);
    });
    audio.addEventListener("waiting", () => {
      if (isCurrent()) endSegment();
    });
    audio.addEventListener("pause", () => {
      // Our own pauses (PARAR, reveal, stopAudio) and the natural end are not issues
      if (!isCurrent() || pausedRef.current || resolvedRef.current || audio.ended) return;
      endSegment();
      setAudioIssue("paused");
    });
    // The preview ran out before the 30s were counted: reveal it as before
    audio.addEventListener("ended", () => {
      if (!isCurrent() || pausedRef.current || resolvedRef.current) return;
      endSegment();
      listenedMsRef.current = PREVIEW_MS;
      setProgress(100);
      autoReveal(null);
    });

    audio.addEventListener("error", () => {
      if (!isCurrent()) return;
      endSegment();
      // Drop the failed audio so "Seguir escuchando" / "Reproducir" load the preview again
      audioRef.current = null;
      if (_activeAudio === audio) _activeAudio = null;
      audioReadyRef.current = false;
      if (!pausedRef.current && !resolvedRef.current) setAudioIssue("error");
    }, { once: true });

    audio.load();
    if (fromGesture) startListening(audio);
  }, [stopAudio, startListening, beginSegment, endSegment, autoReveal]);

  // ── Cleanup on unmount ──

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      // Nothing async may start audio or touch state after this
      mountedRef.current = false;
      resolvedRef.current = true;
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

  // ── Phase announcements and focus ──

  // The polite live region says what changed; on the reveal it waits for the song
  useEffect(() => {
    if (phase === PHASES.PLAYING) setStatusMsg("Escuchando la canción");
    else if (phase === PHASES.THINKING) setStatusMsg("¿Qué canción es? Tenés 30 segundos");
    else if (phase === PHASES.REVEAL) {
      if (!songInfo) return;
      const song = `${songInfo.title} de ${songInfo.artist}`;
      if (answerResult === "correct") setStatusMsg(`¡Correcto! Era ${song}`);
      else if (answerResult === "wrong") setStatusMsg(`Incorrecto: era ${song}`);
      else if (answerResult === "timeout") setStatusMsg(`Se acabó el tiempo: era ${song}`);
      else setStatusMsg(`La canción era ${song}`);
    } else setStatusMsg("");
  }, [phase, answerResult, songInfo]);

  // Each phase's heading takes the focus (the button that was pressed is
  // gone). Not on THINKING: AnswerInput focuses its own input there.
  useEffect(() => {
    if (prevPhaseRef.current === phase) return;
    prevPhaseRef.current = phase;
    if (phase !== PHASES.THINKING) headingRef.current?.focus();
  }, [phase]);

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
        if (!mountedRef.current) return;
        setGenres(data.genres);
      } catch {
        if (mountedRef.current) setError("No se pudieron cargar los generos");
      } finally {
        if (mountedRef.current) setLoadingGenres(false);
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
    const qs = params.toString();
    return `${API_URL}/game/song${qs ? `?${qs}` : ""}`;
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
      if (!mountedRef.current) return;
      // The post's song is only for the first round (and isn't retried if it failed)
      if (challengePostId) setSearchParams({}, { replace: true });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(challengePostId && typeof errData.detail === "string" ? errData.detail : "No hay canciones disponibles");
      }
      const data = await res.json();
      if (!mountedRef.current) return;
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
      if (mountedRef.current) setError(err.message);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  const handleStop = () => {
    clearAllTimers();
    setAudioIssue(null);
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
      // play() right here, inside the click (Safari); if it hasn't loaded
      // yet it starts once it can, and the bar waits for "playing"
      startListening(audio);
    } else if (previewUrl) {
      playPreview(previewUrl, true);
    }
  };

  // "Reproducir" after the listening audio failed or was paused from outside:
  // retried from the click so the browser lets it play
  const handleRetryAudio = () => {
    setAudioIssue(null);
    const audio = audioRef.current;
    if (audio) startListening(audio);
    else if (previewUrlRef.current) playPreview(previewUrlRef.current, true);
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
      if (!mountedRef.current) return;
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(typeof errData.detail === "string" ? errData.detail : "Error al validar la respuesta");
      }
      const data = await res.json();
      if (resolvedRef.current || !mountedRef.current) return;
      resolvedRef.current = true;
      playReveal();
      setAnswerResult(data.correct ? "correct" : "wrong");
      setAnswerMethod(method);
      setGuess(data.guess || data.heard || null);
      setSongInfo(data.song);
      setPhase(PHASES.REVEAL);
    } catch (err) {
      if (resolvedRef.current || !mountedRef.current) return;
      setError(err.message);
      startThinkCountdown(remaining);
    } finally {
      answerBusyRef.current = false;
      if (mountedRef.current) setAnswerBusy(null);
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
    setAudioIssue(null);
    setLoading(true);
    setError(null);
    try {
      const token = getToken();
      const url = songUrl();
      const res = await fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!mountedRef.current) return;
      if (!res.ok) throw new Error("No hay canciones disponibles");
      const data = await res.json();
      if (!mountedRef.current) return;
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
      if (mountedRef.current) setError(err.message);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  const toggleReveal = () => {
    const audio = audioRef.current;
    if (!audio) playReveal();
    else if (audio.paused) {
      audio.play().catch(() => {
        if (audioRef.current === audio && mountedRef.current) setAudioIssue("error");
      });
    } else audio.pause();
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
      if (!mountedRef.current) return;
      if (!res.ok) throw new Error("No se pudo terminar la partida");
      const data = await res.json();
      if (!mountedRef.current) return;
      runActiveRef.current = false;
      setRunActive(false);
      handleChangeGenre();
      if (data.result) {
        setFinishedResult(data.result);
        setPhase(PHASES.FINISHED);
      }
    } catch (err) {
      if (mountedRef.current) setError(err.message);
    } finally {
      if (mountedRef.current) setFinishing(false);
    }
  };

  const handleChangeGenre = () => {
    clearAllTimers();
    stopAudio();
    setAudioIssue(null);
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
        <p role="status" className="sr-only">{statusMsg}</p>
        <p role="alert" className="sr-only">
          {audioIssue === "error" && (phase === PHASES.PLAYING || phase === PHASES.REVEAL)
            ? "No se pudo reproducir la canción."
            : ""}
        </p>

        {/* GENRE SELECT */}
        {phase === PHASES.GENRE_SELECT && (
          <>
            <svg viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="game-icon-big">
              <path d="M9 18V5l12-2v13" />
              <circle cx="6" cy="18" r="3" />
              <circle cx="18" cy="16" r="3" />
            </svg>
            <h1 ref={headingRef} tabIndex={-1}>Modo Solitario</h1>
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
                <p className="game-genres-label" id={genresLabelId}>Elegí uno o más géneros:</p>
                <div className="game-genres-grid" role="group" aria-labelledby={genresLabelId}>
                  <button
                    type="button"
                    className={`game-genre-card${selectedGenres.size === 0 ? " game-genre-selected" : ""}`}
                    onClick={() => setSelectedGenres(new Set())}
                    aria-pressed={selectedGenres.size === 0}
                  >
                    Todas
                  </button>
                  {genres && genres.map((g) => (
                    <button
                      type="button"
                      key={g.id}
                      className={`game-genre-card${selectedGenres.has(g.id) ? " game-genre-selected" : ""}`}
                      onClick={() => toggleGenre(g.id)}
                      aria-pressed={selectedGenres.has(g.id)}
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

            {error && <p className="auth-error" role="alert">{error}</p>}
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
            <h2 className="game-prompt" ref={headingRef} tabIndex={-1}>Escuchando... presiona PARAR cuando sepas la cancion</h2>
            <div className="game-replay">
              <TimerBar
                percent={progress}
                remainingMs={PREVIEW_MS * (1 - progress / 100)}
                totalSeconds={PREVIEW_MS / 1000}
                label="Tiempo de escucha"
              />
            </div>
            {audioIssue === "error" && (
              <p className="auth-error" aria-hidden="true">No se pudo reproducir la canción.</p>
            )}
            {audioIssue && (
              <button type="button" className="btn btn-record" onClick={handleRetryAudio}>Reproducir</button>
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
            <h2 className="game-prompt" ref={headingRef} tabIndex={-1}>¿Que cancion es?</h2>
            <div className="game-replay">
              <TimerBar
                percent={thinkTime}
                remainingMs={THINK_MS * (thinkTime / 100)}
                totalSeconds={THINK_MS / 1000}
                label="Tiempo para responder"
                barClassName="game-progress-countdown"
                showSeconds
                announceAt={[10, 5]}
              />
            </div>
            <AnswerInput
              onPick={handleAnswer}
              onHum={handleHum}
              humEnabled={humEnabled}
              busy={!!answerBusy}
              busyText={answerBusy === "hum" ? "Analizando tu tarareo..." : "Validando tu respuesta..."}
            />
            {error && <p className="auth-error" role="alert">{error}</p>}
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
              <h2 className="game-congrats" ref={headingRef} tabIndex={-1}>
                {answerResult === "correct" && "¡Correcto!"}
                {answerResult === "wrong" && "Incorrecto"}
                {answerResult === "timeout" && "Incorrecto: se acabo el tiempo"}
                {(answerResult === "give_up" || answerResult === null) && "La cancion era:"}
              </h2>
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
            {audioIssue === "error" && (
              <p className="auth-error" aria-hidden="true">No se pudo reproducir la canción.</p>
            )}
            <button type="button" className="btn game-reveal-toggle" onClick={toggleReveal}>
              {revealPlaying ? "⏸ Pausar canción" : "▶ Escuchar canción"}
            </button>

            <div className="game-solo-actions">
              <button className="btn btn-record" onClick={handleNextSong} disabled={loading}>
                {loading ? "Cargando..." : "Siguiente cancion"}
              </button>
              <button className="btn game-btn-rindo" onClick={handleChangeGenre}>
                Cambiar géneros
              </button>
              <button className="btn game-btn-rindo" onClick={handleFinish} disabled={finishing}>
                {finishing ? "Terminando..." : "Terminar partida"}
              </button>
            </div>

            {error && <p className="auth-error" role="alert">{error}</p>}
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
            <h1 ref={headingRef} tabIndex={-1}>Partida terminada</h1>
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
