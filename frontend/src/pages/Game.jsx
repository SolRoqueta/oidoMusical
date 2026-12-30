import { useState, useRef, useEffect, useCallback } from "react";
import { useParams, Link, useNavigate } from "react-router-dom";
import { useAuth } from "../context/useAuth";
import { closeRoom } from "../utils/gameRooms";
import VariantAnswer from "../components/VariantAnswer";
import AnswerInput from "../components/AnswerInput";
import GameResultPrompt from "../components/GameResultPrompt";
import { announceAchievements } from "../utils/achievements";
import RoomInviteLink from "../components/RoomInviteLink";
import ConfirmDialog from "../components/ConfirmDialog";
import { gameAudio, stopGameAudio } from "../utils/gameAudio";
import { VARIANTS, variantById, answerPrompt, answerPayload, decadeLabel, guessText, previewSrc } from "../utils/gameVariants";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";
const WS_BASE = API_URL.replace(/^http/, "ws");


const PHASES = {
  CONNECTING: "CONNECTING",
  LOBBY: "LOBBY",
  PLAYING: "PLAYING",
  THINKING: "THINKING",
  WATCHING: "WATCHING",
  // "Tarareala vos" (#79): I hum / someone else hums / I guess / the others guess my hum
  HUMMING: "HUMMING",
  HUM_WAIT: "HUM_WAIT",
  GUESSING: "GUESSING",
  HUM_DONE: "HUM_DONE",
  ROUND_END: "ROUND_END",
  LEFT: "LEFT", // I left the room with "Salir de la sala"
  OFFLINE: "OFFLINE", // gave up reconnecting after RECONNECT_MAX_TRIES
  ERROR: "ERROR",
};

const PREVIEW_MS = 30000;
const THINK_MS = 30000; // time to type or hum the answer (the server sends the real value)
// Reconnect with exponential backoff: 2s, 4s, 8s, then 15s, up to 6 tries
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 15000;
const RECONNECT_MAX_TRIES = 6;
const TIMER_ANNOUNCE_S = [10, 5]; // the answer countdown is announced only at these seconds
const NOTICE_MS = 4000;
const HUM_MS = 45000;          // per hum attempt and to guess (the server sends the real values)
const HUM_PREVIEW_MS = 15000;  // how much of the song the hummer can listen to
// Close codes >= 4000 are rejections the server says retrying won't fix
const WS_CLOSE_FATAL = 4000;

// `eliminated`: the miss knocked them out (sudden death)
function wrongAnswerText(reason, name, isMe, guess, eliminated) {
  const text = missText(reason, name, isMe, guess);
  if (!eliminated) return text;
  return `${text}. ${isMe ? "Quedaste afuera de la partida" : `${name} quedó afuera`}`;
}

// `guess` is what they answered (a song, an artist or a decade), or what ACRCloud heard in the hum
function missText(reason, name, isMe, guess) {
  const said = guessText(guess);
  const humText = humMissText(reason, name, isMe);
  if (humText) return humText;
  if (isMe) {
    if (reason === "timeout") return "Se te acabó el tiempo";
    if (reason === "give_up") return "Te rendiste";
    if (reason === "hum") return said ? `Tu tarareo sonó a ${said}, pero no era` : "No reconocimos tu tarareo";
    return said ? `Te equivocaste: no era ${guess.decade ? "de " : ""}${said}` : "Te equivocaste";
  }
  if (reason === "timeout") return `A ${name} se le acabó el tiempo`;
  if (reason === "give_up") return `${name} se rindió`;
  if (reason === "disconnect") return `${name} se desconectó`;
  if (reason === "hum") return `${name} tarareó, pero no era la canción`;
  return said ? `${name} se equivocó: dijo ${said}` : `${name} se equivocó`;
}

// Why a "Tarareala vos" round ended without points; `name` is the hummer
function humMissText(reason, name, isMe) {
  switch (reason) {
    case "hum_failed": return isMe ? "No reconocimos la canción en tu tarareo: pasa el turno" : `No reconocimos el tarareo de ${name}: pasa el turno`;
    case "hum_timeout": return isMe ? "Se te acabó el tiempo para tararear" : `A ${name} se le acabó el tiempo para tararear`;
    case "hum_limit": return `El reconocedor no pudo escuchar a ${name} ahora: pasa el turno`;
    case "hum_original": return isMe ? "Sonó a la grabación original, no a un tarareo: pasa el turno" : `El tarareo de ${name} sonó a la grabación original: pasa el turno`;
    case "hummer_left": return isMe ? "Te desconectaste y pasó tu turno" : `${name} se desconectó y pasó su turno`;
    case "guess_timeout": return isMe ? "Nadie adivinó tu tarareo a tiempo" : `Nadie adivinó a tiempo el tarareo de ${name}`;
    case "no_guesses": return isMe ? "Nadie adivinó tu tarareo" : `Nadie adivinó el tarareo de ${name}`;
    default: return null;
  }
}

function attemptsText(n) {
  return n === 1 ? "un intento" : `${n} intentos`;
}

// Shown in the lobby to every player until the creator starts the game
const GAME_RULES = [
  "Suena un fragmento de una canción (hasta 30 segundos).",
  "Si sabés cuál es, apretá PARAR: la canción se pausa para todos.",
  "Tenés 30 segundos para responder: escribí el nombre y elegí la canción entre las sugerencias, o tarareala con el micrófono.",
  "Si acertás, sumás 1 punto y termina la ronda.",
  "Si te equivocás, se te acaba el tiempo o te rendís, perdés tu PARAR en esa ronda y la canción sigue para los demás.",
  "\"Seguir escuchando\" retoma la canción, pero también gasta tu PARAR de esa ronda.",
  "Si nadie adivina, se muestra la canción. Gana quien sume más puntos.",
];

// "Tarareala vos" replaces the usual rules
const HUM_IT_RULES = [
  "En cada ronda le toca tararear a un jugador, por turnos. Solo él ve la canción y puede escuchar un pedacito para recordarla.",
  "Tiene 45 segundos para grabar su tarareo. Si el reconocedor no encuentra la canción, tiene un intento más; si tampoco, pasa el turno.",
  "Cuando el tarareo vale, los demás lo escuchan (en persona, en vivo) y tienen 45 segundos para escribir la canción. Cada uno tiene 2 intentos.",
  "El primero que adivina suma 2 puntos y el que tarareó suma 1. Gana quien sume más puntos.",
];

// Game modes the creator picks in the lobby (server values: "in_person" | "online")
const MODES = [
  {
    id: "in_person",
    emoji: "🔊",
    label: "En persona",
    description: "Están todos juntos en el mismo lugar. La música suena solo en el dispositivo del creador y el resto juega sin sonido.",
  },
  {
    id: "online",
    emoji: "🎧",
    label: "En línea",
    description: "Cada uno juega desde su casa. La música suena en el dispositivo de cada jugador.",
  },
];

function modeNotice(mode, creatorName, amCreator) {
  if (mode === "in_person") {
    return amCreator
      ? "La música va a sonar solo en tu dispositivo: subí el volumen para que todos escuchen."
      : `La música va a sonar solo en el dispositivo de ${creatorName}. El tuyo queda en silencio.`;
  }
  return "La música va a sonar en el dispositivo de cada jugador.";
}

// Temporary notification when another player joins, leaves, drops or comes back
function playerEventText(event, name) {
  if (event === "joined") return `${name} entró a la sala`;
  if (event === "disconnected") return `${name} se desconectó`;
  if (event === "reconnected") return `${name} volvió a la sala`;
  // "left", and "timeout" (didn't come back within the reconnect grace period)
  return `${name} salió de la sala`;
}

function songText(song) {
  return song ? `${song.title} de ${song.artist}` : "";
}

// Screen reader summary when the game ends (back to the lobby)
function gameEndText(scores) {
  const top = scores.length ? scores[0].score : 0;
  if (!top) return "Terminó la partida";
  const leaders = scores.filter((s) => s.score === top).map((s) => s.username);
  const pts = `${top} punto${top !== 1 ? "s" : ""}`;
  return leaders.length === 1
    ? `Terminó la partida. Ganó ${leaders[0]} con ${pts}`
    : `Terminó la partida. Empataron ${leaders.join(" y ")} con ${pts}`;
}

function gameOverText(winnerName, isMe, isMatch) {
  if (!winnerName) return "Quedaron todos afuera";
  if (isMatch) return isMe ? "¡Ganaste el partido y pasás de ronda!" : `¡${winnerName} ganó el partido!`;
  return isMe ? "¡Ganaste la muerte súbita!" : `¡${winnerName} ganó la muerte súbita!`;
}

// Why a tournament match (#81) ended, besides the score
const MATCH_REASON_TEXT = { coin: "Empataron: se definió por sorteo.", forfeit: "Fue por abandono." };

// What the leave button does: "close" ends the room for everyone (creator),
// "forfeit" loses the unfinished tournament match; only those ask first.
const LEAVE_TEXT = { close: "Cerrar la sala", forfeit: "Abandonar el partido", leave: "Salir de la sala" };
// Phases with no leave button and nothing left to leave from
const NO_LEAVE_PHASES = new Set([PHASES.CONNECTING, PHASES.OFFLINE, PHASES.LOBBY, PHASES.LEFT, PHASES.ERROR]);

function getToken() {
  return localStorage.getItem("oidoMusical_token");
}

export default function Game() {
  const { user } = useAuth();
  const { roomId } = useParams();
  const navigate = useNavigate();
  const [creatorId, setCreatorId] = useState(null);
  const isAdmin = user?.id === creatorId;

  const [phase, setPhase] = useState(PHASES.CONNECTING);
  const [players, setPlayers] = useState([]);
  const [error, setError] = useState(null);
  const [songInfo, setSongInfo] = useState(null);
  const [progress, setProgress] = useState(0);
  const [thinkTime, setThinkTime] = useState(100);
  const [scores, setScores] = useState([]);
  const [stopperName, setStopperName] = useState(null);
  const [roundResult, setRoundResult] = useState(null); // "won" | "lost"
  const [winnerName, setWinnerName] = useState(null);
  const [canStop, setCanStop] = useState(true);
  const [genres, setGenres] = useState(null);
  const [selectedGenres, setSelectedGenres] = useState(new Set());
  const [loadingGenres, setLoadingGenres] = useState(false);
  const [humEnabled, setHumEnabled] = useState(false);     // ACRCloud available for hummed answers
  const [answerBusy, setAnswerBusy] = useState(false);     // my answer is being checked by the server
  const [checkingName, setCheckingName] = useState(null);  // whose hum is being analyzed (clock paused)
  const [winMethod, setWinMethod] = useState(null);        // "typed" | "hum"
  const [roundNotice, setRoundNotice] = useState(null);    // "X se equivocó", etc.
  const [revealPlaying, setRevealPlaying] = useState(false); // round-end song playing
  const [mode, setMode] = useState("online");             // "in_person" | "online", picked by the creator
  const [toasts, setToasts] = useState([]);                // [{ id, text, good }] player join/leave notices
  const [gameResult, setGameResult] = useState(null);      // my result when the game ended (game_result)
  const [challenge, setChallenge] = useState(false);       // the first round is a post's song (#58)
  const [roomClosed, setRoomClosed] = useState(false);     // the error is the room closing: retrying won't help
  const [announcement, setAnnouncement] = useState(null);  // { id, text } for screen readers
  const [reconnectAttempt, setReconnectAttempt] = useState(0); // > 0 while reconnecting
  const offline = reconnectAttempt > 0;
  const [variant, setVariant] = useState("normal");        // game variant (#80), picked by the creator
  const [eliminated, setEliminated] = useState(false);     // I'm out of this sudden death game
  const [gameOver, setGameOver] = useState(null);          // sudden death or match ended: { winnerId, winnerName, reason? }
  const [match, setMatch] = useState(null);                // tournament match (#81): { tournamentId, matchId, rounds, done }
  const [humAvailable, setHumAvailable] = useState(true);  // ACRCloud configured ("Tarareala vos" needs it)
  // "Tarareala vos" turn: { hummerId, hummerName, attemptsLeft, relay, clipId, triesLeft, song?, previewUrl? }
  const [humTurn, setHumTurn] = useState(null);
  const [humWin, setHumWin] = useState(null);              // round won: { hummerName, points, hummerPoints }
  const [humAudioPlaying, setHumAudioPlaying] = useState(false); // the hummer's preview or the relayed hum
  const [humClipReady, setHumClipReady] = useState(false);
  const [humClipError, setHumClipError] = useState(false);
  const [humRecording, setHumRecording] = useState(false); // I'm recording my hum: no preview meanwhile
  const [roundSeconds, setRoundSeconds] = useState(PREVIEW_MS / 1000); // round length, for the bar's ARIA values
  const [thinkTotalMs, setThinkTotalMs] = useState(THINK_MS);        // the countdown's full length (answer or hum)
  const [confirmLeave, setConfirmLeave] = useState(null);  // "close" | "forfeit" being confirmed
  const [pendingNav, setPendingNav] = useState(null);      // in-app link held until the leave is confirmed
  const [autoplayBlocked, setAutoplayBlocked] = useState(false); // the browser blocked the round's audio
  const [audioFailed, setAudioFailed] = useState(false); // the round's audio couldn't load: the round goes on silent

  const wsRef = useRef(null);
  const audioRef = useRef(null);
  const progressIntervalRef = useRef(null);
  const thinkIntervalRef = useRef(null);
  const reconnectTimeoutRef = useRef(null);
  const fatalRef = useRef(false); // set when the server rejected us for good: stop reconnecting
  const leftRef = useRef(false);  // I pressed "Salir de la sala": ignore the room closing after it
  const toastIdRef = useRef(0);
  const toastTimersRef = useRef(new Set());
  const announceIdRef = useRef(0);
  const reconnectTriesRef = useRef(0);
  const retryConnectRef = useRef(null); // set by the socket effect: "Reintentar" after giving up
  const phaseHeadingRef = useRef(null); // the current phase's heading, focused on phase change
  const prevPhaseRef = useRef(PHASES.CONNECTING);
  const userRef = useRef(user);
  useEffect(() => { userRef.current = user; }, [user]);
  const modeRef = useRef("online");
  const creatorIdRef = useRef(null);
  // Round length and audible part of it, from the server ("Solo la intro" plays only the start)
  const roundMsRef = useRef(PREVIEW_MS);
  const listenMsRef = useRef(PREVIEW_MS);
  const humClipUrlRef = useRef(null); // object URL of the relayed hum
  const humClipIdRef = useRef(null);  // the clip being loaded or shown; a late response for another is dropped
  const blockedAudioRef = useRef(null); // { audio, startedAt, offsetMs, listenMs } of the blocked round audio
  const lateAudioRef = useRef(null);    // blocked audio played after its window: the round clock doesn't cut it
  const failedAudioRef = useRef(null);  // { url, startedAt, offsetMs } of the round audio that failed to load

  // In person, the song only plays on the creator's device
  const canHearAudio = useCallback(() => {
    if (modeRef.current !== "in_person") return true;
    const u = userRef.current;
    return !!u && u.id === creatorIdRef.current;
  }, []);

  // ── Audio helpers ──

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
    blockedAudioRef.current = null;
    setAutoplayBlocked(false);
    failedAudioRef.current = null;
    setAudioFailed(false);
    audioRef.current = null;
    setHumAudioPlaying(false);
  }, []);

  const dropHumClip = useCallback(() => {
    if (humClipUrlRef.current) URL.revokeObjectURL(humClipUrlRef.current);
    humClipUrlRef.current = null;
    humClipIdRef.current = null;
    setHumClipReady(false);
    setHumClipError(false);
  }, []);

  // The hummer's preview (capped at HUM_PREVIEW_MS) or the relayed hum, on this device
  // even in person: it's the hummer's own reminder, or the guessers' clip.
  const playHumAudio = useCallback((url, maxMs) => {
    stopGameAudio();
    const audio = new Audio(url);
    audioRef.current = audio;
    gameAudio.current = audio;
    audio.addEventListener("play", () => setHumAudioPlaying(true));
    audio.addEventListener("pause", () => setHumAudioPlaying(false));
    audio.addEventListener("ended", () => setHumAudioPlaying(false));
    if (maxMs) {
      audio.addEventListener("timeupdate", () => {
        if (audio.currentTime * 1000 >= maxMs) audio.pause();
      });
    }
    audio.play().catch(() => setHumAudioPlaying(false));
  }, []);

  // Screen reader announcement (the live region swaps a keyed child, so the
  // same text twice in a row is read again)
  const announce = useCallback((text) => {
    if (!text) return;
    setAnnouncement({ id: ++announceIdRef.current, text });
  }, []);

  const loadHumClip = useCallback(async (clipId) => {
    humClipIdRef.current = clipId;
    setHumClipError(false);
    try {
      const token = getToken();
      const res = await fetch(`${API_URL}/game/rooms/${roomId}/hum-clip?clip=${encodeURIComponent(clipId)}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error();
      const blob = await res.blob();
      if (humClipIdRef.current !== clipId) return;
      if (humClipUrlRef.current) URL.revokeObjectURL(humClipUrlRef.current);
      humClipUrlRef.current = URL.createObjectURL(blob);
      setHumClipReady(true);
      playHumAudio(humClipUrlRef.current);
    } catch {
      if (humClipIdRef.current === clipId) {
        setHumClipError(true);
        announce("No se pudo cargar el tarareo");
      }
    }
  }, [roomId, playHumAudio, announce]);

  const handleHumRecording = (recording) => {
    setHumRecording(recording);
    if (recording) stopAudio();
  };

  // Plays the preview starting at `offset` seconds (used to resume after
  // "Seguir escuchando"). The round never lasts more than its length (30s),
  // and the audio stops after the audible part ("Solo la intro": 3s).
  // `clockFrom` (retrying a failed load): when the round clock started at `offset`;
  // the clock keeps that reference instead of starting when the audio loads.
  const playPreview = useCallback((url, offset = 0, clockFrom = null) => {
    stopGameAudio();
    audioRef.current = null;
    blockedAudioRef.current = null;
    lateAudioRef.current = null;
    setAutoplayBlocked(false);
    failedAudioRef.current = null;
    setAudioFailed(false);
    const roundMs = roundMsRef.current;
    const listenMs = listenMsRef.current;
    const offsetMs = Math.max(offset, 0) * 1000;
    const nowMs = offsetMs + (clockFrom === null ? 0 : Date.now() - clockFrom);
    setProgress(Math.min((nowMs / roundMs) * 100, 100));
    if (nowMs >= roundMs) return;

    let clockStart = clockFrom; // when the round clock (progress bar) was at offsetMs
    let clockRunning = false;
    const runProgress = (audio) => {
      if (clockStart === null) clockStart = Date.now();
      const startTime = clockStart;
      clockRunning = true;
      if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
      progressIntervalRef.current = setInterval(() => {
        const listened = offsetMs + (Date.now() - startTime);
        setProgress(Math.min((listened / roundMs) * 100, 100));
        if (audio && listened >= listenMs && lateAudioRef.current !== audio) audio.pause();

        if (listened >= roundMs) {
          clearInterval(progressIntervalRef.current);
          progressIntervalRef.current = null;
          if (audio) audio.pause();
        }
      }, 100);
    };

    // In person, devices other than the creator's only show the progress bar
    if (!canHearAudio() || (clockFrom === null && offsetMs >= listenMs)) {
      runProgress(null);
      return;
    }
    // Retrying: the round clock keeps going while the audio loads
    if (clockFrom !== null) runProgress(null);

    const audio = new Audio(previewSrc(url));
    audioRef.current = audio;
    gameAudio.current = audio;
    audio.addEventListener("timeupdate", () => {
      if (audio.currentTime * 1000 >= listenMs) audio.pause();
    });

    audio.addEventListener("canplaythrough", () => {
      // The round may have moved on (someone stopped) before the audio loaded
      if (gameAudio.current !== audio) return;
      // Retried past the audible part ("Solo la intro"): play the part that was
      // missed, like handleUnblockAudio; the round clock doesn't cut it.
      const atMs = offsetMs + (clockStart === null ? 0 : Date.now() - clockStart);
      if (atMs >= roundMsRef.current) return; // the round ran out while it loaded
      const late = atMs >= listenMs;
      if (late) lateAudioRef.current = audio;
      const fromMs = late ? offsetMs : atMs;
      if (fromMs > 0) audio.currentTime = fromMs / 1000;
      const startedAt = clockStart ?? Date.now();
      audio.play().catch((err) => {
        if (err?.name !== "NotAllowedError" || gameAudio.current !== audio) return;
        blockedAudioRef.current = { audio, startedAt, offsetMs, listenMs };
        setAutoplayBlocked(true);
      });
      runProgress(audio);
    }, { once: true });

    // The audio couldn't load: say so and keep the round clock going without it
    // (PARAR still works), with a way to try loading it again.
    audio.addEventListener("error", () => {
      if (gameAudio.current !== audio) return;
      if (!clockRunning) runProgress(null);
      failedAudioRef.current = { url, startedAt: clockStart, offsetMs };
      setAudioFailed(true);
    }, { once: true });

    audio.load();
  }, [canHearAudio]);

  // Countdown bar for the THINKING phase. `remainingMs` < THINK_MS when
  // syncing after a reconnect.
  const startThinkCountdown = useCallback((remainingMs = THINK_MS, totalMs = THINK_MS) => {
    if (thinkIntervalRef.current) clearInterval(thinkIntervalRef.current);
    const startTime = Date.now();
    setThinkTotalMs(totalMs);
    setThinkTime(Math.max((remainingMs / totalMs) * 100, 0));
    // Only announce the marks still ahead (a resumed clock may start below 10 s)
    let pending = TIMER_ANNOUNCE_S.filter((s) => s * 1000 < remainingMs);
    thinkIntervalRef.current = setInterval(() => {
      const left = remainingMs - (Date.now() - startTime);
      setThinkTime(Math.max((left / totalMs) * 100, 0));
      const due = pending.filter((s) => left <= s * 1000);
      if (due.length) {
        pending = pending.filter((s) => left > s * 1000);
        if (left > 0) announce(`Quedan ${Math.min(...due)} segundos`);
      }
      if (left <= 0) {
        clearInterval(thinkIntervalRef.current);
        thinkIntervalRef.current = null;
      }
    }, 100);
  }, [announce]);

  // Round end: the song plays in a loop until the next round (pausable)
  const playSongLoop = useCallback((url) => {
    stopGameAudio();
    setRevealPlaying(false);
    if (!canHearAudio()) return;
    const audio = new Audio(previewSrc(url));
    audio.loop = true;
    audio.addEventListener("play", () => setRevealPlaying(true));
    audio.addEventListener("pause", () => setRevealPlaying(false));
    audioRef.current = audio;
    gameAudio.current = audio;
    audio.play().catch(() => setRevealPlaying(false));
  }, [canHearAudio]);

  // The round keeps its clock: resume the audio where the round is now. If the
  // audible part is already over ("Solo la intro"), play the part that was missed:
  // the timeupdate listener still stops it at listenMs.
  const handleUnblockAudio = () => {
    const blocked = blockedAudioRef.current;
    blockedAudioRef.current = null;
    setAutoplayBlocked(false);
    phaseHeadingRef.current?.focus();
    if (!blocked || gameAudio.current !== blocked.audio) return;
    const atMs = blocked.offsetMs + (Date.now() - blocked.startedAt);
    const late = atMs >= blocked.listenMs;
    if (late) lateAudioRef.current = blocked.audio;
    blocked.audio.currentTime = (late ? blocked.offsetMs : atMs) / 1000;
    blocked.audio.play().catch(() => {
      if (gameAudio.current !== blocked.audio) return;
      blockedAudioRef.current = late ? blocked : { ...blocked, startedAt: Date.now(), offsetMs: atMs };
      setAutoplayBlocked(true);
    });
  };

  // Load the failed round audio again, where the round is now
  const handleRetryAudio = () => {
    const failed = failedAudioRef.current;
    phaseHeadingRef.current?.focus();
    if (!failed) return;
    playPreview(failed.url, failed.offsetMs / 1000, failed.startedAt);
  };

  const toggleReveal = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  };

  const showToast = useCallback((text, good) => {
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev, { id, text, good }]);
    const timer = setTimeout(() => {
      toastTimersRef.current.delete(timer);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, NOTICE_MS);
    toastTimersRef.current.add(timer);
  }, []);

  // ── Fetch genres for lobby ──

  const fetchGenres = useCallback(async () => {
    if (genres) return;
    setLoadingGenres(true);
    try {
      const token = getToken();
      const res = await fetch(`${API_URL}/game/genres`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error();
      const data = await res.json();
      setGenres(data.genres);
    } catch {
      // Silently fail
    } finally {
      setLoadingGenres(false);
    }
  }, [genres]);

  // ── WebSocket send helper ──

  const wsSend = useCallback((msg) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  }, []);

  // ── WebSocket connection ──

  useEffect(() => {
    const token = getToken();
    if (!token) {
      setError("No autenticado");
      setPhase(PHASES.ERROR);
      return;
    }

    let previewUrlRef = null;
    let pageHidden = false;
    // Set once the server accepted me in the room during this mount, so the
    // StrictMode dev re-mount (socket still CONNECTING) never closes the room.
    let joined = false;
    let amCreator = false;
    let roundNo = 0;      // round of the current game, null if unknown (joined mid-game or reconnected)
    let lastScores = [];  // for the end-of-game announcement
    const toastTimers = toastTimersRef.current;

    function applyVariant(data) {
      if ("humAvailable" in data) setHumAvailable(!!data.humAvailable);
      if (!data.variant) return;
      setVariant(data.variant);
      roundMsRef.current = (data.roundSeconds || PREVIEW_MS / 1000) * 1000;
      listenMsRef.current = (data.listenSeconds || PREVIEW_MS / 1000) * 1000;
      setRoundSeconds(roundMsRef.current / 1000);
    }

    function applyPlayers(list) {
      setPlayers(list);
      setScores((prev) => prev.filter((s) => list.some((p) => p.id === s.id)));
      const creator = list.find((p) => p.isCreator);
      if (creator) {
        creatorIdRef.current = creator.id;
        setCreatorId(creator.id);
      }
      amCreator = !!creator && !!userRef.current && creator.id === userRef.current.id;
      const u = userRef.current;
      if (u) {
        const me = list.find((p) => p.id === u.id);
        if (me) {
          setCanStop(me.canStop);
          setEliminated(!!me.eliminated);
        }
      }
    }

    // A "Tarareala vos" phase: hum_turn / hum_valid messages and the state sync
    function applyHumPhase(data, guessing) {
      const u = userRef.current;
      const isMe = !!u && data.hummerId === u.id;
      setPhase(guessing ? (isMe ? PHASES.HUM_DONE : PHASES.GUESSING) : (isMe ? PHASES.HUMMING : PHASES.HUM_WAIT));
      setHumTurn({
        hummerId: data.hummerId,
        hummerName: data.hummerName,
        attemptsLeft: data.attemptsLeft,
        relay: !!data.relay,
        clipId: data.clipId || null,
        triesLeft: data.triesLeft || 0,
        song: data.song || null,
        previewUrl: data.previewUrl || null,
      });
      setSongInfo(null);
      setRoundResult(null);
      setHumWin(null);
      setAnswerBusy(false);
      setHumRecording(false);
      setStopperName(data.hummerName);
      if (data.previewUrl) previewUrlRef = data.previewUrl;
      const totalMs = (data.phaseSeconds || HUM_MS / 1000) * 1000;
      const remainingMs = (data.remaining ?? totalMs / 1000) * 1000;
      if (data.checking) {
        setCheckingName(data.hummerName);
        setThinkTotalMs(totalMs);
        setThinkTime(Math.max((remainingMs / totalMs) * 100, 0));
      } else {
        setCheckingName(null);
        startThinkCountdown(remainingMs, totalMs);
      }
      if (guessing && !isMe && data.relay && data.clipId) loadHumClip(data.clipId);
    }

    function applyRoundEnd(data) {
      const u = userRef.current;
      if (data.previewUrl) previewUrlRef = data.previewUrl;
      dropHumClip();
      setHumTurn(null);
      setHumRecording(false);
      setHumWin(data.type === "round_won" && data.hummerName
        ? { hummerName: data.hummerName, points: data.points, hummerPoints: data.hummerPoints }
        : null);
      setPhase(PHASES.ROUND_END);
      setSongInfo(data.song);
      setScores(data.scores);
      if (data.scores) lastScores = data.scores;
      setAnswerBusy(false);
      setCheckingName(null);
      setGameOver(data.type === "game_over"
        ? { winnerId: data.winnerId, winnerName: data.winnerName, reason: data.reason }
        : data.matchOver ?? null);
      if (data.matchOver || data.match) setMatch((m) => m && { ...m, done: true });
      if (data.type === "round_won") {
        setRoundResult("won");
        setWinnerName(data.winnerName);
        setWinMethod(data.method || null);
        setRoundNotice(null);
      } else {
        setRoundResult("lost");
        setWinnerName(null);
        setWinMethod(null);
        setRoundNotice(roundEndNotice(data, u));
      }
    }

    // Why a round ended without a winner (null if it just ran out)
    function roundEndNotice(data, u) {
      // A tournament match's own game_over carries the match outcome (e.g. forfeit) as its reason, not a miss
      if (data.type === "game_over" && data.match) return null;
      const mine = !!u && data.userId === u.id;
      return (data.reason === "hum_limit" || data.reason === "hum_original") && mine && data.message
        ? data.message
        : data.reason ? wrongAnswerText(data.reason, data.username, mine, data.guess, data.eliminated) : null;
    }

    // Screen reader summary of a round end (and of the game, if it ended with it)
    function roundEndAnnouncement(data) {
      const u = userRef.current;
      const song = songText(data.song);
      let text;
      if (data.type === "round_won") {
        text = u && data.winnerId === u.id
          ? `¡Adivinaste!${song ? ` Era ${song}` : ""}`
          : `${data.winnerName} adivinó${song ? `: era ${song}` : ""}`;
      } else if (data.type === "game_over") {
        const why = roundEndNotice(data, u);
        text = `${why ? `${why}. ` : ""}${song ? `La canción era ${song}` : ""}`;
      } else {
        const why = roundEndNotice(data, u);
        text = `${why ? `${why}. ` : ""}Nadie adivinó${song ? `: era ${song}` : ""}`;
      }
      const over = data.type === "game_over" ? data : data.matchOver;
      if (over) {
        const end = gameOverText(over.winnerName, !!u && over.winnerId === u.id, !!data.match || !!data.matchOver);
        text = text ? `${text}. ${end}` : end;
      }
      return text;
    }

    // Full snapshot from the server on (re)connect: render whatever phase
    // the room is in right now.
    function applyStateSync(data) {
      const u = userRef.current;
      clearAllTimers();
      stopAudio();
      if (data.players) applyPlayers(data.players);
      if (data.mode) {
        modeRef.current = data.mode;
        setMode(data.mode);
      }
      setChallenge(!!data.challenge);
      setMatch(data.match ?? null);
      applyVariant(data);
      setGameOver(null);
      setError(null);
      setStopperName(null);
      setRoundNotice(null);
      setAnswerBusy(false);
      setCheckingName(null);
      setHumTurn(null);
      dropHumClip();
      if (data.previewUrl) previewUrlRef = data.previewUrl;
      // The snapshot has no round number, and the game may have changed while
      // I was away: forget the count and the scores until the next round ends.
      if (!data.state || data.state === "LOBBY") roundNo = 0;
      else roundNo = null;
      lastScores = [];

      if (data.state === "HUMMING" || data.state === "GUESSING") {
        applyHumPhase(data, data.state === "GUESSING");
      } else if (data.state === "PLAYING") {
        setPhase(PHASES.PLAYING);
        setSongInfo(null);
        setRoundResult(null);
        setWinnerName(null);
        if (data.previewUrl) playPreview(data.previewUrl, data.offset || 0);
        else setProgress(0);
      } else if (data.state === "THINKING") {
        const isMe = !!u && data.stopperId === u.id;
        setPhase(isMe ? PHASES.THINKING : PHASES.WATCHING);
        setStopperName(data.stopperName);
        setHumEnabled(!!data.humEnabled);
        const remainingMs = (data.thinkRemaining ?? THINK_MS / 1000) * 1000;
        if (data.checking) {
          // A hum is being analyzed: the clock is paused
          setCheckingName(data.stopperName);
          setThinkTotalMs(THINK_MS);
          setThinkTime(Math.max((remainingMs / THINK_MS) * 100, 0));
        } else {
          startThinkCountdown(remainingMs);
        }
      } else if (data.state === "ROUND_END" || data.state === "GAME_OVER") {
        if (data.round) applyRoundEnd(data.round);
        else setPhase(PHASES.ROUND_END);
        if (previewUrlRef) playSongLoop(previewUrlRef);
      } else {
        setPhase(PHASES.LOBBY);
        setSongInfo(null);
        setProgress(0);
        setThinkTime(100);
        setRoundResult(null);
      }
    }

    function connect() {
      if (fatalRef.current) return;
      // First connection: show CONNECTING. On a reconnect keep the current
      // phase on screen (actions disabled, banner on top): the server's
      // "state" snapshot then re-renders whatever phase the room is in.
      if (!joined) setPhase(PHASES.CONNECTING);
      // The token goes in the first message, not in the URL, so it never
      // ends up in server access logs.
      const ws = new WebSocket(`${WS_BASE}/game/ws/${roomId}`);
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "auth", token }));
        // Will receive state + players messages shortly
      };

      ws.onmessage = (event) => {
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }

        switch (data.type) {
          case "state":
            // Sync with the server on connect/reconnect
            joined = true;
            reconnectTriesRef.current = 0;
            setReconnectAttempt(0);
            applyStateSync(data);
            break;

          case "players":
            applyPlayers(data.players);
            break;

          case "mode":
            modeRef.current = data.mode;
            setMode(data.mode);
            break;

          case "variant":
            applyVariant(data);
            break;

          case "player_event":
            showToast(
              playerEventText(data.event, data.username),
              data.event === "joined" || data.event === "reconnected",
            );
            break;

          case "game_start":
            applyVariant(data);
            setGameResult(null);
            setGameOver(null);
            setChallenge(false);
            setPhase(PHASES.PLAYING);
            setSongInfo(null);
            setProgress(0);
            setThinkTime(100);
            setRoundResult(null);
            setWinnerName(null);
            setStopperName(null);
            setAnswerBusy(false);
            setCheckingName(null);
            setRoundNotice(null);
            previewUrlRef = data.previewUrl;
            playPreview(data.previewUrl);
            roundNo = roundNo === null ? null : roundNo + 1;
            announce(roundNo ? `Ronda ${roundNo}: escuchá la canción` : "Nueva ronda: escuchá la canción");
            break;

          case "hum_turn":
            clearAllTimers();
            stopAudio();
            dropHumClip();
            setGameResult(null);
            setGameOver(null);
            setChallenge(false);
            setRoundNotice(null);
            previewUrlRef = null;
            applyVariant(data);
            applyHumPhase(data, false);
            {
              const u = userRef.current;
              announce(u && data.hummerId === u.id ? "Te toca tararear" : `Le toca tararear a ${data.hummerName}`);
            }
            break;

          case "hum_checking":
            if (thinkIntervalRef.current) {
              clearInterval(thinkIntervalRef.current);
              thinkIntervalRef.current = null;
            }
            setCheckingName(data.hummerName);
            {
              const u = userRef.current;
              if (!u || data.hummerId !== u.id) announce(`Analizando el tarareo de ${data.hummerName}…`);
            }
            break;

          case "hum_retry": {
            const u = userRef.current;
            const isMe = !!u && data.hummerId === u.id;
            const heard = guessText(data.heard);
            setCheckingName(null);
            setAnswerBusy(false);
            setHumTurn((prev) => (prev ? { ...prev, attemptsLeft: data.attemptsLeft } : prev));
            const missed = data.original ? data.message : heard ? `Tu tarareo sonó a ${heard}, pero no era.` : "No reconocimos la canción en tu tarareo.";
            const notice = isMe
              ? `${missed} Te queda ${attemptsText(data.attemptsLeft)} más`
              : `No reconocimos el tarareo de ${data.hummerName}. Le queda ${attemptsText(data.attemptsLeft)} más`;
            setRoundNotice(notice);
            announce(notice);
            startThinkCountdown((data.remaining ?? HUM_MS / 1000) * 1000, HUM_MS);
            break;
          }

          case "hum_resume":
            // The recording couldn't be analyzed: not counted, the clock goes on
            setCheckingName(null);
            setAnswerBusy(false);
            startThinkCountdown((data.remaining ?? 0) * 1000, HUM_MS);
            break;

          case "hum_valid":
            stopAudio();
            setRoundNotice(null);
            applyHumPhase(data, true);
            {
              const u = userRef.current;
              announce(u && data.hummerId === u.id
                ? "¡Tu tarareo valió! Los demás están adivinando"
                : `${data.hummerName} tarareó: ¿qué canción es?`);
            }
            break;

          case "guess_wrong": {
            const u = userRef.current;
            const isMe = !!u && data.userId === u.id;
            if (isMe) {
              setAnswerBusy(false);
              setHumTurn((prev) => (prev ? { ...prev, triesLeft: data.triesLeft } : prev));
            }
            setRoundNotice(missText("wrong", data.username, isMe, data.guess));
            announce(missText("wrong", data.username, isMe, data.guess));
            break;
          }

          case "player_stopped": {
            const u = userRef.current;
            clearAllTimers();
            stopAudio();
            setRoundNotice(null);
            setAnswerBusy(false);
            setCheckingName(null);
            setHumEnabled(!!data.humEnabled);
            if (u && data.userId === u.id) {
              // I stopped — enter THINKING phase (AnswerInput takes the focus)
              setPhase(PHASES.THINKING);
            } else {
              // Someone else stopped — WATCHING
              setPhase(PHASES.WATCHING);
              setStopperName(data.username);
              announce(`${data.username} paró y está pensando`);
            }
            // Start the countdown locally
            startThinkCountdown((data.thinkSeconds || THINK_MS / 1000) * 1000);
            break;
          }

          case "answer_checking":
            // The stopper hummed: the clock pauses while the server analyzes it
            if (thinkIntervalRef.current) {
              clearInterval(thinkIntervalRef.current);
              thinkIntervalRef.current = null;
            }
            setCheckingName(data.username);
            {
              const u = userRef.current;
              if (!u || data.userId !== u.id) announce(`${data.username} está tarareando, analizando…`);
            }
            break;

          case "answer_resume":
            // The hum couldn't be analyzed: not counted, the clock goes on
            setCheckingName(null);
            setAnswerBusy(false);
            startThinkCountdown((data.thinkRemaining ?? 0) * 1000);
            break;

          case "answer_wrong": {
            const u = userRef.current;
            const isMe = !!u && data.userId === u.id;
            clearAllTimers();
            setPhase(PHASES.PLAYING);
            setStopperName(null);
            setAnswerBusy(false);
            setCheckingName(null);
            {
              const text = wrongAnswerText(data.reason, data.username, isMe, data.guess, data.eliminated);
              setRoundNotice(text);
              announce(`${text}. Sigue la canción`);
            }
            if (isMe) setCanStop(false);
            // Resume the audio where it was paused
            if (previewUrlRef) {
              playPreview(previewUrlRef, data.offset || 0);
            }
            break;
          }

          case "keep_listening": {
            const u = userRef.current;
            clearAllTimers();
            setPhase(PHASES.PLAYING);
            setStopperName(null);
            // The player who chose keep_listening loses their stop
            if (u && data.userId === u.id) {
              setCanStop(false);
            } else if (data.username) {
              announce(`${data.username} siguió escuchando. Sigue la canción`);
            }
            // Resume the audio where it was paused
            if (previewUrlRef) {
              playPreview(previewUrlRef, data.offset || 0);
            }
            break;
          }

          case "round_won":
          case "round_lost":
          case "game_over":
            clearAllTimers();
            stopAudio();
            applyRoundEnd(data);
            if (previewUrlRef) playSongLoop(previewUrlRef);
            announce(roundEndAnnouncement(data));
            break;

          case "back_to_lobby":
            announce(gameEndText(lastScores));
            roundNo = 0;
            lastScores = [];
            clearAllTimers();
            stopAudio();
            dropHumClip();
            setHumTurn(null);
            setPhase(PHASES.LOBBY);
            setSongInfo(null);
            setProgress(0);
            setThinkTime(100);
            setRoundResult(null);
            setCanStop(true);
            setEliminated(false);
            setGameOver(null);
            setAnswerBusy(false);
            setCheckingName(null);
            setRoundNotice(null);
            break;

          case "game_result":
            // The game ended for me (back to the lobby, room closed or I left): offer to publish it
            setGameResult(data.result);
            break;

          case "achievements":
            announceAchievements(data.achievements);
            break;

          case "room_closed":
            fatalRef.current = true;
            clearAllTimers();
            stopAudio();
            if (leftRef.current) break;
            setRoomClosed(true);
            setError(data.message || "La sala fue cerrada");
            setPhase(PHASES.ERROR);
            break;

          case "error":
            if (leftRef.current) break;
            setError(data.message);
            setAnswerBusy(false);
            if (data.fatal) {
              // Room gone, no access, game already started, ... retrying won't help
              fatalRef.current = true;
              clearAllTimers();
              stopAudio();
              // The room closed while my socket was down: a reload can't bring it back
              if (data.message === "Sala no encontrada") setRoomClosed(true);
              setPhase(PHASES.ERROR);
            }
            break;
        }
      };

      ws.onclose = (event) => {
        if (wsRef.current === ws) wsRef.current = null;
        clearAllTimers();
        stopAudio();
        if (event.code >= WS_CLOSE_FATAL) fatalRef.current = true;
        if (fatalRef.current) setReconnectAttempt(0);
        if (fatalRef.current || pageHidden) return;
        setAnswerBusy(false);
        setCheckingName(null);
        const tries = reconnectTriesRef.current;
        if (tries >= RECONNECT_MAX_TRIES) {
          // Give up: "Reintentar" starts a new round of attempts
          reconnectTriesRef.current = 0;
          setReconnectAttempt(0);
          setPhase(PHASES.OFFLINE);
          return;
        }
        reconnectTriesRef.current = tries + 1;
        setReconnectAttempt(tries + 1);
        // Exponential backoff: 2s, 4s, 8s, then 15s
        const delay = Math.min(RECONNECT_BASE_MS * 2 ** tries, RECONNECT_MAX_MS);
        reconnectTimeoutRef.current = setTimeout(() => {
          reconnectTimeoutRef.current = null;
          connect();
        }, delay);
      };

      ws.onerror = () => {
        // onclose will fire after this
      };
    }

    // Chrome's back/forward cache can keep the socket alive after a full
    // page navigation away: close it on pagehide, reconnect if restored.
    function closeSocket() {
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
      clearAllTimers();
      stopAudio();
    }

    function onPageHide() {
      pageHidden = true;
      closeSocket();
    }

    function onPageShow(event) {
      pageHidden = false;
      if (event.persisted && !wsRef.current) {
        // Back from bfcache: the old screen is stale until the server's "state"
        // arrives, so show the reconnect banner and lock the actions meanwhile.
        if (joined) {
          reconnectTriesRef.current = 1;
          setReconnectAttempt(1);
        }
        connect();
      }
    }

    retryConnectRef.current = () => {
      if (fatalRef.current || wsRef.current) return;
      reconnectTriesRef.current = 0;
      setReconnectAttempt(0);
      setPhase(PHASES.CONNECTING);
      connect();
    };

    fatalRef.current = false;
    reconnectTriesRef.current = 0;
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    connect();
    fetchGenres();

    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      retryConnectRef.current = null;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      // Leaving the room screen in-app ("Volver a salas", nav links) is an
      // explicit leave: no grace period, and the room closes if I'm the creator.
      // (Reloads and closing the tab don't unmount, so they get the grace period.)
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "leave" }));
      } else if (joined && amCreator && !fatalRef.current) {
        // Mid-reconnect there is no open socket to send "leave": close the room
        // through the API instead, so the others don't wait for the grace period.
        closeRoom(roomId).catch(() => {});
      }
      if (ws) {
        ws.onclose = null; // prevent reconnect on unmount
        ws.close();
        wsRef.current = null;
      }
      clearAllTimers();
      stopAudio();
      dropHumClip();
      toastTimers.forEach(clearTimeout);
      toastTimers.clear();
      setToasts([]);
    };
  }, [roomId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Move the focus to the new phase's heading (e.g. when someone else stops
  // and the PARAR button unmounts). Not on the first render, and not when the
  // phase shows the answer search box (THINKING, GUESSING): AnswerInput
  // focuses its own input. The decade buttons have none, so the heading does.
  useEffect(() => {
    if (prevPhaseRef.current === phase) return;
    prevPhaseRef.current = phase;
    // Don't pull the focus out of the open leave dialog; it falls back to this heading when it closes.
    if (confirmLeave) return;
    if (phase === PHASES.THINKING && variant !== "decade") return;
    if (phase === PHASES.GUESSING && humTurn?.triesLeft > 0) return;
    phaseHeadingRef.current?.focus();
  }, [phase, variant, humTurn, confirmLeave]);

  // ── Handlers ──

  const toggleGenre = (id) => {
    setSelectedGenres((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSetMode = (m) => {
    if (m !== mode) wsSend({ type: "set_mode", mode: m });
  };

  const handleSetVariant = (v) => {
    if (v !== variant) wsSend({ type: "set_variant", variant: v });
  };

  const handleStart = () => {
    wsSend({ type: "start", genres: [...selectedGenres] });
  };

  const handleStop = () => {
    wsSend({ type: "stop" });
  };

  // Typed answer: the suggestion (or decade) the player picked. The server checks it.
  const handleAnswer = (pick) => {
    if (answerBusy) return;
    setAnswerBusy(true);
    wsSend({ type: "answer", ...answerPayload(variant, pick) });
  };

  // Hummed answer: uploaded over HTTP; the outcome comes over the WebSocket
  const handleHum = async (blob, filename) => {
    if (answerBusy) return;
    setAnswerBusy(true);
    if (humTurn) stopAudio();
    setError(null);
    const formData = new FormData();
    formData.append("audio", blob, filename);
    try {
      const token = getToken();
      const res = await fetch(`${API_URL}/game/rooms/${roomId}/hum`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: formData,
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        setError(typeof errData.detail === "string" ? errData.detail : "No se pudo enviar el tarareo");
        setAnswerBusy(false);
      }
    } catch {
      setError("No se pudo enviar el tarareo");
      setAnswerBusy(false);
    }
  };

  const toggleHumAudio = (url, maxMs) => {
    const audio = audioRef.current;
    if (audio && !audio.paused) audio.pause();
    else if (url) playHumAudio(url, maxMs);
  };

  const handleKeepListening = () => {
    clearAllTimers();
    wsSend({ type: "keep_listening" });
  };

  const handleGiveUp = () => {
    clearAllTimers();
    wsSend({ type: "give_up" });
  };

  const handleNextRound = () => {
    wsSend({ type: "next_round" });
  };

  const handleBackToLobby = () => {
    wsSend({ type: "back_to_lobby" });
  };

  // Leave mid-game but stay on this screen, so the server's game_result (sent
  // before it closes the socket) can be offered for publishing. If I'm the
  // creator the room closes for everyone.
  const handleLeave = () => {
    leftRef.current = true;
    fatalRef.current = true; // the server closes the socket: don't reconnect
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    reconnectTriesRef.current = 0;
    setReconnectAttempt(0);
    clearAllTimers();
    stopAudio();
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsSend({ type: "leave" });
    } else if (isAdmin) {
      // Mid-reconnect: close the room through the API so the others aren't left waiting
      closeRoom(roomId).catch(() => {});
    }
    setError(null);
    setPhase(PHASES.LEFT);
  };

  const requestLeave = (kind) => (kind === "leave" ? handleLeave() : setConfirmLeave(kind));

  // The game keeps going while the dialog is open: if what it asks about no
  // longer applies (the match ended, the room closed, I'm no longer the
  // creator), drop it instead of letting a stale "Abandonar" or "Cerrar sala" act.
  const forfeitNow = !!match && !gameOver;
  const leaveKind = forfeitNow ? "forfeit" : isAdmin ? "close" : "leave";
  const humLeaveKind = isAdmin ? "close" : "leave";
  // What leaving the screen right now costs, if anything: same as the leave button,
  // plus the creator's lobby with others waiting (leaving it closes the room).
  const guardKind = NO_LEAVE_PHASES.has(phase)
    ? (phase === PHASES.LOBBY && isAdmin && players.length > 1 ? "close" : null)
    : (leaveKind === "leave" ? null : leaveKind);
  if (confirmLeave && confirmLeave !== guardKind) {
    setConfirmLeave(null);
    setPendingNav(null);
  }

  useEffect(() => {
    if (!guardKind) return;
    const onBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = "";
    };
    // In-app links (navbar, "Volver a salas"...) unmount the room screen, which leaves the room
    const onClick = (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname) return;
      e.preventDefault();
      setPendingNav(url.pathname + url.search + url.hash);
      setConfirmLeave(guardKind);
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [guardKind]);

  // ── Render ──

  const creatorName = players.find((p) => p.isCreator)?.username || "el creador";
  // Whole seconds for the progress bars' ARIA values (the fill stays smooth)
  const previewElapsed = Math.min(Math.floor((progress / 100) * roundSeconds), roundSeconds);
  const thinkSeconds = Math.round(thinkTotalMs / 1000);
  const thinkLeft = Math.max(Math.ceil((thinkTime / 100) * thinkSeconds), 0);
  const thinkBarProps = {
    role: "progressbar",
    "aria-label": "Tiempo para responder",
    "aria-valuemin": 0,
    "aria-valuemax": thinkSeconds,
    "aria-valuenow": thinkLeft,
    "aria-valuetext": `Quedan ${thinkLeft} segundos`,
  };
  const variantInfo = variantById(variant);
  const humIt = variant === "hum_it";
  const minPlayers = humIt ? 2 : 1;

  // "Tarareala vos": who hums, and who ran out of picks
  const humChips = (
    <ul className="game-players-list game-players-inline">
      {players.map((p) => {
        const hummer = humTurn && p.id === humTurn.hummerId;
        return (
          <li
            key={p.id}
            className={`game-player-chip mini${hummer ? " hum-it-hummer" : !p.canStop ? " eliminated" : ""}${p.connected === false ? " disconnected" : ""}`}
          >
            {hummer && <span aria-hidden="true">🎙️ </span>}
            {p.username}
            {hummer && <span className="sr-only">, tararea</span>}
            {!hummer && !p.canStop && <span className="game-status-dot red" aria-hidden="true"></span>}
            {!hummer && !p.canStop && <span className="sr-only">, sin intentos</span>}
            {p.connected === false && <span className="game-player-offline">(desconectado)</span>}
          </li>
        );
      })}
    </ul>
  );

  const humCountdown = (
    <div className="game-replay">
      <div className="game-progress-bar game-progress-countdown" {...thinkBarProps}>
        <div className="game-progress-fill" style={{ transform: `scaleX(${thinkTime / 100})` }}></div>
      </div>
      <span className="game-timer-seconds" aria-hidden="true">{thinkLeft} s</span>
    </div>
  );
  const humSongCard = humTurn?.song && (
    <div className="game-song-card hum-it-song">
      {humTurn.song.cover && <img src={humTurn.song.cover} alt="" className="game-song-cover" />}
      <div className="game-song-info">
        <span className="game-song-title">{humTurn.song.title}</span>
        <span className="game-song-artist">{humTurn.song.artist}</span>
      </div>
    </div>
  );

  const leaveButton = (
    <button type="button" className="game-leave-btn" onClick={() => requestLeave(humLeaveKind)}>
      {LEAVE_TEXT[humLeaveKind]}
    </button>
  );

  return (
    <div className="game-page">
      <div className="game-card game-card-multi">

        {/* Reconnecting banner: always mounted live region, the current phase stays below */}
        <div className="game-live" role="status">
          {offline && (
            <p className="game-reconnect-banner">
              Se cortó la conexión. Reconectando… (intento {reconnectAttempt})
            </p>
          )}
        </div>

        {/* Page heading for the phases whose own heading is an h2 (lobby and "left" show a visible h1) */}
        {phase !== PHASES.LOBBY && phase !== PHASES.LEFT && <h1 className="sr-only">Adiviná la Canción</h1>}

        {/* CONNECTING */}
        {phase === PHASES.CONNECTING && (
          <>
            <div className="game-loading-spinner"></div>
            <h2 className="game-prompt" tabIndex={-1} ref={phaseHeadingRef}>Conectando...</h2>
            {offline && <Link to="/game" className="game-back-link">Volver a salas</Link>}
          </>
        )}

        {/* OFFLINE: gave up reconnecting */}
        {phase === PHASES.OFFLINE && (
          <>
            <h2 className="game-prompt" tabIndex={-1} ref={phaseHeadingRef}>No pudimos reconectar</h2>
            <p className="game-hint">Revisá tu conexión a internet y probá de nuevo.</p>
            <div className="game-round-end-buttons">
              <button type="button" className="btn btn-record" onClick={() => retryConnectRef.current?.()}>Reintentar</button>
              <Link to="/game" className="btn game-btn-rindo" style={{ textDecoration: "none", textAlign: "center" }}>Volver a salas</Link>
            </div>
          </>
        )}

        {/* LOBBY */}
        {phase === PHASES.LOBBY && (
          <>
            <svg viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="game-icon-big">
              <path d="M9 18V5l12-2v13" />
              <circle cx="6" cy="18" r="3" />
              <circle cx="18" cy="16" r="3" />
            </svg>
            <h1 tabIndex={-1} ref={phaseHeadingRef}>Adiviná la Canción</h1>
            <p className="subtitle">Sala de {players.find((p) => p.isCreator)?.username || "..."}</p>

            <Link to="/game" className="game-back-link">Volver a salas</Link>

            {gameResult && <GameResultPrompt key={gameResult.resultId} result={gameResult} />}

            {match && (
              <p className="game-challenge-notice">
                🏆 Partido de torneo: {match.rounds} canciones en variante normal; quien sume más pasa de ronda.{" "}
                <Link to={`/tournaments/${match.tournamentId}`}>Ver el torneo</Link>
              </p>
            )}

            {challenge && (
              <p className="game-challenge-notice">🎵 Es un reto: la primera ronda es la canción de la publicación.</p>
            )}

            {/* Rules, visible to everyone until the game starts */}
            <div className="game-rules">
              <p className="game-rules-title">Cómo se juega</p>
              <ul className="game-rules-list">
                {(humIt ? HUM_IT_RULES : GAME_RULES).map((rule) => <li key={rule}>{rule}</li>)}
                {variantInfo.rule && <li className="variant-rule">{variantInfo.emoji} {variantInfo.rule}</li>}
              </ul>
            </div>

            {/* Player list */}
            <div className="game-players-section">
              <p className="game-players-title">Jugadores conectados ({players.length})</p>
              <ul className="game-players-list">
                {players.map((p) => (
                  <li key={p.id} className={`game-player-chip${p.isCreator ? " admin" : ""}${p.connected === false ? " disconnected" : ""}`}>
                    <span className="game-player-name">{p.username}</span>
                    {p.isCreator && <span className="game-admin-badge">🎧 Anfitrión</span>}
                    {p.connected === false && <span className="game-player-offline">(desconectado)</span>}
                  </li>
                ))}
              </ul>
            </div>

            {!match && <RoomInviteLink roomId={roomId} hostName={creatorName} />}

            {/* Game mode: the creator picks, everyone sees it */}
            {!match && <div className="game-mode-section">
              <p className="game-genres-label">Tipo de partida:</p>
              <div className="game-mode-options">
                {MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`game-mode-card${mode === m.id ? " game-mode-selected" : ""}${isAdmin ? "" : " readonly"}`}
                    onClick={() => handleSetMode(m.id)}
                    disabled={!isAdmin || offline}
                    aria-pressed={mode === m.id}
                  >
                    <span className="game-mode-emoji" aria-hidden="true">{m.emoji}</span>
                    <span className="game-mode-label">{m.label}</span>
                    <span className="game-mode-desc">{m.description}</span>
                  </button>
                ))}
              </div>
              <p className="game-mode-notice">{modeNotice(mode, creatorName, isAdmin)}</p>
            </div>}

            {/* Game variant (#80): the creator picks, everyone sees it */}
            {!match && <div className="game-mode-section">
              <p className="game-genres-label" id="game-variant-label">Variante:</p>
              <div className="variant-options" role="group" aria-labelledby="game-variant-label">
                {VARIANTS.map((v) => {
                  const unavailable = v.needsHum && !humAvailable;
                  return (
                    <button
                      key={v.id}
                      type="button"
                      className={`game-mode-card variant-card${variant === v.id ? " game-mode-selected" : ""}${isAdmin ? "" : " readonly"}`}
                      onClick={() => handleSetVariant(v.id)}
                      disabled={!isAdmin || unavailable || offline}
                      aria-pressed={variant === v.id}
                    >
                      <span className="game-mode-emoji" aria-hidden="true">{v.emoji}</span>
                      <span className="game-mode-label">{v.label}</span>
                      <span className="game-mode-desc">{unavailable ? "El reconocimiento por tarareo no está disponible." : v.description}</span>
                    </button>
                  );
                })}
              </div>
            </div>}

            {/* Genre selection — admin only */}
            {isAdmin && (
              <>
                <p className="game-genres-label" id="game-genres-label">Elegí una o más categorías:</p>
                {loadingGenres ? (
                  <div className="game-loading-spinner" role="status"><span className="sr-only">Cargando categorías…</span></div>
                ) : (
                  <div className="game-genres-grid" role="group" aria-labelledby="game-genres-label">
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
                        key={g.id}
                        type="button"
                        className={`game-genre-card${selectedGenres.has(g.id) ? " game-genre-selected" : ""}`}
                        onClick={() => toggleGenre(g.id)}
                        aria-pressed={selectedGenres.has(g.id)}
                      >
                        {g.name}
                      </button>
                    ))}
                  </div>
                )}
                <button
                  className="btn btn-record"
                  onClick={handleStart}
                  disabled={players.length < minPlayers || offline || (!!match && (match.done || players.filter((p) => p.connected !== false).length < 2))}
                >
                  Empezar
                </button>
                {players.length < minPlayers && (
                  <p className="game-hint">Para Tarareala vos hacen falta al menos 2 jugadores.</p>
                )}
                {match && !match.done && players.length < 2 && <p className="game-waiting-text">Esperando a tu rival...</p>}
              </>
            )}

            {!isAdmin && match && (
              <button
                className="btn btn-record"
                onClick={handleStart}
                disabled={offline || match.done || players.filter((p) => p.connected !== false).length < 2}
              >
                Empezar
              </button>
            )}
            {!isAdmin && !match && (
              <p className="game-waiting-text">Esperando que el creador inicie la partida...</p>
            )}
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
            <h2 className="game-prompt" tabIndex={-1} ref={phaseHeadingRef}>Escuchando... presioná PARAR cuando sepas la canción</h2>
            {variant !== "normal" && (
              <p className="variant-hint">
                <span aria-hidden="true">{variantInfo.emoji} </span>
                {variantInfo.label}: {variantInfo.description}
              </p>
            )}
            {mode === "in_person" && !isAdmin && (
              <p className="game-mode-hint">🔊 La música suena en el dispositivo de {creatorName}</p>
            )}
            {roundNotice && <p className="game-round-notice">{roundNotice}</p>}
            {autoplayBlocked && (
              <div className="game-autoplay-blocked">
                <p className="game-autoplay-text" aria-hidden="true">Tu navegador no dejó reproducir la canción.</p>
                <button type="button" className="btn btn-record" onClick={handleUnblockAudio}>Tocá para escuchar</button>
              </div>
            )}
            {audioFailed && (
              <div className="game-autoplay-blocked">
                <p className="game-autoplay-text" aria-hidden="true">No se pudo cargar la canción. La ronda sigue sin audio.</p>
                <button type="button" className="btn btn-record" onClick={handleRetryAudio}>Reintentar la canción</button>
              </div>
            )}
            <div className="game-replay">
              <div
                className="game-progress-bar"
                role="progressbar"
                aria-label="Fragmento de la canción"
                aria-valuemin={0}
                aria-valuemax={roundSeconds}
                aria-valuenow={previewElapsed}
                aria-valuetext={`Quedan ${roundSeconds - previewElapsed} segundos`}
              >
                <div className="game-progress-fill" style={{ transform: `scaleX(${progress / 100})` }}></div>
              </div>
            </div>

            {/* Player chips */}
            <ul className="game-players-list game-players-inline">
              {players.map((p) => (
                <li
                  key={p.id}
                  className={`game-player-chip mini${!p.canStop ? " eliminated" : ""}${p.connected === false ? " disconnected" : ""}${p.eliminated ? " variant-out" : ""}`}
                  title={p.connected === false ? "Desconectado, esperando que vuelva" : undefined}
                >
                  {p.username}
                  {!p.canStop && <span className="game-status-dot red" aria-hidden="true"></span>}
                  {!p.canStop && !p.eliminated && <span className="sr-only">, ya usó su PARAR</span>}
                  {p.eliminated && <span className="variant-out-tag">afuera</span>}
                  {p.connected === false && <span className="game-player-offline">(desconectado)</span>}
                </li>
              ))}
            </ul>

            {eliminated ? (
              <p className="game-hint">Quedaste afuera: mirá cómo sigue la partida</p>
            ) : canStop ? (
              <button className="btn game-btn-parar" onClick={handleStop} disabled={offline}>PARAR</button>
            ) : (
              <p className="game-hint">Ya usaste tu PARAR en esta ronda</p>
            )}
            <button type="button" className="game-leave-btn" onClick={() => requestLeave(leaveKind)}>
              {LEAVE_TEXT[leaveKind]}
            </button>
          </>
        )}

        {/* THINKING — I stopped */}
        {phase === PHASES.THINKING && (
          <>
            <div className="game-listening">
              <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
              </svg>
            </div>
            <h2 className="game-prompt" tabIndex={-1} ref={phaseHeadingRef}>{answerPrompt(variant)}</h2>
            <div className="game-replay">
              <div className="game-progress-bar game-progress-countdown" {...thinkBarProps}>
                <div className="game-progress-fill" style={{ transform: `scaleX(${thinkTime / 100})` }}></div>
              </div>
              <span className="game-timer-seconds" aria-hidden="true">{thinkLeft} s</span>
            </div>
            <VariantAnswer
              variant={variant}
              onPick={handleAnswer}
              onHum={handleHum}
              humEnabled={humEnabled}
              busy={answerBusy || !!checkingName || offline}
              busyText={offline ? "Sin conexión, esperá un momento..." : checkingName ? "Analizando tu tarareo..." : "Validando tu respuesta..."}
            />
            <div className="game-thinking-buttons">
              <button className="btn btn-record" onClick={handleKeepListening} disabled={answerBusy || !!checkingName || offline}>Seguir escuchando</button>
              <button className="btn game-btn-rindo" onClick={handleGiveUp} disabled={answerBusy || !!checkingName || offline}>Me rindo</button>
            </div>
          </>
        )}

        {/* WATCHING — someone else stopped */}
        {phase === PHASES.WATCHING && (
          <>
            <div className="game-listening">
              <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
              </svg>
            </div>
            <h2 className="game-waiting-text" tabIndex={-1} ref={phaseHeadingRef}>
              {checkingName ? `${checkingName} tarareó la canción, analizando...` : `${stopperName} está pensando...`}
            </h2>
            <div className="game-replay">
              <div className="game-progress-bar game-progress-countdown" {...thinkBarProps}>
                <div className="game-progress-fill" style={{ transform: `scaleX(${thinkTime / 100})` }}></div>
              </div>
              <span className="game-timer-seconds" aria-hidden="true">{thinkLeft} s</span>
            </div>
          </>
        )}

        {/* HUMMING: my turn to hum ("Tarareala vos") */}
        {phase === PHASES.HUMMING && humTurn && (
          <>
            <h2 className="game-prompt" tabIndex={-1} ref={phaseHeadingRef}><span aria-hidden="true">🎙️ </span>Te toca tararear</h2>
            <p className="game-hint">Solo vos ves la canción. Escuchá un pedacito si querés y después tarareala sin decir la letra ni el nombre.</p>
            {humSongCard}
            {humTurn.previewUrl && (
              <button
                type="button"
                className="btn game-reveal-toggle"
                onClick={() => toggleHumAudio(humTurn.previewUrl, HUM_PREVIEW_MS)}
                disabled={answerBusy || !!checkingName || humRecording}
              >
                {humAudioPlaying ? "⏸ Pausar" : "▶ Escuchar un pedacito"}
              </button>
            )}
            {mode === "in_person" && (
              <p className="game-mode-hint">🎧 Escuchala con auriculares o bajito: los demás están al lado.</p>
            )}
            {humCountdown}
            {humTurn.attemptsLeft === 1 && <p className="game-hint">Último intento</p>}
            {roundNotice && <p className="game-round-notice">{roundNotice}</p>}
            <AnswerInput
              humOnly
              humEnabled
              onHum={handleHum}
              onRecordingChange={handleHumRecording}
              autoFocus={!confirmLeave}
              busy={answerBusy || !!checkingName || offline}
              busyText={offline ? "Sin conexión, esperá un momento..." : "Analizando tu tarareo..."}
            />
            {humChips}
            {leaveButton}
          </>
        )}

        {/* HUM_WAIT: someone else is humming */}
        {phase === PHASES.HUM_WAIT && humTurn && (
          <>
            <div className="game-listening hum-it-mic" aria-hidden="true">🎙️</div>
            <h2 className="game-waiting-text" tabIndex={-1} ref={phaseHeadingRef}>
              {checkingName
                ? `Analizando el tarareo de ${checkingName}...`
                : mode === "in_person"
                  ? `Le toca tararear a ${humTurn.hummerName}: escuchalo en vivo`
                  : `Le toca tararear a ${humTurn.hummerName}...`}
            </h2>
            {humCountdown}
            {roundNotice && <p className="game-round-notice">{roundNotice}</p>}
            {humChips}
            {leaveButton}
          </>
        )}

        {/* GUESSING: the hum was validated, I guess */}
        {phase === PHASES.GUESSING && humTurn && (
          <>
            <h2 className="game-prompt" tabIndex={-1} ref={phaseHeadingRef}>¿Qué canción tarareó {humTurn.hummerName}?</h2>
            {humTurn.relay && humClipError ? (
              <>
                <p className="answer-error" aria-hidden="true">No se pudo cargar el tarareo.</p>
                <button type="button" className="btn game-reveal-toggle" onClick={() => loadHumClip(humTurn.clipId)}>
                  Reintentar
                </button>
              </>
            ) : humTurn.relay ? (
              <button
                type="button"
                className="btn game-reveal-toggle"
                onClick={() => toggleHumAudio(humClipUrlRef.current)}
                disabled={!humClipReady}
              >
                {!humClipReady ? "Cargando el tarareo..." : humAudioPlaying ? "⏸ Pausar el tarareo" : "▶ Escuchar el tarareo"}
              </button>
            ) : (
              <p className="game-mode-hint">🔊 {humTurn.hummerName} tarareó en vivo: ¡adiviná!</p>
            )}
            {humCountdown}
            {roundNotice && <p className="game-round-notice">{roundNotice}</p>}
            {humTurn.triesLeft > 0 ? (
              <>
                <AnswerInput
                  onPick={handleAnswer}
                  humEnabled={false}
                  autoFocus={!confirmLeave}
                  busy={answerBusy || offline}
                  busyText={offline ? "Sin conexión, esperá un momento..." : "Validando tu respuesta..."}
                />
                <p className="game-hint">Te queda {attemptsText(humTurn.triesLeft)}</p>
              </>
            ) : (
              <p className="game-hint">Ya usaste tus intentos: esperá a los demás</p>
            )}
            {humChips}
            {leaveButton}
          </>
        )}

        {/* HUM_DONE: my hum was validated, the others guess */}
        {phase === PHASES.HUM_DONE && humTurn && (
          <>
            <h2 className="game-prompt" tabIndex={-1} ref={phaseHeadingRef}><span aria-hidden="true">🎶 </span>¡Tu tarareo valió!</h2>
            <p className="game-waiting-text">Los demás están adivinando...</p>
            {humSongCard}
            {humCountdown}
            {roundNotice && <p className="game-round-notice">{roundNotice}</p>}
            {humChips}
            {leaveButton}
          </>
        )}

        {/* ROUND_END */}
        {phase === PHASES.ROUND_END && (
          <>
            <div className="game-result">
              {gameOver && (
                <p className="variant-game-over">
                  {match ? "🏆" : "🥁"} {gameOverText(gameOver.winnerName, !!user && gameOver.winnerId === user.id, !!match)}
                  {match && MATCH_REASON_TEXT[gameOver.reason] && <> {MATCH_REASON_TEXT[gameOver.reason]}</>}
                </p>
              )}
              {roundResult === "won" ? (
                <>
                  <div className="game-result-icon correct">
                    <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                      <polyline points="22 4 12 14.01 9 11.01" />
                    </svg>
                  </div>
                  {humWin ? (
                    <>
                      <h2 className="game-congrats" tabIndex={-1} ref={phaseHeadingRef}>¡{winnerName} adivinó el tarareo de {humWin.hummerName}!</h2>
                      <p className="game-round-notice">
                        +{humWin.points} para {winnerName}{humWin.hummerPoints ? `, +${humWin.hummerPoints} para ${humWin.hummerName}` : ""}
                      </p>
                    </>
                  ) : (
                    <h2 className="game-congrats" tabIndex={-1} ref={phaseHeadingRef}>¡{winnerName} adivinó{winMethod === "hum" ? " tarareando" : ""}!</h2>
                  )}
                </>
              ) : (
                <>
                  <div className="game-result-icon reveal">
                    <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M9 18V5l12-2v13" />
                      <circle cx="6" cy="18" r="3" />
                      <circle cx="18" cy="16" r="3" />
                    </svg>
                  </div>
                  <h2 className="game-congrats" tabIndex={-1} ref={phaseHeadingRef}>La canción era:</h2>
                </>
              )}
              {roundNotice && <p className="game-round-notice">{roundNotice}</p>}
            </div>

            {/* Song card */}
            {songInfo && (
              <div className="game-song-card">
                {songInfo.cover && <img src={songInfo.cover} alt="" className="game-song-cover" />}
                <div className="game-song-info">
                  <span className="game-song-title">{songInfo.title}</span>
                  <span className="game-song-artist">{songInfo.artist}</span>
                  {songInfo.album && <span className="game-song-album">{songInfo.album}</span>}
                  {variant === "decade" && songInfo.year && (
                    <span className="game-song-album">{songInfo.year} · los {decadeLabel(Math.floor(songInfo.year / 10) * 10)}</span>
                  )}
                </div>
              </div>
            )}

            {/* Sound wave + pause control (in person, only the creator's device plays it) */}
            <div className={`game-sound-wave${revealPlaying || (mode === "in_person" && !isAdmin) ? "" : " paused"}`}>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
            </div>
            {mode === "in_person" && !isAdmin ? (
              <p className="game-mode-hint">🔊 La canción suena en el dispositivo de {creatorName}</p>
            ) : (
              <button type="button" className="btn game-reveal-toggle" onClick={toggleReveal}>
                {revealPlaying ? "⏸ Pausar canción" : "▶ Escuchar canción"}
              </button>
            )}

            {/* Scoreboard */}
            {scores.length > 0 && (
              <div className="game-scoreboard">
                <p className="game-scoreboard-title">Puntuaciones</p>
                {scores.map((s, i) => (
                  <div key={s.id} className={`game-scoreboard-row${i === 0 ? " first" : ""}`}>
                    <span className="game-scoreboard-rank">#{i + 1}</span>
                    <span className="game-scoreboard-name">
                      {s.username}
                      {s.eliminated && <span className="variant-out-tag">afuera</span>}
                    </span>
                    <span className="game-scoreboard-points">{s.score} pts</span>
                  </div>
                ))}
              </div>
            )}

            {/* Admin controls */}
            {isAdmin && (
              <div className="game-round-end-buttons">
                {!gameOver && <button className="btn btn-record" onClick={handleNextRound} disabled={offline}>Siguiente canción</button>}
                {(!match || gameOver) && <button className="btn game-btn-rindo" onClick={handleBackToLobby} disabled={offline}>Volver al lobby</button>}
              </div>
            )}
            {!isAdmin && match && !gameOver && (
              <div className="game-round-end-buttons">
                <button className="btn btn-record" onClick={handleNextRound} disabled={offline}>Siguiente canción</button>
              </div>
            )}
            {!isAdmin && !match && (
              <p className="game-waiting-text">{gameOver ? "Esperando que el creador vuelva al lobby..." : "Esperando al creador..."}</p>
            )}
            {match && gameOver && (
              <Link to={`/tournaments/${match.tournamentId}`} className="btn btn-record game-match-link">Ver el torneo</Link>
            )}
            <button type="button" className="game-leave-btn" onClick={() => requestLeave(leaveKind)}>
              {LEAVE_TEXT[leaveKind]}
            </button>
          </>
        )}

        {/* LEFT: I left the room */}
        {phase === PHASES.LEFT && (
          <>
            <h1 tabIndex={-1} ref={phaseHeadingRef}>Saliste de la sala</h1>
            {gameResult && <GameResultPrompt key={gameResult.resultId} result={gameResult} />}
            <div className="game-round-end-buttons">
              <Link to="/game" className="btn btn-record" style={{ textDecoration: "none", textAlign: "center" }}>Volver a salas</Link>
            </div>
          </>
        )}

        {/* ERROR */}
        {phase === PHASES.ERROR && (
          <>
            <h2 className="status error game-error-heading" tabIndex={-1} ref={phaseHeadingRef}>{error}</h2>
            {gameResult && <GameResultPrompt key={gameResult.resultId} result={gameResult} />}
            <div className="game-round-end-buttons">
              {roomClosed ? (
                <Link to="/game" className="btn btn-record" style={{ textDecoration: "none", textAlign: "center" }}>Volver a salas</Link>
              ) : (
                <>
                  <button className="btn btn-record" onClick={() => window.location.reload()}>Reintentar</button>
                  <Link to="/game" className="btn game-btn-rindo" style={{ textDecoration: "none", textAlign: "center" }}>Volver a salas</Link>
                </>
              )}
            </div>
          </>
        )}

        {/* Player join/leave notices (always mounted live region) */}
        <div className="game-toasts" role="status" aria-live="polite">
          {toasts.map((t) => (
            <p key={t.id} className={`game-toast${t.good ? " good" : ""}`}>{t.text}</p>
          ))}
        </div>

        {/* Blocked round audio (always mounted live region) */}
        <p className="sr-only" role="alert">
          {autoplayBlocked && phase === PHASES.PLAYING
            ? "Tu navegador no dejó reproducir la canción. Usá el botón Tocá para escuchar."
            : audioFailed && phase === PHASES.PLAYING
              ? "No se pudo cargar la canción. La ronda sigue sin audio. Usá el botón Reintentar la canción para cargarla de nuevo."
              : ""}
        </p>

        {/* Game events for screen readers (always mounted live region) */}
        <div className="sr-only" role="status">
          {announcement && <p key={announcement.id}>{announcement.text}</p>}
        </div>

        <ConfirmDialog
          open={!!confirmLeave}
          title={pendingNav
            ? "¿Salir de la sala?"
            : confirmLeave === "forfeit" ? "¿Abandonar el partido?" : "¿Cerrar la sala?"}
          message={confirmLeave === "forfeit"
            ? "Si te vas ahora, perdés este partido del torneo."
            : pendingNav
              ? "Si salís, la sala se cierra para todos."
              : "La partida se termina para todos los que estén adentro."}
          confirmLabel={pendingNav ? "Salir" : confirmLeave === "forfeit" ? "Abandonar" : "Cerrar sala"}
          destructive
          onConfirm={() => {
            setConfirmLeave(null);
            if (pendingNav) {
              setPendingNav(null);
              navigate(pendingNav);
              return;
            }
            handleLeave();
          }}
          onCancel={() => {
            setConfirmLeave(null);
            setPendingNav(null);
          }}
          returnFocusRef={phaseHeadingRef}
        />

        {/* Floating error toast (always mounted live region) */}
        <div className="game-live" role="alert">
          {error && phase !== PHASES.ERROR && (
            <div className="game-error-toast">
              <span>{error}</span>
              <button type="button" className="game-error-toast-close" aria-label="Cerrar aviso" onClick={() => setError(null)}>
                <span aria-hidden="true">✕</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
