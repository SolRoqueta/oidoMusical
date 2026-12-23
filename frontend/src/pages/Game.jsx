import { useState, useRef, useEffect, useCallback } from "react";
import { useParams, Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";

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
  ERROR: "ERROR",
};

const PREVIEW_MS = 30000;
const THINK_MS = 10000;

function wrongAnswerText(reason, name, isMe) {
  if (isMe) {
    if (reason === "timeout") return "Se te acabo el tiempo";
    if (reason === "give_up") return "Te rendiste";
    return "Te equivocaste";
  }
  if (reason === "timeout") return `A ${name} se le acabo el tiempo`;
  if (reason === "give_up") return `${name} se rindio`;
  if (reason === "disconnect") return `${name} se desconecto`;
  return `${name} se equivoco`;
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
  const [options, setOptions] = useState([]);              // only the player who stopped gets them
  const [chosenOptionId, setChosenOptionId] = useState(null);
  const [correctOptionId, setCorrectOptionId] = useState(null);
  const [roundNotice, setRoundNotice] = useState(null);    // "X se equivoco", etc.

  const wsRef = useRef(null);
  const audioRef = useRef(null);
  const progressIntervalRef = useRef(null);
  const thinkIntervalRef = useRef(null);
  const reconnectTimeoutRef = useRef(null);
  const userRef = useRef(user);
  useEffect(() => { userRef.current = user; }, [user]);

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
  }, []);

  // Plays the preview starting at `offset` seconds (used to resume after
  // "Seguir escuchando"). The total listening time never exceeds 30s.
  const playPreview = useCallback((url, offset = 0) => {
    stopGameAudio();
    audioRef.current = null;
    const offsetMs = Math.max(offset, 0) * 1000;
    setProgress(Math.min((offsetMs / PREVIEW_MS) * 100, 100));
    if (offsetMs >= PREVIEW_MS) return;

    const audio = new Audio(url);
    audioRef.current = audio;
    _activeAudio = audio;

    audio.addEventListener("canplaythrough", () => {
      // The round may have moved on (someone stopped) before the audio loaded
      if (_activeAudio !== audio) return;
      if (offsetMs > 0) audio.currentTime = offsetMs / 1000;
      audio.play().catch(() => {});
      const startTime = Date.now();

      if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
      progressIntervalRef.current = setInterval(() => {
        const listened = offsetMs + (Date.now() - startTime);
        setProgress(Math.min((listened / PREVIEW_MS) * 100, 100));

        if (listened >= PREVIEW_MS) {
          clearInterval(progressIntervalRef.current);
          progressIntervalRef.current = null;
          audio.pause();
        }
      }, 100);
    }, { once: true });

    audio.addEventListener("error", () => {
      clearAllTimers();
    }, { once: true });

    audio.load();
  }, [clearAllTimers]);

  const playSongLoop = useCallback((url) => {
    stopGameAudio();
    const audio = new Audio(url);
    audio.loop = true;
    audioRef.current = audio;
    _activeAudio = audio;
    audio.play().catch(() => {});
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

    function connect() {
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
            // Sync phase with server state on connect/reconnect
            if (data.state === "LOBBY") setPhase(PHASES.LOBBY);
            else if (data.state === "PLAYING") setPhase(PHASES.PLAYING);
            else if (data.state === "THINKING") setPhase(PHASES.WATCHING);
            else if (data.state === "ROUND_END") setPhase(PHASES.ROUND_END);
            break;

          case "players":
            setPlayers(data.players);
            {
              const creator = data.players.find((p) => p.isCreator);
              if (creator) setCreatorId(creator.id);
              const u = userRef.current;
              if (u) {
                const me = data.players.find((p) => p.id === u.id);
                if (me) setCanStop(me.canStop);
              }
            }
            break;

          case "game_start":
            setPhase(PHASES.PLAYING);
            setSongInfo(null);
            setProgress(0);
            setThinkTime(100);
            setRoundResult(null);
            setWinnerName(null);
            setStopperName(null);
            setCanStop(true);
            setOptions([]);
            setChosenOptionId(null);
            setCorrectOptionId(null);
            setRoundNotice(null);
            previewUrlRef = data.previewUrl;
            playPreview(data.previewUrl);
            break;

          case "player_stopped": {
            const u = userRef.current;
            clearAllTimers();
            stopAudio();
            setRoundNotice(null);
            if (u && data.userId === u.id) {
              // I stopped — enter THINKING phase
              setPhase(PHASES.THINKING);
              setThinkTime(100);
              // Start 10s countdown locally
              const startTime = Date.now();
              const duration = THINK_MS;
              thinkIntervalRef.current = setInterval(() => {
                const elapsed = Date.now() - startTime;
                const pct = Math.max(100 - (elapsed / duration) * 100, 0);
                setThinkTime(pct);
                if (elapsed >= duration) {
                  clearInterval(thinkIntervalRef.current);
                  thinkIntervalRef.current = null;
                }
              }, 100);
            } else {
              // Someone else stopped — WATCHING
              setPhase(PHASES.WATCHING);
              setStopperName(data.username);
              setThinkTime(100);
              // Show countdown visually
              const startTime = Date.now();
              const duration = THINK_MS;
              thinkIntervalRef.current = setInterval(() => {
                const elapsed = Date.now() - startTime;
                const pct = Math.max(100 - (elapsed / duration) * 100, 0);
                setThinkTime(pct);
                if (elapsed >= duration) {
                  clearInterval(thinkIntervalRef.current);
                  thinkIntervalRef.current = null;
                }
              }, 100);
            }
            break;
          }

          case "options":
            setOptions(data.options || []);
            setChosenOptionId(null);
            break;

          case "answer_wrong": {
            const u = userRef.current;
            const isMe = !!u && data.userId === u.id;
            clearAllTimers();
            setPhase(PHASES.PLAYING);
            setStopperName(null);
            setRoundNotice(wrongAnswerText(data.reason, data.username, isMe));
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
            clearAllTimers();
            stopAudio();
            setPhase(PHASES.ROUND_END);
            setSongInfo(data.song);
            setScores(data.scores);
            setRoundResult("won");
            setWinnerName(data.winnerName);
            setCorrectOptionId(data.correctOptionId || null);
            setRoundNotice(null);
            if (previewUrlRef) playSongLoop(previewUrlRef);
            break;

          case "round_lost":
            clearAllTimers();
            stopAudio();
            setPhase(PHASES.ROUND_END);
            setSongInfo(data.song);
            setScores(data.scores);
            setRoundResult("lost");
            setWinnerName(null);
            setCorrectOptionId(data.correctOptionId || null);
            {
              const u = userRef.current;
              setRoundNotice(data.reason
                ? wrongAnswerText(data.reason, data.username, !!u && data.userId === u.id)
                : null);
            }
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
            setOptions([]);
            setChosenOptionId(null);
            setCorrectOptionId(null);
            setRoundNotice(null);
            break;

          case "room_closed":
            clearAllTimers();
            stopAudio();
            setError(data.message || "La sala fue cerrada");
            setPhase(PHASES.ERROR);
            break;

          case "error":
            setError(data.message);
            break;
        }
      };

      ws.onclose = () => {
        wsRef.current = null;
        clearAllTimers();
        stopAudio();
        // Try reconnecting after 2s
        reconnectTimeoutRef.current = setTimeout(() => {
          connect();
        }, 2000);
      };

      ws.onerror = () => {
        // onclose will fire after this
      };
    }

    connect();
    fetchGenres();

    return () => {
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      if (wsRef.current) {
        wsRef.current.onclose = null; // prevent reconnect on unmount
        wsRef.current.close();
        wsRef.current = null;
      }
      clearAllTimers();
      stopAudio();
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

  const handleStart = () => {
    wsSend({ type: "start", genres: [...selectedGenres] });
  };

  const handleStop = () => {
    wsSend({ type: "stop" });
  };

  const handleAnswer = (optionId) => {
    if (chosenOptionId) return;
    setChosenOptionId(optionId);
    wsSend({ type: "answer", optionId });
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

  // ── Render ──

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
            <h1>Adiviná la Canción</h1>
            <p className="subtitle">Sala de {players.find((p) => p.isCreator)?.username || "..."}</p>

            <Link to="/game" className="game-back-link">Volver a salas</Link>

            {/* Player list */}
            <div className="game-players-section">
              <p className="game-players-title">Jugadores conectados ({players.length})</p>
              <div className="game-players-list">
                {players.map((p) => (
                  <div key={p.id} className={`game-player-chip${p.isCreator ? " admin" : ""}`}>
                    <span className="game-player-name">{p.username}</span>
                    {p.isCreator && <span className="game-admin-badge">Admin</span>}
                  </div>
                ))}
              </div>
            </div>

            {/* Genre selection — admin only */}
            {isAdmin && (
              <>
                <p className="game-genres-label">Seleccioná categorías:</p>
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
            <p className="game-prompt">Escuchando... presioná PARAR cuando sepas la canción</p>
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
                  className={`game-player-chip mini${!p.canStop ? " eliminated" : ""}`}
                >
                  {p.username}
                  {!p.canStop && <span className="game-status-dot red"></span>}
                </div>
              ))}
            </div>

            {canStop ? (
              <button className="btn game-btn-parar" onClick={handleStop}>PARAR</button>
            ) : (
              <p className="game-hint">Ya usaste tu PARAR en esta ronda</p>
            )}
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
            <p className="game-prompt">¿Que cancion es?</p>
            <div className="game-replay">
              <div className="game-progress-bar game-progress-countdown">
                <div className="game-progress-fill" style={{ width: `${thinkTime}%` }}></div>
              </div>
            </div>
            {options.length > 0 ? (
              <div className="game-options">
                {options.map((o) => (
                  <button
                    key={o.id}
                    className={`game-option${chosenOptionId === o.id ? " game-option-chosen" : ""}`}
                    onClick={() => handleAnswer(o.id)}
                    disabled={!!chosenOptionId}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            ) : (
              <div className="game-loading-spinner"></div>
            )}
            <div className="game-thinking-buttons">
              <button className="btn btn-record" onClick={handleKeepListening} disabled={!!chosenOptionId}>Seguir escuchando</button>
              <button className="btn game-btn-rindo" onClick={handleGiveUp} disabled={!!chosenOptionId}>Me rindo</button>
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
            <p className="game-waiting-text">{stopperName} esta pensando...</p>
            <div className="game-replay">
              <div className="game-progress-bar game-progress-countdown">
                <div className="game-progress-fill" style={{ width: `${thinkTime}%` }}></div>
              </div>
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
                  <p className="game-congrats">{winnerName} adivino!</p>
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
                  <p className="game-congrats">La cancion era:</p>
                </>
              )}
              {roundNotice && <p className="game-round-notice">{roundNotice}</p>}
            </div>

            {/* Options I had, with the correct one marked */}
            {options.length > 0 && correctOptionId && (
              <div className="game-options game-options-result">
                {options.map((o) => {
                  let cls = "game-option";
                  if (o.id === correctOptionId) cls += " game-option-correct";
                  else if (o.id === chosenOptionId) cls += " game-option-wrong";
                  return <div key={o.id} className={cls}>{o.label}</div>;
                })}
              </div>
            )}

            {/* Song card */}
            {songInfo && (
              <div className="game-song-card">
                {songInfo.cover && <img src={songInfo.cover} alt="Cover" className="game-song-cover" />}
                <div className="game-song-info">
                  <span className="game-song-title">{songInfo.title}</span>
                  <span className="game-song-artist">{songInfo.artist}</span>
                  {songInfo.album && <span className="game-song-album">{songInfo.album}</span>}
                </div>
              </div>
            )}

            {/* Sound wave */}
            <div className="game-sound-wave">
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
              <div className="game-wave-bar"></div>
            </div>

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
                <button className="btn btn-record" onClick={handleNextRound}>Siguiente cancion</button>
                <button className="btn game-btn-rindo" onClick={handleBackToLobby}>Volver al lobby</button>
              </div>
            )}
            {!isAdmin && (
              <p className="game-waiting-text">Esperando al creador...</p>
            )}
          </>
        )}

        {/* ERROR */}
        {phase === PHASES.ERROR && (
          <>
            <p className="status error">{error}</p>
            <div className="game-round-end-buttons">
              <button className="btn btn-record" onClick={() => window.location.reload()}>Reintentar</button>
              <Link to="/game" className="btn game-btn-rindo" style={{ textDecoration: "none", textAlign: "center" }}>Volver a salas</Link>
            </div>
          </>
        )}

        {/* Floating error toast */}
        {error && phase !== PHASES.ERROR && (
          <p className="game-error-toast" onClick={() => setError(null)}>{error}</p>
        )}
      </div>
    </div>
  );
}
