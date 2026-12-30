import { useState, useEffect, useCallback, useRef } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useAuth } from "../context/useAuth";
import { getAvatarEmoji } from "../utils/avatars";
import { getFriends } from "../utils/social";
import PublishPrompt from "../components/PublishPrompt";
import ConfirmDialog from "../components/ConfirmDialog";
import {
  getTournament,
  inviteToTournament,
  respondTournament,
  cancelTournament,
  playMatch,
  publishTournament,
  roundName,
  deadlineText,
  REASON_TEXT,
  STATUS_TEXT,
} from "../utils/tournaments";

const PLAYER_STATUS = { accepted: "Aceptó", invited: "Invitado", declined: "No aceptó" };

function MatchPlayer({ player, winnerId, done }) {
  if (!player) return <span className="tourney-player tbd">A definir</span>;
  const won = done && winnerId === player.id;
  const lost = done && winnerId !== player.id;
  return (
    <span className={`tourney-player${won ? " won" : ""}${lost ? " lost" : ""}`}>
      <span aria-hidden="true">{getAvatarEmoji(player.avatar)}</span>
      <span className="tourney-player-name">{player.username}</span>
      {won && <><span className="tourney-won-mark" aria-hidden="true">✓</span><span className="notif-sr">(ganó)</span></>}
    </span>
  );
}

function matchStatus(m) {
  if (m.status === "done") {
    const reason = REASON_TEXT[m.reason];
    return reason ? `Definido ${reason}` : "Jugado";
  }
  if (m.live) return "Jugándose ahora";
  if (m.status === "ready") return deadlineText(m.secondsLeft);
  return "Esperando rivales";
}

function Match({ match, onPlay, opening }) {
  const done = match.status === "done";
  const canPlay = match.mine && match.status === "ready";
  return (
    <li className={`tourney-match${match.mine ? " mine" : ""}`}>
      <MatchPlayer player={match.player1} winnerId={match.winnerId} done={done} />
      <span className="tourney-vs" aria-hidden="true">vs</span>
      <span className="notif-sr">contra</span>
      <MatchPlayer player={match.player2} winnerId={match.winnerId} done={done} />
      <span className="tourney-match-status">{matchStatus(match)}</span>
      {canPlay && (
        <button className="btn-save tourney-play" onClick={() => onPlay(match)} aria-disabled={opening === match.id || undefined}>
          {opening === match.id ? "Abriendo..." : match.live ? "Volver al partido" : "🎵 Jugar"}
        </button>
      )}
    </li>
  );
}

function Bracket({ tournament, onPlay, opening }) {
  const rounds = Array.from({ length: tournament.rounds }, (_, i) => i + 1);
  return (
    <div className="tourney-bracket">
      {rounds.map((r) => (
        <section key={r} className="tourney-round" aria-labelledby={`tourney-round-${r}`}>
          <h3 id={`tourney-round-${r}`} className="tourney-round-title">{roundName(r, tournament.rounds)}</h3>
          <ol className="tourney-matches">
            {tournament.matches.filter((m) => m.round === r).map((m) => (
              <Match key={m.id} match={m} onPlay={onPlay} opening={opening} />
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}

// Creator, before it starts: invite friends to the free seats (also who declined).
// `returnFocusRef`: where the focus goes when the form disappears (no seats or friends left).
function InviteMore({ tournament, onUpdated, returnFocusRef }) {
  const [friends, setFriends] = useState(null);
  const [selected, setSelected] = useState(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [friendsError, setFriendsError] = useState(null); // the friend list couldn't be loaded
  const [retrying, setRetrying] = useState(false);
  const titleRef = useRef(null);
  const buttonRef = useRef(null);
  const focusAfterRef = useRef(null); // "invite" | "retry": move the focus once the new data renders

  // What the alert says: emptied on each retry so a repeated failure is announced again
  // (friendsError, and the Reintentar it shows, stay until a load succeeds).
  const [friendsAlertText, setFriendsAlertText] = useState(null);

  const loadFriends = useCallback(() => {
    return getFriends({ throwOnError: true }).then((data) => {
      setFriends(data);
      setFriendsError(null);
    }).catch((err) => {
      setFriendsError(err.message);
      setFriendsAlertText(err.message);
    });
  }, []);

  useEffect(() => {
    loadFriends();
  }, [loadFriends]);

  // After inviting the Invitar button stays (focus stays on it) unless the form is gone;
  // after a friends retry the form replaces Reintentar: focus its title.
  useEffect(() => {
    const after = focusAfterRef.current;
    if (!after) return;
    if (after === "retry" && !friends) return;
    focusAfterRef.current = null;
    if (after === "retry" && titleRef.current) titleRef.current.focus();
    else if (!buttonRef.current) returnFocusRef?.current?.focus();
  }, [tournament, friends, returnFocusRef]);

  const taken = new Set(tournament.players.filter((p) => p.status !== "declined").map((p) => p.user.id));
  const free = tournament.size - taken.size;
  const options = (friends ?? []).filter((f) => !taken.has(f.id));

  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    setFriendsAlertText(null);
    focusAfterRef.current = "retry";
    await loadFriends();
    setRetrying(false);
  };

  // The alert is always mounted, so a failed friends load is announced
  const friendsAlert = (
    <>
      <p className="sr-only" role="alert">{free > 0 ? friendsAlertText : ""}</p>
      {friendsError && free > 0 && (
        <div className="game-rooms-create">
          <p className="auth-error">{friendsError}</p>
          <button type="button" className="btn-friend-retry" onClick={retry} aria-disabled={retrying || undefined}>
            {retrying ? "Reintentando…" : "Reintentar"}
          </button>
        </div>
      )}
    </>
  );
  if (free <= 0 || friendsError || options.length === 0) return <>{friendsAlert}</>;

  const toggle = (id) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < free) next.add(id);
      return next;
    });
  };

  const handleInvite = async () => {
    if (busy || selected.size === 0) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await inviteToTournament(tournament.id, [...selected]);
      focusAfterRef.current = "invite";
      onUpdated(updated);
      setSelected(new Set());
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {friendsAlert}
      <div className="game-rooms-create">
        <p ref={titleRef} tabIndex={-1} className="game-rooms-create-title">Quedan {free} {free === 1 ? "lugar" : "lugares"}: invitá a más amigos</p>
        <div className="game-rooms-friend-list">
          {options.map((f) => {
            const checked = selected.has(f.id);
            return (
              <label key={f.id} className={`game-rooms-friend-item${checked ? " selected" : ""}`}>
                <input type="checkbox" checked={checked} disabled={!checked && selected.size >= free} onChange={() => toggle(f.id)} />
                <span className="friends-list-avatar">{getAvatarEmoji(f.avatar)}</span>
                <span className="friends-list-name">{f.username}</span>
              </label>
            );
          })}
        </div>
        <div role="alert">
          {error && <p className="auth-error">{error}</p>}
        </div>
        <button
          ref={buttonRef}
          className="btn btn-record"
          onClick={handleInvite}
          aria-disabled={selected.size === 0 || busy || undefined}
        >
          {busy ? "Invitando..." : "Invitar"}
        </button>
      </div>
    </>
  );
}

export default function Tournament() {
  const { tournamentId } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [tournament, setTournament] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(null);
  const [publish, setPublish] = useState("ask"); // "ask" | "published" | "dismissed"
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const statusRef = useRef(null); // the cancel button is gone once it's cancelled: focus the new status
  const [retrying, setRetrying] = useState(false);
  const headingRef = useRef(null);
  // Set by Reintentar (the loading view is replaced: focus the heading) or by
  // answering the invite (its buttons are gone: focus the new status).
  const focusAfterRef = useRef(null);

  // `keepError`: a refresh after a failed action, which mustn't replace that action's error
  const load = useCallback(({ keepError = false } = {}) => {
    return getTournament(tournamentId).then((t) => {
      setTournament(t);
      if (!keepError) setError(null);
    }).catch((err) => {
      if (!keepError) setError(err.message);
    });
  }, [tournamentId]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const target = focusAfterRef.current;
    if (!tournament || !target) return;
    focusAfterRef.current = null;
    target.current?.focus();
  }, [tournament]);

  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    focusAfterRef.current = headingRef;
    await load();
    setRetrying(false);
  };

  const run = async (action, focusRef = null) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await action();
      focusAfterRef.current = focusRef;
      setTournament(updated);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    await run(() => cancelTournament(tournamentId));
    setConfirmingCancel(false);
  };

  const handlePlay = async (match) => {
    if (opening) return;
    setOpening(match.id);
    setError(null);
    try {
      const { roomId } = await playMatch(tournamentId, match.id);
      navigate(`/game/${roomId}`);
    } catch (err) {
      setError(err.message);
      setOpening(null);
      load({ keepError: true });
    }
  };

  if (!tournament) {
    return (
      <div className="daily-page">
        <div className="daily-card">
          <h1 className="sr-only">Torneo</h1>
          <p className={error ? "sr-only" : "status loading"} role="status">
            {error ? "" : "Cargando el torneo..."}
          </p>
          <p className={error ? "status error" : "sr-only"} role="alert">{error}</p>
          {error && (
            <button
              type="button"
              className="btn-friend-retry"
              onClick={retry}
              aria-disabled={retrying || undefined}
            >
              {retrying ? "Reintentando…" : "Reintentar"}
            </button>
          )}
          <Link to="/game" className="game-back-link">Volver a salas</Link>
        </div>
      </div>
    );
  }

  const t = tournament;
  const accepted = t.players.filter((p) => p.status === "accepted").length;
  const isChampion = !!user && t.champion?.id === user.id;

  return (
    <div className="daily-page">
      <div className="daily-card tourney-card">
        <Link to="/game" className="user-detail-back">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
            <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>
          </svg>
          Volver a salas
        </Link>
        <h1 ref={headingRef} tabIndex={-1} className="daily-title"><span aria-hidden="true">🏆</span> Torneo de {t.creator?.username ?? "..."}</h1>
        <p ref={statusRef} tabIndex={-1} className="daily-hint">
          {t.size} jugadores · {STATUS_TEXT[t.status] ?? t.status}
          {t.status === "pending" && ` (${accepted}/${t.size} aceptaron)`}
        </p>
        <div role="alert">
          {error && <p className="status error">{error}</p>}
        </div>

        {t.status === "finished" && (
          <div className="tourney-champion" role="status">
            <span className="tourney-champion-cup" aria-hidden="true">🏆</span>
            {t.champion
              ? <p>{isChampion ? "¡Ganaste el torneo!" : <>¡<strong>{t.champion.username}</strong> es el campeón!</>}</p>
              : <p>El torneo terminó sin campeón.</p>}
            {t.me.canPost && publish === "ask" && (
              <PublishPrompt
                question="¿Querés publicar tu trofeo para que lo vean tus amigos?"
                placeholder="¿Cómo estuvo el torneo?"
                onPublish={(comment) => publishTournament(t.id, comment)}
                onDone={(published) => setPublish(published ? "published" : "dismissed")}
              />
            )}
            {publish === "published" && <p className="publish-done">Publicado para tus amigos</p>}
          </div>
        )}

        {t.status === "pending" && (
          <>
            <ul className="tourney-people">
              {t.players.map((p) => (
                <li key={p.user.id} className={`tourney-person ${p.status}`}>
                  <span aria-hidden="true">{getAvatarEmoji(p.user.avatar)}</span>
                  <span className="tourney-player-name">{p.user.username}</span>
                  <span className="tourney-person-status">
                    {t.creator?.id === p.user.id ? "Armó el torneo" : PLAYER_STATUS[p.status]}
                  </span>
                </li>
              ))}
            </ul>
            <p className="tourney-hint">Empieza cuando acepten los {t.size}. Las llaves se sortean al empezar.</p>
            {t.me.status === "invited" && (
              <div className="game-round-end-buttons">
                <button className="btn btn-record" aria-disabled={busy || undefined} onClick={() => run(() => respondTournament(t.id, true), statusRef)}>
                  Aceptar
                </button>
                <button className="btn game-btn-rindo" aria-disabled={busy || undefined} onClick={() => run(() => respondTournament(t.id, false), statusRef)}>
                  Rechazar
                </button>
              </div>
            )}
            {t.me.status === "accepted" && !t.me.isCreator && (
              <button className="game-leave-btn" aria-disabled={busy || undefined} onClick={() => run(() => respondTournament(t.id, false), statusRef)}>
                Bajarme del torneo
              </button>
            )}
            {t.me.isCreator && (
              <>
                <InviteMore tournament={t} onUpdated={setTournament} returnFocusRef={statusRef} />
                <button className="game-leave-btn" disabled={busy} onClick={() => setConfirmingCancel(true)}>Cancelar el torneo</button>
              </>
            )}
          </>
        )}

        {(t.status === "active" || t.status === "finished") && (
          <Bracket tournament={t} onPlay={handlePlay} opening={opening} />
        )}

        <details className="league-rules">
          <summary>¿Cómo se juega?</summary>
          <ul>
            <li>Cada llave es un partido de {t.rules.matchRounds} canciones entre los dos, en variante normal; cualquiera de los dos puede empezarlo y pasar de canción. Quien sume más puntos pasa de ronda.</li>
            <li>Si empatan, siguen con canciones extra hasta que uno saque ventaja (hasta {t.rules.maxRounds} en total); si siguen empatados, se sortea.</li>
            <li>Si abandonás un partido empezado (o no volvés a tiempo), lo perdés.</li>
            <li>Cada partido tiene {t.rules.deadlineHours} h para jugarse. Si vence, gana quien haya entrado a la sala; si entraron los dos o ninguno, se sortea.</li>
            <li>El campeón se lleva el trofeo 🏆 en su perfil y el logro Campeón, si ganó al menos un partido jugándolo (no solo por abandonos, plazos o sorteos).</li>
          </ul>
        </details>

        <button className="game-rooms-refresh" onClick={() => load()} title="Actualizar torneo">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
            <path d="M17.65 6.35A7.958 7.958 0 0012 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/>
          </svg>
          Actualizar
        </button>
      </div>
      <ConfirmDialog
        open={confirmingCancel}
        title="¿Cancelar el torneo?"
        message="Se les avisa a los invitados y no se puede deshacer."
        confirmLabel="Cancelar torneo"
        cancelLabel="Volver"
        destructive
        busy={busy}
        onConfirm={handleCancel}
        onCancel={() => setConfirmingCancel(false)}
        returnFocusRef={statusRef}
      />
    </div>
  );
}
