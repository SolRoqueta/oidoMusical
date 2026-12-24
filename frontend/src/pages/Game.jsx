import { useState, useRef, useEffect, useCallback } from "react";
import { useParams, Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { closeRoom } from "../utils/gameRooms";
import VariantAnswer from "../components/VariantAnswer";
import AnswerInput from "../components/AnswerInput";
import GameResultPrompt from "../components/GameResultPrompt";
import { announceAchievements } from "../utils/achievements";
import RoomInviteLink from "../components/RoomInviteLink";
import { VARIANTS, variantById, answerPrompt, answerPayload, decadeLabel, guessText } from "../utils/gameVariants";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";
const WS_BASE = API_URL.replace(/^http/, "ws");

// Module-level audio ref so it can be stopped from outside (e.g. route change)
let _activeAudio = null;
export function stopGameAudio() {
  if (_activeAudio) {
    _activeAudio.pause();
    _activeAudio.onended = null;
    _activeAudio.onerror = null;
    _activeAudio = null;
  }
}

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
  ERROR: "ERROR",
};

const PREVIEW_MS = 30000;
const THINK_MS = 30000; // time to type or hum the answer (the server sends the real value)
const RECONNECT_MS = 2000;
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

function gameOverText(winnerName, isMe, isMatch) {
  if (!winnerName) return "Quedaron todos afuera";
  if (isMatch) return isMe ? "¡Ganaste el partido y pasás de ronda!" : `¡${winnerName} ganó el partido!`;
  return isMe ? "¡Ganaste la muerte súbita!" : `¡${winnerName} ganó la muerte súbita!`;
}

// Why a tournament match (#81) ended, besides the score
const MATCH_REASON_TEXT = { coin: "Empataron: se definió por sorteo.", forfeit: "Fue por abandono." };

function getToken() {
  return localStorage.getItem("oidoMusical_token");
}

export default function Game() {
  const { user } = useAuth();
  const { roomId } = useParams();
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
  const [roundNotice, setRoundNotice] = useState(null);    // "X se equivoco", etc.
  const [revealPlaying, setRevealPlaying] = useState(false); // round-end song playing
  const [mode, setMode] = useState("online");             // "in_person" | "online", picked by the creator
  const [toasts, setToasts] = useState([]);                // [{ id, text, good }] player join/leave notices
  const [gameResult, setGameResult] = useState(null);      // my result when the game ended (game_result)
  const [challenge, setChallenge] = useState(false);       // the first round is a post's song (#58)
  const [roomClosed, setRoomClosed] = useState(false);     // the error is the room closing: retrying won't help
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

  const wsRef = useRef(null);
  const audioRef = useRef(null);
  const progressIntervalRef = useRef(null);
  const thinkIntervalRef = useRef(null);
  const reconnectTimeoutRef = useRef(null);
  const fatalRef = useRef(false); // set when the server rejected us for good: stop reconnecting
  const leftRef = useRef(false);  // I pressed "Salir de la sala": ignore the room closing after it
  const toastIdRef = useRef(0);
  const toastTimersRef = useRef(new Set());
  const userRef = useRef(user);
  useEffect(() => { userRef.current = user; }, [user]);
  const modeRef = useRef("online");
  const creatorIdRef = useRef(null);
  // Round length and audible part of it, from the server ("Solo la intro" plays only the start)
  const roundMsRef = useRef(PREVIEW_MS);
  const listenMsRef = useRef(PREVIEW_MS);
  const humClipUrlRef = useRef(null); // object URL of the relayed hum
  const humClipIdRef = useRef(null);  // the clip being loaded or shown; a late response for another is dropped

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
    _activeAudio = audio;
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
      if (humClipIdRef.current === clipId) setHumClipError(true);
    }
  }, [roomId, playHumAudio]);

  const handleHumRecording = (recording) => {
    setHumRecording(recording);
    if (recording) stopAudio();
  };

  // Plays the preview starting at `offset` seconds (used to resume after
  // "Seguir escuchando"). The round never lasts more than its length (30s),
  // and the audio stops after the audible part ("Solo la intro": 3s).
  const playPreview = useCallback((url, offset = 0) => {
    stopGameAudio();
    audioRef.current = null;
    const roundMs = roundMsRef.current;
    const listenMs = listenMsRef.current;
    const offsetMs = Math.max(offset, 0) * 1000;
    setProgress(Math.min((offsetMs / roundMs) * 100, 100));
    if (offsetMs >= roundMs) return;

    const runProgress = (audio) => {
      const startTime = Date.now();
      if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
      progressIntervalRef.current = setInterval(() => {
        const listened = offsetMs + (Date.now() - startTime);
        setProgress(Math.min((listened / roundMs) * 100, 100));
        if (audio && listened >= listenMs) audio.pause();

        if (listened >= roundMs) {
          clearInterval(progressIntervalRef.current);
          progressIntervalRef.current = null;
          if (audio) audio.pause();
        }
      }, 100);
    };

    // In person, devices other than the creator's only show the progress bar
    if (!canHearAudio() || offsetMs >= listenMs) {
      runProgress(null);
      return;
    }

    const audio = new Audio(url);
    audioRef.current = audio;
    _activeAudio = audio;
    audio.addEventListener("timeupdate", () => {
      if (audio.currentTime * 1000 >= listenMs) audio.pause();
    });

    audio.addEventListener("canplaythrough", () => {
      // The round may have moved on (someone stopped) before the audio loaded
      if (_activeAudio !== audio) return;
      if (offsetMs > 0) audio.currentTime = offsetMs / 1000;
      audio.play().catch(() => {});
      runProgress(audio);
    }, { once: true });

    audio.addEventListener("error", () => {
      clearAllTimers();
    }, { once: true });

    audio.load();
  }, [clearAllTimers, canHearAudio]);

  // Countdown bar for the THINKING phase. `remainingMs` < THINK_MS when
  // syncing after a reconnect.
  const startThinkCountdown = useCallback((remainingMs = THINK_MS, totalMs = THINK_MS) => {
    if (thinkIntervalRef.current) clearInterval(thinkIntervalRef.current);
    const startTime = Date.now();
    setThinkTime(Math.max((remainingMs / totalMs) * 100, 0));
    thinkIntervalRef.current = setInterval(() => {
      const left = remainingMs - (Date.now() - startTime);
      setThinkTime(Math.max((left / totalMs) * 100, 0));
      if (left <= 0) {
        clearInterval(thinkIntervalRef.current);
        thinkIntervalRef.current = null;
      }
    }, 100);
  }, []);

  // Round end: the song plays in a loop until the next round (pausable)
  const playSongLoop = useCallback((url) => {
    stopGameAudio();
    setRevealPlaying(false);
    if (!canHearAudio()) return;
    const audio = new Audio(url);
    audio.loop = true;
    audio.addEventListener("play", () => setRevealPlaying(true));
    audio.addEventListener("pause", () => setRevealPlaying(false));
    audioRef.current = audio;
    _activeAudio = audio;
    audio.play().catch(() => setRevealPlaying(false));
  }, [canHearAudio]);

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
    const toastTimers = toastTimersRef.current;

    function applyVariant(data) {
      if ("humAvailable" in data) setHumAvailable(!!data.humAvailable);
      if (!data.variant) return;
      setVariant(data.variant);
      roundMsRef.current = (data.roundSeconds || PREVIEW_MS / 1000) * 1000;
      listenMsRef.current = (data.listenSeconds || PREVIEW_MS / 1000) * 1000;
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
        const mine = !!u && data.userId === u.id;
        setRoundNotice((data.reason === "hum_limit" || data.reason === "hum_original") && mine && data.message
          ? data.message
          : data.reason ? wrongAnswerText(data.reason, data.username, mine, data.guess, data.eliminated) : null);
      }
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
      setPhase(PHASES.CONNECTING);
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
            break;

          case "hum_checking":
            if (thinkIntervalRef.current) {
              clearInterval(thinkIntervalRef.current);
              thinkIntervalRef.current = null;
            }
            setCheckingName(data.hummerName);
            break;

          case "hum_retry": {
            const u = userRef.current;
            const isMe = !!u && data.hummerId === u.id;
            const heard = guessText(data.heard);
            setCheckingName(null);
            setAnswerBusy(false);
            setHumTurn((prev) => (prev ? { ...prev, attemptsLeft: data.attemptsLeft } : prev));
            const missed = data.original ? data.message : heard ? `Tu tarareo sonó a ${heard}, pero no era.` : "No reconocimos la canción en tu tarareo.";
            setRoundNotice(isMe
              ? `${missed} Te queda ${attemptsText(data.attemptsLeft)} más`
              : `No reconocimos el tarareo de ${data.hummerName}. Le queda ${attemptsText(data.attemptsLeft)} más`);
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
            break;

          case "guess_wrong": {
            const u = userRef.current;
            const isMe = !!u && data.userId === u.id;
            if (isMe) {
              setAnswerBusy(false);
              setHumTurn((prev) => (prev ? { ...prev, triesLeft: data.triesLeft } : prev));
            }
            setRoundNotice(missText("wrong", data.username, isMe, data.guess));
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
              // I stopped — enter THINKING phase
              setPhase(PHASES.THINKING);
            } else {
              // Someone else stopped — WATCHING
              setPhase(PHASES.WATCHING);
              setStopperName(data.username);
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
            setRoundNotice(wrongAnswerText(data.reason, data.username, isMe, data.guess, data.eliminated));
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
            break;

          case "back_to_lobby":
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
        if (fatalRef.current || pageHidden) return;
        // Try reconnecting after 2s
        reconnectTimeoutRef.current = setTimeout(() => {
          connect();
        }, RECONNECT_MS);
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
      if (event.persisted && !wsRef.current) connect();
    }

    fatalRef.current = false;
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    connect();
    fetchGenres();

    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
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

  // ── Render ──

  const creatorName = players.find((p) => p.isCreator)?.username || "el creador";
  const variantInfo = variantById(variant);
  const humIt = variant === "hum_it";
  const minPlayers = humIt ? 2 : 1;

  // "Tarareala vos": who hums, and who ran out of picks
  const humChips = (
    <div className="game-players-list game-players-inline">
      {players.map((p) => {
        const hummer = humTurn && p.id === humTurn.hummerId;
        return (
          <div
            key={p.id}
            className={`game-player-chip mini${hummer ? " hum-it-hummer" : !p.canStop ? " eliminated" : ""}${p.connected === false ? " disconnected" : ""}`}
          >
            {hummer && <span aria-hidden="true">🎙️ </span>}
            {p.username}
            {p.connected === false && <span className="game-player-offline">(desconectado)</span>}
          </div>
        );
      })}
    </div>
  );

  const humCountdown = (
    <div className="game-replay">
      <div className="game-progress-bar game-progress-countdown">
        <div className="game-progress-fill" style={{ width: `${thinkTime}%` }}></div>
      </div>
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
    <button type="button" className="game-leave-btn" onClick={handleLeave}>
      {isAdmin ? "Cerrar la sala" : "Salir de la sala"}
    </button>
  );

  return (
    <div className="game-page">
      <div className="game-card game-card-multi">

        {/* CONNECTING */}
        {phase === PHASES.CONNECTING && (
          <>
            <div className="game-loading-spinner"></div>
            <p className="game-prompt">Conectando...</p>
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
            <h1>Adivina la Canción</h1>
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
              <div className="game-players-list">
                {players.map((p) => (
                  <div key={p.id} className={`game-player-chip${p.isCreator ? " admin" : ""}${p.connected === false ? " disconnected" : ""}`}>
                    <span className="game-player-name">{p.username}</span>
                    {p.isCreator && <span className="game-admin-badge">🎧 Anfitrión</span>}
                    {p.connected === false && <span className="game-player-offline">(desconectado)</span>}
                  </div>
                ))}
              </div>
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
                    disabled={!isAdmin}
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
              <p className="game-genres-label">Variante:</p>
              <div className="variant-options">
                {VARIANTS.map((v) => {
                  const unavailable = v.needsHum && !humAvailable;
                  return (
                    <button
                      key={v.id}
                      type="button"
                      className={`game-mode-card variant-card${variant === v.id ? " game-mode-selected" : ""}${isAdmin ? "" : " readonly"}`}
                      onClick={() => handleSetVariant(v.id)}
                      disabled={!isAdmin || unavailable}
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
                <p className="game-genres-label">Elegí una o más categorías:</p>
                {loadingGenres ? (
                  <div className="game-loading-spinner"></div>
                ) : (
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
                )}
                <button
                  className="btn btn-record"
                  onClick={handleStart}
                  disabled={players.length < minPlayers || (!!match && (match.done || players.filter((p) => p.connected !== false).length < 2))}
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
                disabled={match.done || players.filter((p) => p.connected !== false).length < 2}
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
            <p className="game-prompt">Escuchando... presiona PARAR cuando sepas la canción</p>
            {variant !== "normal" && (
              <p className="variant-hint">{variantInfo.emoji} {variantInfo.label}: {variantInfo.description}</p>
            )}
            {mode === "in_person" && !isAdmin && (
              <p className="game-mode-hint">🔊 La música suena en el dispositivo de {creatorName}</p>
            )}
            {roundNotice && <p className="game-round-notice">{roundNotice}</p>}
            <div className="game-replay">
              <div className="game-progress-bar">
                <div className="game-progress-fill" style={{ width: `${progress}%` }}></div>
              </div>
            </div>

            {/* Player chips */}
            <div className="game-players-list game-players-inline">
              {players.map((p) => (
                <div
                  key={p.id}
                  className={`game-player-chip mini${!p.canStop ? " eliminated" : ""}${p.connected === false ? " disconnected" : ""}${p.eliminated ? " variant-out" : ""}`}
                  title={p.connected === false ? "Desconectado, esperando que vuelva" : undefined}
                >
                  {p.username}
                  {!p.canStop && <span className="game-status-dot red"></span>}
                  {p.eliminated && <span className="variant-out-tag">afuera</span>}
                  {p.connected === false && <span className="game-player-offline">(desconectado)</span>}
                </div>
              ))}
            </div>

            {eliminated ? (
              <p className="game-hint">Quedaste afuera: mirá cómo sigue la partida</p>
            ) : canStop ? (
              <button className="btn game-btn-parar" onClick={handleStop}>PARAR</button>
            ) : (
              <p className="game-hint">Ya usaste tu PARAR en esta ronda</p>
            )}
            <button type="button" className="game-leave-btn" onClick={handleLeave}>
              {match && !gameOver ? "Abandonar el partido" : isAdmin ? "Cerrar la sala" : "Salir de la sala"}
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
            <p className="game-prompt">{answerPrompt(variant)}</p>
            <div className="game-replay">
              <div className="game-progress-bar game-progress-countdown">
                <div className="game-progress-fill" style={{ width: `${thinkTime}%` }}></div>
              </div>
            </div>
            <VariantAnswer
              variant={variant}
              onPick={handleAnswer}
              onHum={handleHum}
              humEnabled={humEnabled}
              busy={answerBusy || !!checkingName}
              busyText={checkingName ? "Analizando tu tarareo..." : "Validando tu respuesta..."}
            />
            <div className="game-thinking-buttons">
              <button className="btn btn-record" onClick={handleKeepListening} disabled={answerBusy || !!checkingName}>Seguir escuchando</button>
              <button className="btn game-btn-rindo" onClick={handleGiveUp} disabled={answerBusy || !!checkingName}>Me rindo</button>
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
            <p className="game-waiting-text">
              {checkingName ? `${checkingName} tarareó la canción, analizando...` : `${stopperName} está pensando...`}
            </p>
            <div className="game-replay">
              <div className="game-progress-bar game-progress-countdown">
                <div className="game-progress-fill" style={{ width: `${thinkTime}%` }}></div>
              </div>
            </div>
          </>
        )}

        {/* HUMMING: my turn to hum ("Tarareala vos") */}
        {phase === PHASES.HUMMING && humTurn && (
          <>
            <p className="game-prompt">🎙️ Te toca tararear</p>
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
              busy={answerBusy || !!checkingName}
              busyText="Analizando tu tarareo..."
            />
            {humChips}
            {leaveButton}
          </>
        )}

        {/* HUM_WAIT: someone else is humming */}
        {phase === PHASES.HUM_WAIT && humTurn && (
          <>
            <div className="game-listening hum-it-mic" aria-hidden="true">🎙️</div>
            <p className="game-waiting-text">
              {checkingName
                ? `Analizando el tarareo de ${checkingName}...`
                : mode === "in_person"
                  ? `Le toca tararear a ${humTurn.hummerName}: escuchalo en vivo`
                  : `Le toca tararear a ${humTurn.hummerName}...`}
            </p>
            {humCountdown}
            {roundNotice && <p className="game-round-notice">{roundNotice}</p>}
            {humChips}
            {leaveButton}
          </>
        )}

        {/* GUESSING: the hum was validated, I guess */}
        {phase === PHASES.GUESSING && humTurn && (
          <>
            <p className="game-prompt">¿Qué canción tarareó {humTurn.hummerName}?</p>
            {humTurn.relay && humClipError ? (
              <>
                <p className="answer-error">No se pudo cargar el tarareo.</p>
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
                  busy={answerBusy}
                  busyText="Validando tu respuesta..."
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
            <p className="game-prompt">🎶 ¡Tu tarareo valió!</p>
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
                      <p className="game-congrats">¡{winnerName} adivinó el tarareo de {humWin.hummerName}!</p>
                      <p className="game-round-notice">
                        +{humWin.points} para {winnerName}{humWin.hummerPoints ? `, +${humWin.hummerPoints} para ${humWin.hummerName}` : ""}
                      </p>
                    </>
                  ) : (
                    <p className="game-congrats">{winnerName} adivinó{winMethod === "hum" ? " tarareando" : ""}!</p>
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
                  <p className="game-congrats">La canción era:</p>
                </>
              )}
              {roundNotice && <p className="game-round-notice">{roundNotice}</p>}
            </div>

            {/* Song card */}
            {songInfo && (
              <div className="game-song-card">
                {songInfo.cover && <img src={songInfo.cover} alt="Cover" className="game-song-cover" />}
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
                {!gameOver && <button className="btn btn-record" onClick={handleNextRound}>Siguiente canción</button>}
                {(!match || gameOver) && <button className="btn game-btn-rindo" onClick={handleBackToLobby}>Volver al lobby</button>}
              </div>
            )}
            {!isAdmin && match && !gameOver && (
              <div className="game-round-end-buttons">
                <button className="btn btn-record" onClick={handleNextRound}>Siguiente canción</button>
              </div>
            )}
            {!isAdmin && !match && (
              <p className="game-waiting-text">{gameOver ? "Esperando que el creador vuelva al lobby..." : "Esperando al creador..."}</p>
            )}
            {match && gameOver && (
              <Link to={`/tournaments/${match.tournamentId}`} className="btn btn-record game-match-link">Ver el torneo</Link>
            )}
            <button type="button" className="game-leave-btn" onClick={handleLeave}>
              {match && !gameOver ? "Abandonar el partido" : isAdmin ? "Cerrar la sala" : "Salir de la sala"}
            </button>
          </>
        )}

        {/* LEFT: I left the room */}
        {phase === PHASES.LEFT && (
          <>
            <h1>Saliste de la sala</h1>
            {gameResult && <GameResultPrompt key={gameResult.resultId} result={gameResult} />}
            <div className="game-round-end-buttons">
              <Link to="/game" className="btn btn-record" style={{ textDecoration: "none", textAlign: "center" }}>Volver a salas</Link>
            </div>
          </>
        )}

        {/* ERROR */}
        {phase === PHASES.ERROR && (
          <>
            <p className="status error">{error}</p>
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

        {/* Player join/leave notices */}
        {toasts.length > 0 && (
          <div className="game-toasts" role="status" aria-live="polite">
            {toasts.map((t) => (
              <p key={t.id} className={`game-toast${t.good ? " good" : ""}`}>{t.text}</p>
            ))}
          </div>
        )}

        {/* Floating error toast */}
        {error && phase !== PHASES.ERROR && (
          <p className="game-error-toast" onClick={() => setError(null)}>{error}</p>
        )}
      </div>
    </div>
  );
}
