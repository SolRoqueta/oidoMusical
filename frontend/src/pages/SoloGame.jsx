import { useState, useRef, useCallback, useEffect, useId } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { stopGameAudio } from "../utils/gameAudio";
import VariantAnswer from "../components/VariantAnswer";
import GameResultPrompt from "../components/GameResultPrompt";
import TimerBar from "../components/TimerBar";
import { announceAchievements } from "../utils/achievements";
import { SOLO_VARIANTS, variantById, answerPrompt, answerPayload, decadeLabel, guessText, previewSrc } from "../utils/gameVariants";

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

// Solo's own module-level audio; multiplayer audio is stopped via stopGameAudio.
let _activeAudio = null;

export default function SoloGame() {
  // ?post=<id>: "Jugar esta canción" from a song post, its song is the first round (#58)
  const [searchParams, setSearchParams] = useSearchParams();
  const challengePostId = searchParams.get("post");
  const [phase, setPhase] = useState(PHASES.GENRE_SELECT);
  const [genres, setGenres] = useState(null);
  const [loadingGenres, setLoadingGenres] = useState(true);
  const [genresError, setGenresError] = useState(null);     // the genres didn't load: "Reintentar"
  const [retryingGenres, setRetryingGenres] = useState(false);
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
  const [revealError, setRevealError] = useState(null);      // /game/reveal failed: "Reintentar"
  const [retryingReveal, setRetryingReveal] = useState(false);
  // A run is every round since "Jugar" until "Terminar partida". The server counts
  // its hits; finishing returns the result to publish.
  const [runActive, setRunActive] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [finishedResult, setFinishedResult] = useState(null);
  const [variant, setVariant] = useState("normal");          // picked before playing (#80)
  const [roundVariant, setRoundVariant] = useState("normal"); // the current song's, as the server sent it
  const [roundSeconds, setRoundSeconds] = useState(PREVIEW_MS / 1000); // the listening bar's length
  // The listening audio couldn't play: "error" (play() rejected / load failed)
  // or "paused" (paused from outside, e.g. OS media controls). The bar stops
  // meanwhile and a "Reproducir" button retries from the user's gesture.
  const [audioIssue, setAudioIssue] = useState(null);
  const [introOver, setIntroOver] = useState(false);
  const [statusMsg, setStatusMsg] = useState(""); // polite live region (phase changes)
  const genresLabelId = useId();
  const variantsLabelId = useId();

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
  // The audible part is over and we paused the audio on purpose: from here on
  // the round clock runs in silence until roundMs (not an audio issue)
  const introOverRef = useRef(false);
  const mountedRef = useRef(false);     // false once the page unmounted: async work must bail out
  const headingRef = useRef(null);      // the current phase's heading, focused on phase change
  const prevPhaseRef = useRef(PHASES.GENRE_SELECT); // the first render doesn't move the focus
  const genresGridRef = useRef(null);   // focused once "Reintentar" loads the genres
  const retryAudioBtnRef = useRef(null); // "Reproducir"
  // "Reproducir" was pressed and the audio hasn't sounded yet: if it fails
  // again the focus goes back to the button (it unmounts meanwhile)
  const audioRetriedRef = useRef(false);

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
    const audio = new Audio(previewSrc(url));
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

  // Asks the server for the song of a round revealed without an answer. If it
  // fails the reveal screen shows the error and "Reintentar". Returns whether
  // it got the song.
  const fetchReveal = useCallback(async () => {
    const st = sessionTokenRef.current;
    if (!st) return false;
    // "Solo la intro" only had the first seconds: the reveal brings the whole preview
    const onlyIntro = previewSrc(previewUrlRef.current) !== previewUrlRef.current;
    const token = getToken();
    try {
      const res = await fetch(`${API_URL}/game/reveal?sessionToken=${encodeURIComponent(st)}`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error();
      const data = await res.json();
      // Not if the player already moved on to another song
      if (!mountedRef.current || sessionTokenRef.current !== st) return false;
      setSongInfo(data.song);
      setRevealError(null);
      if (onlyIntro && data.previewUrl) {
        previewUrlRef.current = data.previewUrl;
        playReveal();
      }
      return true;
    } catch {
      if (mountedRef.current && sessionTokenRef.current === st) {
        setRevealError("No se pudo mostrar la canción. Revisá tu conexión y reintentá.");
      }
      return false;
    }
  }, [playReveal]);

  // Reveals the song without an answer. `result` says why (see answerResult).
  const autoReveal = useCallback(async (result = null) => {
    if (resolvedRef.current || !mountedRef.current) return;
    resolvedRef.current = true;
    clearAllTimers();
    setAudioIssue(null);
    // "Solo la intro" only had the first seconds: the reveal brings the whole preview
    const onlyIntro = previewSrc(previewUrlRef.current) !== previewUrlRef.current;
    if (onlyIntro) stopAudio();
    else playReveal();
    setAnswerResult(result);
    setPhase(PHASES.REVEAL);
    await fetchReveal();
  }, [clearAllTimers, playReveal, stopAudio, fetchReveal]);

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

  // Pauses the audio because the audible part ("Solo la intro": 3s) is over.
  // The round clock keeps running: the pause handler ignores this one.
  const endIntro = useCallback((audio) => {
    introOverRef.current = true;
    setIntroOver(true);
    if (!audio.paused) audio.pause();
  }, []);

  // Opens a listening segment once the audio is actually sounding ("playing"),
  // so the bar never advances without sound (once the audible part is over it
  // runs in silence, see startListening). The song is revealed automatically
  // once the accumulated time reaches the round length (30s); the audio stops
  // after the audible part.
  const beginSegment = useCallback((audio) => {
    if (segmentStartRef.current !== null) return; // already counting
    audioRetriedRef.current = false; // a "Reproducir" retry worked
    if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
    segmentStartRef.current = Date.now();

    progressIntervalRef.current = setInterval(() => {
      const roundMs = roundMsRef.current;
      const listened = listenedMsRef.current + (Date.now() - segmentStartRef.current);
      setProgress(Math.min((listened / roundMs) * 100, 100));
      if (listened >= listenMsRef.current && !introOverRef.current) endIntro(audio);

      if (listened >= roundMs) {
        clearInterval(progressIntervalRef.current);
        progressIntervalRef.current = null;
        listenedMsRef.current = roundMs;
        segmentStartRef.current = null;
        audio.pause();
        autoReveal(null);
      }
    }, 100);
  }, [autoReveal, endIntro]);

  // Starts (or resumes) playing the listening audio. The bar starts on the
  // "playing" event; if play() is rejected (autoplay blocked, Safari) the
  // player gets a "Reproducir" button. Past the audible part there is nothing
  // to play: the round clock resumes in silence right away.
  const startListening = useCallback((audio) => {
    if (!mountedRef.current) return;
    setAudioIssue(null);
    if (introOverRef.current || listenedMsRef.current >= listenMsRef.current) {
      introOverRef.current = true;
      setIntroOver(true);
      beginSegment(audio);
      return;
    }
    audio.play().catch(() => {
      // PARAR / revealed / replaced in the meantime: the rejection is ours
      // (also the end of the intro pausing it before it started)
      if (!mountedRef.current || audioRef.current !== audio || pausedRef.current || resolvedRef.current || introOverRef.current) return;
      endSegment();
      setAudioIssue("error");
    });
  }, [beginSegment, endSegment]);

  // `fromGesture`: called from a click (the "Reproducir" retry), so play()
  // is called right away, inside the gesture, instead of on canplaythrough.
  const playPreview = useCallback((url, fromGesture = false) => {
    if (!mountedRef.current) return;
    stopAudio();
    listenedMsRef.current = 0;
    segmentStartRef.current = null;
    audioReadyRef.current = false;
    pausedRef.current = false;
    introOverRef.current = false;
    setIntroOver(false);

    const audio = new Audio(previewSrc(url));
    audioRef.current = audio;
    _activeAudio = audio;

    const isCurrent = () => mountedRef.current && audioRef.current === audio;

    // "Solo la intro": the audio stops once it played the audible part
    audio.addEventListener("timeupdate", () => {
      if (isCurrent() && audio.currentTime * 1000 >= listenMsRef.current) endIntro(audio);
    });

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
      if (isCurrent() && !introOverRef.current) endSegment();
    });
    audio.addEventListener("pause", () => {
      // Our own pauses (PARAR, reveal, stopAudio, end of the intro) and the
      // natural end are not issues; past the intro the round clock keeps going
      if (!isCurrent() || pausedRef.current || resolvedRef.current || audio.ended || introOverRef.current) return;
      endSegment();
      setAudioIssue("paused");
    });
    // The preview ran out before the round length was counted: reveal it as before
    audio.addEventListener("ended", () => {
      if (!isCurrent() || pausedRef.current || resolvedRef.current) return;
      endSegment();
      listenedMsRef.current = roundMsRef.current;
      setProgress(100);
      autoReveal(null);
    });

    audio.addEventListener("error", () => {
      // Past the intro the audio has nothing left to play: the round clock goes on
      if (!isCurrent() || introOverRef.current) return;
      endSegment();
      // Drop the failed audio so "Seguir escuchando" / "Reproducir" load the preview again
      audioRef.current = null;
      if (_activeAudio === audio) _activeAudio = null;
      audioReadyRef.current = false;
      if (!pausedRef.current && !resolvedRef.current) setAudioIssue("error");
    }, { once: true });

    audio.load();
    if (fromGesture) startListening(audio);
  }, [stopAudio, startListening, beginSegment, endSegment, endIntro, autoReveal]);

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
    if (phase === PHASES.PLAYING) {
      // A failed play is said by the alert region; a pause from outside and the
      // end of the intro only show up visually otherwise
      if (audioIssue === "paused") setStatusMsg("La canción se pausó. Tocá Reproducir para seguir escuchando.");
      else if (introOver) setStatusMsg("Se terminó la intro. Presioná PARAR cuando sepas la canción.");
      else if (audioIssue !== "error") {
        setStatusMsg(roundVariant === "normal"
          ? "Escuchando la canción"
          : `Escuchando la canción. ${variantById(roundVariant).label}: ${variantById(roundVariant).description}`);
      }
    } else if (phase === PHASES.THINKING) setStatusMsg(`${answerPrompt(roundVariant)} Tenés 30 segundos`);
    else if (phase === PHASES.REVEAL) {
      if (!songInfo) return;
      const song = `${songInfo.title} de ${songInfo.artist}`;
      if (answerResult === "correct") setStatusMsg(`¡Correcto! Era ${song}`);
      else if (answerResult === "wrong") setStatusMsg(`Incorrecto: era ${song}`);
      else if (answerResult === "timeout") setStatusMsg(`Se acabó el tiempo: era ${song}`);
      else setStatusMsg(`La canción era ${song}`);
    } else setStatusMsg("");
  }, [phase, answerResult, songInfo, roundVariant, audioIssue, introOver]);

  // "Reproducir" failed again: it's back, and so is the focus
  useEffect(() => {
    if (audioIssue && phase === PHASES.PLAYING && audioRetriedRef.current) {
      audioRetriedRef.current = false;
      // Only if the focus is still where the retry left it (not if the player moved on, e.g. to PARAR)
      const active = document.activeElement;
      if (!active || active === document.body || active.id === "contenido" || active === headingRef.current) retryAudioBtnRef.current?.focus();
    }
  }, [audioIssue, phase]);

  // Each phase's heading takes the focus (the button that was pressed is
  // gone). Not on THINKING: AnswerInput focuses its own input there (the
  // decade buttons have no input, so the heading takes it then too).
  useEffect(() => {
    if (prevPhaseRef.current === phase) return;
    prevPhaseRef.current = phase;
    if (phase !== PHASES.THINKING || roundVariant === "decade") headingRef.current?.focus();
  }, [phase, roundVariant]);

  // ── Fetch genres on mount ──

  // Returns whether the genres loaded; if not, the error stays with "Reintentar"
  const loadGenres = useCallback(async () => {
    try {
      const token = getToken();
      const res = await fetch(`${API_URL}/game/genres`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (!mountedRef.current) return false;
      setGenres(data.genres);
      setGenresError(null);
      return true;
    } catch {
      if (mountedRef.current) setGenresError("No se pudieron cargar los géneros.");
      return false;
    }
  }, []);

  useEffect(() => {
    async function load() {
      await loadGenres();
      if (mountedRef.current) setLoadingGenres(false);
    }
    load();
  }, [loadGenres]);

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
    setRevealError(null);
    setRoundVariant(data.variant || "normal");
    roundMsRef.current = (data.roundSeconds || PREVIEW_MS / 1000) * 1000;
    listenMsRef.current = (data.listenSeconds || PREVIEW_MS / 1000) * 1000;
    setRoundSeconds(roundMsRef.current / 1000);
  };

  const handlePlay = async () => {
    if (loading) return; // aria-disabled, not disabled: it keeps the focus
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
      if (mountedRef.current) setError(err.message);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  const handleStop = () => {
    clearAllTimers();
    setAudioIssue(null);
    audioRetriedRef.current = false;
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
    // The button unmounts: the focus waits on the heading (and comes back to
    // the button if it fails again)
    audioRetriedRef.current = true;
    headingRef.current?.focus();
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
      if (data.previewUrl) previewUrlRef.current = data.previewUrl;
      playReveal();
      setAnswerResult(data.correct ? "correct" : "wrong");
      setAnswerMethod(method);
      setGuess(data.guess || data.heard || null);
      setSongInfo(data.song);
      setPhase(PHASES.REVEAL);
      announceAchievements(data.achievements);
    } catch (err) {
      if (resolvedRef.current || !mountedRef.current) return;
      setError(err.message);
      startThinkCountdown(remaining);
    } finally {
      answerBusyRef.current = false;
      if (mountedRef.current) setAnswerBusy(null);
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
    if (loading) return; // aria-disabled, not disabled: it keeps the focus
    clearAllTimers();
    stopAudio();
    // The round's token stays until the next song arrives (startRound replaces
    // it): if this fails, the reveal's "Reintentar" still has it, and a reveal
    // still in flight shows this round's song; once replaced, it's ignored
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

  // "Reintentar" after /game/reveal failed: it stays (aria-disabled) while it
  // retries; with the song, the focus goes to the heading
  const handleRetryReveal = async () => {
    if (retryingReveal) return;
    setRetryingReveal(true);
    const ok = await fetchReveal();
    if (!mountedRef.current) return;
    setRetryingReveal(false);
    if (ok) headingRef.current?.focus();
  };

  // Same for the genres: with them loaded, the focus goes to their group
  const handleRetryGenres = async () => {
    if (retryingGenres) return;
    setRetryingGenres(true);
    const ok = await loadGenres();
    if (!mountedRef.current) return;
    setRetryingGenres(false);
    if (ok) genresGridRef.current?.focus();
  };

  // Ends the run: the server saves it and returns the result to offer publishing it
  const handleFinish = async () => {
    if (finishing) return; // aria-disabled, not disabled: it keeps the focus if it fails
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
      announceAchievements(data.achievements);
      handleChangeGenre();
      if (data.result) {
        setFinishedResult(data.result);
        setPhase(PHASES.FINISHED);
      } else {
        // Nothing to publish: back to (or still on) the genre screen, whose
        // "Terminar partida" is gone; there the phase effect may not move the focus
        headingRef.current?.focus();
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
    setRevealError(null);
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
            <p className="subtitle">Escuchá y adiviná la canción</p>

            <Link to="/game" className="game-back-link">Volver a salas</Link>

            {challengePostId && (
              <p className="game-challenge-notice">🎵 La primera canción es la de la publicación. Después siguen las de los géneros que elijas.</p>
            )}

            {runActive && (
              <button className="btn game-btn-rindo" onClick={handleFinish} aria-disabled={finishing ? "true" : undefined}>
                {finishing ? "Terminando..." : "Terminar partida"}
              </button>
            )}

            <p role="alert" className="sr-only">{genresError && !retryingGenres ? genresError : ""}</p>

            {loadingGenres ? (
              <div className="game-loading-spinner" role="status"><span className="sr-only">Cargando categorías…</span></div>
            ) : (
              <>
                <p className="game-genres-label" id={variantsLabelId}>Variante:</p>
                <div className="variant-options" role="group" aria-labelledby={variantsLabelId}>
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
                <p className="game-genres-label" id={genresLabelId}>Elegí uno o más géneros:</p>
                <div className="game-genres-grid" role="group" aria-labelledby={genresLabelId} ref={genresGridRef} tabIndex={-1}>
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
                {genresError && (
                  <>
                    <p className="auth-error" aria-hidden="true">{genresError}</p>
                    <button
                      type="button"
                      className="btn game-btn-rindo"
                      onClick={handleRetryGenres}
                      aria-disabled={retryingGenres ? "true" : undefined}
                    >
                      {retryingGenres ? "Reintentando…" : "Reintentar"}
                    </button>
                  </>
                )}
                <button
                  className="btn btn-record"
                  onClick={handlePlay}
                  aria-disabled={loading ? "true" : undefined}
                  style={{ marginTop: "1rem" }}
                >
                  {loading ? "Cargando..." : "Jugar"}
                </button>
              </>
            )}

            <p className={error ? "auth-error" : "sr-only"} role="alert">{error || ""}</p>
          </>
        )}

        {/* PLAYING */}
        {phase === PHASES.PLAYING && (
          <>
            <div className={`game-sound-wave${introOver ? " paused" : ""}`}>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
            </div>
            <h1 className="game-prompt" ref={headingRef} tabIndex={-1}>
              {introOver ? "Se terminó la intro: presioná PARAR cuando sepas la canción" : "Escuchando... presioná PARAR cuando sepas la canción"}
            </h1>
            {roundVariant !== "normal" && (
              <p className="variant-hint">
                <span aria-hidden="true">{variantById(roundVariant).emoji} </span>
                {variantById(roundVariant).label}: {variantById(roundVariant).description}
              </p>
            )}
            <div className="game-replay">
              <TimerBar
                percent={progress}
                remainingMs={roundSeconds * 1000 * (1 - progress / 100)}
                totalSeconds={roundSeconds}
                label="Tiempo de escucha"
              />
            </div>
            {audioIssue === "error" && (
              <p className="auth-error" aria-hidden="true">No se pudo reproducir la canción.</p>
            )}
            {audioIssue && (
              <button type="button" className="btn btn-record" onClick={handleRetryAudio} ref={retryAudioBtnRef}>Reproducir</button>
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
            <h1 className="game-prompt" ref={headingRef} tabIndex={-1}>{answerPrompt(roundVariant)}</h1>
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
            <VariantAnswer
              variant={roundVariant}
              onPick={handleAnswer}
              onHum={handleHum}
              humEnabled={humEnabled}
              busy={!!answerBusy}
              busyText={answerBusy === "hum" ? "Analizando tu tarareo..." : "Validando tu respuesta..."}
            />
            <p className={error ? "auth-error" : "sr-only"} role="alert">{error || ""}</p>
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
              <h1 className="game-congrats" ref={headingRef} tabIndex={-1}>
                {answerResult === "correct" && "¡Correcto!"}
                {answerResult === "wrong" && "Incorrecto"}
                {answerResult === "timeout" && "Incorrecto: se acabó el tiempo"}
                {(answerResult === "give_up" || answerResult === null) && "La canción era:"}
              </h1>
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

            <p role="alert" className="sr-only">{revealError && !retryingReveal ? revealError : ""}</p>
            {!songInfo && revealError && (
              <>
                <p className="auth-error" aria-hidden="true">{revealError}</p>
                <button
                  type="button"
                  className="btn game-btn-rindo"
                  onClick={handleRetryReveal}
                  aria-disabled={retryingReveal ? "true" : undefined}
                >
                  {retryingReveal ? "Reintentando…" : "Reintentar"}
                </button>
              </>
            )}

            {songInfo && (
              <div className="game-song-card">
                {songInfo.cover && <img src={songInfo.cover} alt="" className="game-song-cover" />}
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
            {audioIssue === "error" && (
              <p className="auth-error" aria-hidden="true">No se pudo reproducir la canción.</p>
            )}
            <button type="button" className="btn game-reveal-toggle" onClick={toggleReveal}>
              {revealPlaying ? "⏸ Pausar canción" : "▶ Escuchar canción"}
            </button>

            <div className="game-solo-actions">
              <button className="btn btn-record" onClick={handleNextSong} aria-disabled={loading ? "true" : undefined}>
                {loading ? "Cargando..." : "Siguiente canción"}
              </button>
              <button className="btn game-btn-rindo" onClick={handleChangeGenre}>
                Cambiar géneros o variante
              </button>
              <button className="btn game-btn-rindo" onClick={handleFinish} aria-disabled={finishing ? "true" : undefined}>
                {finishing ? "Terminando..." : "Terminar partida"}
              </button>
            </div>

            <p className={error ? "auth-error" : "sr-only"} role="alert">{error || ""}</p>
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
