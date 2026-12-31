import { useState, useRef, useEffect, useCallback } from "react";
import { useParams, Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { closeRoom } from "../utils/gameRooms";
import AnswerInput from "../components/AnswerInput";
import ThinkTimer from "../components/ThinkTimer";
import GameResultPrompt from "../components/GameResultPrompt";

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
  ROUND_END: "ROUND_END",
  LEFT: "LEFT", // I left the room with "Salir de la sala"
  ERROR: "ERROR",
};

const PREVIEW_MS = 30000;
const THINK_MS = 30000; // time to type or hum the answer (the server sends the real value)
const RECONNECT_MS = 2000;
// Give up after ~1 minute of failed reconnects and say so, instead of "Conectando..." forever
const MAX_RECONNECTS = 30;
const NOTICE_MS = 4000;
// Close codes >= 4000 are rejections the server says retrying won't fix
const WS_CLOSE_FATAL = 4000;

// `guess` is the song they answered ({ title, artist }), or what ACRCloud heard in the hum
function wrongAnswerText(reason, name, isMe, guess) {
  const said = guess ? `${guess.title} — ${guess.artist}` : null;
  if (isMe) {
    if (reason === "timeout") return "Se te acabó el tiempo";
    if (reason === "give_up") return "Te rendiste";
    if (reason === "hum") return said ? `Tu tarareo sonó a ${said}, pero no era` : "No reconocimos tu tarareo";
    return said ? `Te equivocaste: no era ${said}` : "Te equivocaste";
  }
  if (reason === "timeout") return `A ${name} se le acabó el tiempo`;
  if (reason === "give_up") return `${name} se rindió`;
  if (reason === "disconnect") return `${name} se desconectó`;
  if (reason === "hum") return `${name} tarareó, pero no era la canción`;
  return said ? `${name} se equivocó: dijo ${said}` : `${name} se equivocó`;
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
  const [reconnecting, setReconnecting] = useState(false); // the socket dropped and we're retrying
  const [audioBlocked, setAudioBlocked] = useState(false); // the browser refused to autoplay the preview
  const [genresError, setGenresError] = useState(false);

  const wsRef = useRef(null);
  const audioRef = useRef(null);
  const progressIntervalRef = useRef(null);
  const thinkIntervalRef = useRef(null);
  const reconnectTimeoutRef = useRef(null);
  const reconnectAttemptsRef = useRef(0);
  const listenRef = useRef({ startTime: 0, offsetMs: 0 }); // current listening segment, to resync audio
  const fatalRef = useRef(false); // set when the server rejected us for good: stop reconnecting
  const leftRef = useRef(false);  // I pressed "Salir de la sala": ignore the room closing after it
  const toastIdRef = useRef(0);
  const toastTimersRef = useRef(new Set());
  const userRef = useRef(user);
  useEffect(() => { userRef.current = user; }, [user]);
  const modeRef = useRef("online");
  const creatorIdRef = useRef(null);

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
    setAudioBlocked(false);
  }, []);

  // Plays the preview starting at `offset` seconds (used to resume after
  // "Seguir escuchando"). The total listening time never exceeds 30s.
  const playPreview = useCallback((url, offset = 0) => {
    stopGameAudio();
    audioRef.current = null;
    setAudioBlocked(false);
    const offsetMs = Math.max(offset, 0) * 1000;
    setProgress(Math.min((offsetMs / PREVIEW_MS) * 100, 100));
    if (offsetMs >= PREVIEW_MS) return;

    const runProgress = (audio) => {
      const startTime = Date.now();
      listenRef.current = { startTime, offsetMs };
      if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
      progressIntervalRef.current = setInterval(() => {
        const listened = offsetMs + (Date.now() - startTime);
        setProgress(Math.min((listened / PREVIEW_MS) * 100, 100));

        if (listened >= PREVIEW_MS) {
          clearInterval(progressIntervalRef.current);
          progressIntervalRef.current = null;
          if (audio) audio.pause();
        }
      }, 100);
    };

    // In person, devices other than the creator's only show the progress bar
    if (!canHearAudio()) {
      runProgress(null);
      return;
    }

    const audio = new Audio(url);
    audioRef.current = audio;
    _activeAudio = audio;

    audio.addEventListener("canplaythrough", () => {
      // The round may have moved on (someone stopped) before the audio loaded
      if (_activeAudio !== audio) return;
      if (offsetMs > 0) audio.currentTime = offsetMs / 1000;
      audio.play().catch((err) => {
        // Autoplay policy (e.g. a reload mid-game, with no tap yet): ask for one
        if (err?.name === "NotAllowedError" && _activeAudio === audio) setAudioBlocked(true);
      });
      runProgress(audio);
    }, { once: true });

    audio.addEventListener("error", () => {
      clearAllTimers();
    }, { once: true });

    audio.load();
  }, [clearAllTimers, canHearAudio]);

  // Countdown bar for the THINKING phase. `remainingMs` < THINK_MS when
  // syncing after a reconnect.
  const startThinkCountdown = useCallback((remainingMs = THINK_MS) => {
    if (thinkIntervalRef.current) clearInterval(thinkIntervalRef.current);
    const startTime = Date.now();
    setThinkTime(Math.max((remainingMs / THINK_MS) * 100, 0));
    thinkIntervalRef.current = setInterval(() => {
      const left = remainingMs - (Date.now() - startTime);
      setThinkTime(Math.max((left / THINK_MS) * 100, 0));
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

  // The tap the browser wanted: play from where the shared timeline is now
  const unblockAudio = () => {
    const audio = audioRef.current;
    if (!audio) return;
    const { startTime, offsetMs } = listenRef.current;
    const at = (offsetMs + (Date.now() - startTime)) / 1000;
    if (at < PREVIEW_MS / 1000) audio.currentTime = at;
    audio.play().then(() => setAudioBlocked(false)).catch(() => {});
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
      setGenresError(false);
    } catch {
      // The game still works with "Todas"; just say why the list is missing
      setGenresError(true);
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

    function applyPlayers(list) {
      setPlayers(list);
      const creator = list.find((p) => p.isCreator);
      if (creator) {
        creatorIdRef.current = creator.id;
        setCreatorId(creator.id);
      }
      amCreator = !!creator && !!userRef.current && creator.id === userRef.current.id;
      const u = userRef.current;
      if (u) {
        const me = list.find((p) => p.id === u.id);
        if (me) setCanStop(me.canStop);
      }
    }

    function applyRoundEnd(data) {
      const u = userRef.current;
      setPhase(PHASES.ROUND_END);
      setSongInfo(data.song);
      setScores(data.scores);
      setAnswerBusy(false);
      setCheckingName(null);
      if (data.type === "round_won") {
        setRoundResult("won");
        setWinnerName(data.winnerName);
        setWinMethod(data.method || null);
        setRoundNotice(null);
      } else {
        setRoundResult("lost");
        setWinnerName(null);
        setWinMethod(null);
        setRoundNotice(data.reason
          ? wrongAnswerText(data.reason, data.username, !!u && data.userId === u.id, data.guess)
          : null);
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
      setError(null);
      setStopperName(null);
      setRoundNotice(null);
      setAnswerBusy(false);
      setCheckingName(null);
      if (data.previewUrl) previewUrlRef = data.previewUrl;

      if (data.state === "PLAYING") {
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
      } else if (data.state === "ROUND_END") {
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
      setReconnecting(reconnectAttemptsRef.current > 0);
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
            reconnectAttemptsRef.current = 0;
            setReconnecting(false);
            applyStateSync(data);
            break;

          case "players":
            applyPlayers(data.players);
            break;

          case "mode":
            modeRef.current = data.mode;
            setMode(data.mode);
            break;

          case "player_event":
            showToast(
              playerEventText(data.event, data.username),
              data.event === "joined" || data.event === "reconnected",
            );
            break;

          case "game_start":
            setGameResult(null);
            setPhase(PHASES.PLAYING);
            setSongInfo(null);
            setProgress(0);
            setThinkTime(100);
            setRoundResult(null);
            setWinnerName(null);
            setStopperName(null);
            setCanStop(true);
            setAnswerBusy(false);
            setCheckingName(null);
            setRoundNotice(null);
            previewUrlRef = data.previewUrl;
            playPreview(data.previewUrl);
            break;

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
            setRoundNotice(wrongAnswerText(data.reason, data.username, isMe, data.guess));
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
            clearAllTimers();
            stopAudio();
            applyRoundEnd(data);
            if (previewUrlRef) playSongLoop(previewUrlRef);
            break;

          case "back_to_lobby":
            clearAllTimers();
            stopAudio();
            setPhase(PHASES.LOBBY);
            setSongInfo(null);
            setProgress(0);
            setThinkTime(100);
            setRoundResult(null);
            setCanStop(true);
            setAnswerBusy(false);
            setCheckingName(null);
            setRoundNotice(null);
            break;

          case "game_result":
            // The game ended for me (back to the lobby, room closed or I left): offer to publish it
            setGameResult(data.result);
            break;

          case "room_closed":
            fatalRef.current = true;
            clearAllTimers();
            stopAudio();
            if (leftRef.current) break;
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
        reconnectAttemptsRef.current += 1;
        if (reconnectAttemptsRef.current > MAX_RECONNECTS) {
          setReconnecting(false);
          setError(navigator.onLine === false
            ? "Te quedaste sin conexión. Cuando vuelva, tocá Reintentar."
            : "Se perdió la conexión con la sala. Tocá Reintentar para volver a entrar.");
          setPhase(PHASES.ERROR);
          return;
        }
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
      if (event.persisted && !wsRef.current) {
        reconnectAttemptsRef.current = 0;
        connect();
      }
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

  const handleStart = () => {
    wsSend({ type: "start", genres: [...selectedGenres] });
  };

  const handleStop = () => {
    wsSend({ type: "stop" });
  };

  // Typed answer: the suggestion the player picked. The server checks it.
  const handleAnswer = (track) => {
    if (answerBusy) return;
    setAnswerBusy(true);
    wsSend({ type: "answer", trackId: track.id });
  };

  // Hummed answer: uploaded over HTTP; the outcome comes over the WebSocket
  const handleHum = async (blob, filename) => {
    if (answerBusy) return;
    setAnswerBusy(true);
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

  return (
    <div className="game-page">
      <div className="game-card game-card-multi">

        {/* CONNECTING */}
        {phase === PHASES.CONNECTING && (
          <>
            <div className="game-loading-spinner"></div>
            <p className="game-prompt" role="status">{reconnecting ? "Se cortó la conexión. Reconectando..." : "Conectando..."}</p>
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
            <h1>Adiviná la canción</h1>
            <p className="subtitle">Sala de {players.find((p) => p.isCreator)?.username || "..."}</p>

            <Link to="/game" className="game-back-link">Volver a salas</Link>

            {gameResult && <GameResultPrompt key={gameResult.resultId} result={gameResult} />}

            {/* Rules, visible to everyone until the game starts */}
            <div className="game-rules">
              <p className="game-rules-title">Cómo se juega</p>
              <ul className="game-rules-list">
                {GAME_RULES.map((rule) => <li key={rule}>{rule}</li>)}
              </ul>
            </div>

            {/* Player list */}
            <div className="game-players-section">
              <p className="game-players-title">Jugadores conectados ({players.length})</p>
              <div className="game-players-list">
                {players.map((p) => (
                  <div key={p.id} className={`game-player-chip${p.isCreator ? " admin" : ""}${p.connected === false ? " disconnected" : ""}`}>
                    <span className="game-player-name">{p.username}</span>
                    {p.isCreator && <span className="game-admin-badge">Admin</span>}
                    {p.connected === false && <span className="game-player-offline">(desconectado)</span>}
                  </div>
                ))}
              </div>
            </div>

            {/* Game mode: the creator picks, everyone sees it */}
            <div className="game-mode-section">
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
            </div>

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
                )}
                {genresError && (
                  <p className="game-hint">No pudimos cargar las categorías: se juega con todas.</p>
                )}
                <button
                  className="btn btn-record"
                  onClick={handleStart}
                  disabled={players.length < 1}
                >
                  Empezar
                </button>
              </>
            )}

            {!isAdmin && (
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
            <p className="game-prompt">Escuchando… tocá PARAR cuando sepas la canción</p>
            {audioBlocked && (
              <button type="button" className="btn btn-record game-unmute" onClick={unblockAudio}>
                🔊 Tocá para escuchar
              </button>
            )}
            {mode === "in_person" && !isAdmin && (
              <p className="game-mode-hint">🔊 La música suena en el dispositivo de {creatorName}</p>
            )}
            {roundNotice && <p className="game-round-notice">{roundNotice}</p>}
            <div className="game-replay">
              <div className="game-progress-bar">
                <div
                  className="game-progress-fill"
                  style={{ width: `${progress}%` }}
                  role="progressbar"
                  aria-label="Fragmento escuchado"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(progress)}
                ></div>
              </div>
            </div>

            {/* Player chips */}
            <div className="game-players-list game-players-inline">
              {players.map((p) => (
                <div
                  key={p.id}
                  className={`game-player-chip mini${!p.canStop ? " eliminated" : ""}${p.connected === false ? " disconnected" : ""}`}
                  title={p.connected === false ? "Desconectado, esperando que vuelva" : undefined}
                >
                  {p.username}
                  {!p.canStop && <span className="game-status-dot red"></span>}
                  {p.connected === false && <span className="game-player-offline">(desconectado)</span>}
                </div>
              ))}
            </div>

            {canStop ? (
              <button className="btn game-btn-parar" onClick={handleStop}>PARAR</button>
            ) : (
              <p className="game-hint">Ya usaste tu PARAR en esta ronda</p>
            )}
            <button type="button" className="game-leave-btn" onClick={handleLeave}>
              {isAdmin ? "Cerrar la sala" : "Salir de la sala"}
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
            <p className="game-prompt">¿Qué canción es?</p>
            <div className="game-replay">
              <div className="game-progress-bar game-progress-countdown">
                <div className="game-progress-fill" style={{ width: `${thinkTime}%` }}></div>
              </div>
              <ThinkTimer percent={thinkTime} paused={!!checkingName} totalMs={THINK_MS} />
            </div>
            <AnswerInput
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
              <ThinkTimer percent={thinkTime} paused={!!checkingName} totalMs={THINK_MS} />
            </div>
          </>
        )}

        {/* ROUND_END */}
        {phase === PHASES.ROUND_END && (
          <>
            <div className="game-result">
              {roundResult === "won" ? (
                <>
                  <div className="game-result-icon correct">
                    <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                      <polyline points="22 4 12 14.01 9 11.01" />
                    </svg>
                  </div>
                  <p className="game-congrats">¡{winnerName} adivinó{winMethod === "hum" ? " tarareando" : ""}!</p>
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
                {songInfo.cover && <img src={songInfo.cover} alt="" className="game-song-cover" />}
                <div className="game-song-info">
                  <span className="game-song-title">{songInfo.title}</span>
                  <span className="game-song-artist">{songInfo.artist}</span>
                  {songInfo.album && <span className="game-song-album">{songInfo.album}</span>}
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
                    <span className="game-scoreboard-name">{s.username}</span>
                    <span className="game-scoreboard-points">{s.score} pts</span>
                  </div>
                ))}
              </div>
            )}

            {/* Admin controls */}
            {isAdmin && (
              <div className="game-round-end-buttons">
                <button className="btn btn-record" onClick={handleNextRound}>Siguiente canción</button>
                <button className="btn game-btn-rindo" onClick={handleBackToLobby}>Volver al lobby</button>
              </div>
            )}
            {!isAdmin && (
              <p className="game-waiting-text">Esperando al creador...</p>
            )}
            <button type="button" className="game-leave-btn" onClick={handleLeave}>
              {isAdmin ? "Cerrar la sala" : "Salir de la sala"}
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
              <button className="btn btn-record" onClick={() => window.location.reload()}>Reintentar</button>
              <Link to="/game" className="btn game-btn-rindo" style={{ textDecoration: "none", textAlign: "center" }}>Volver a salas</Link>
            </div>
          </>
        )}

        {/* Player join/leave notices */}
        {/* Always mounted: screen readers only announce changes to a live region that already exists */}
        <div className="game-toasts" role="status" aria-live="polite">
          {toasts.map((t) => (
            <p key={t.id} className={`game-toast${t.good ? " good" : ""}`}>{t.text}</p>
          ))}
        </div>

        {/* Floating error toast */}
        <div aria-live="assertive">
          {error && phase !== PHASES.ERROR && (
            <button type="button" className="game-error-toast" onClick={() => setError(null)} title="Cerrar">
              {error} <span aria-hidden="true">✕</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
