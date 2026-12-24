import { useState, useEffect, useCallback } from "react";
import { Link } from "react-router-dom";
import { getAvatarEmoji } from "./Profile";
import { getLeague, countdownText, formatWeekDay, pointsText } from "../utils/league";

const TICK_MS = 30000;

function Countdown({ closesAt, onClosed }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const closed = now >= Date.parse(closesAt);
  useEffect(() => {
    if (closed) onClosed();
  }, [closed, onClosed]);

  return (
    <p className="league-countdown">
      {closed ? "La semana terminó: cerrando la tabla..." : <>Cierra en <strong>{countdownText(closesAt, now)}</strong></>}
    </p>
  );
}

function LastWeek({ lastWeek }) {
  const winners = lastWeek.winners;
  return (
    <section className="league-last">
      <h3>Semana del {formatWeekDay(lastWeek.weekStart)}</h3>
      {winners.length === 0 ? (
        <p className="daily-hint">Nadie de tu liga ganó la semana pasada.</p>
      ) : (
        <ul className="league-last-list">
          {winners.map((w) => (
            <li key={w.user.id}>
              <span aria-hidden="true">🎶</span>{" "}
              <Link to={`/user/${w.user.id}`}>{w.user.username}</Link> ganó con {pointsText(w.points)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function League() {
  const [league, setLeague] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(() => {
    getLeague().then((data) => {
      setLeague(data);
      setError(null);
    }).catch((err) => setError(err.message));
  }, []);

  useEffect(load, [load]);

  if (!league) {
    return (
      <div className="daily-page">
        <div className="daily-card">
          {error ? <p className="status error">{error}</p> : <p className="status loading">Cargando la liga...</p>}
        </div>
      </div>
    );
  }

  return (
    <div className="daily-page">
      <div className="daily-card">
        <Link to="/" className="user-detail-back">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
            <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>
          </svg>
          Volver
        </Link>
        <h2 className="daily-title">🎶 Liga semanal</h2>
        <p className="daily-hint">
          Del {formatWeekDay(league.weekStart)} al {formatWeekDay(league.weekEnd)}, entre vos y tus amigos.
        </p>
        <Countdown key={league.closesAt} closesAt={league.closesAt} onClosed={load} />
        {error && <p className="status error">{error}</p>}

        <section className="daily-ranking">
          <h3>Tabla de la semana</h3>
          {league.table.length < 2 && (
            <p className="daily-hint">
              Todavía no tenés amigos en tu liga. <Link to="/friends">Buscá amigos</Link> para competir.
            </p>
          )}
          <p className="league-legend">Puntos: solitario · salas · desafío del día</p>
          <ol className="daily-ranking-list">
            {league.table.map((r) => (
              <li key={r.user.id} className={`daily-ranking-row league-row ${r.isMe ? "daily-ranking-me" : ""}`}>
                <span className="daily-ranking-place">{r.place}.º</span>
                <Link to={r.isMe ? "/profile" : `/user/${r.user.id}`} className="daily-ranking-user">
                  <span aria-hidden="true">{getAvatarEmoji(r.user.avatar)}</span> {r.user.username}
                </Link>
                <span className="league-breakdown">
                  {r.solo} · {r.rooms} · {r.daily}
                </span>
                <span className="daily-ranking-score">{r.points}</span>
                {r.wins > 0 && (
                  <span className="league-wins">
                    {r.wins === 1 ? "Ganó 1 liga" : `Ganó ${r.wins} ligas`}
                  </span>
                )}
              </li>
            ))}
          </ol>
        </section>

        <LastWeek lastWeek={league.lastWeek} />

        <details className="league-rules">
          <summary>¿Cómo se suman puntos?</summary>
          <ul>
            <li>Solitario: 1 punto por cada canción que adivinás, hasta 30 puntos por día. Las canciones de publicaciones y las rondas de ¿De qué década? no suman.</li>
            <li>Salas (de 2 jugadores o más, jugando al menos 3 rondas): 5 puntos si salís 1.º, 3 si salís 2.º, 2 si salís 3.º y 1 si jugaste o te fuiste antes de que termine.</li>
            <li>Desafío del día: 10 puntos si la sacás en 1s, 8 en 2s, 6 en 4s, 4 en 8s y 2 en 16s.</li>
            <li>La semana va de lunes a domingo (hora argentina). El lunes gana quien sale 1.º en su propia liga (vos y tus amigos), siempre que algún amigo haya sumado puntos; si hay empate, ganan todos los empatados.</li>
          </ul>
        </details>
      </div>
    </div>
  );
}
