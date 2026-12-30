import { useState, useEffect, useCallback, useRef } from "react";
import { getStats } from "../utils/profile";

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// Game stats of a profile (#49), shared by "Mi perfil" (`own`) and the public profile.
// A failure to load them shows a retry button and leaves the rest of the profile alone.
export default function GameStats({ userId, own = false, username = "" }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const activeRef = useRef(true);
  const headingRef = useRef(null);
  // Set by "Reintentar": the button goes away, so focus moves to the heading (and stays
  // there when the stats or a new error replace the loading text).
  const retriedRef = useRef(false);

  const load = useCallback(() => {
    getStats(userId)
      .then((d) => {
        if (!activeRef.current) return;
        // An unexpected answer (not the stats shape) is shown as a load error instead of
        // breaking the whole profile.
        if (d?.solo && d?.room && d?.daily && Array.isArray(d.topGenres)) setData(d);
        else setError("No se pudieron cargar las estadísticas");
      })
      .catch((err) => {
        if (activeRef.current) setError(err.message);
      });
  }, [userId]);

  const handleRetry = () => {
    retriedRef.current = true;
    setError(null);
    load();
  };

  useEffect(() => {
    if (!retriedRef.current) return;
    headingRef.current?.focus();
    if (data || error) retriedRef.current = false;
  }, [data, error]);

  useEffect(() => {
    activeRef.current = true;
    load();
    return () => {
      activeRef.current = false;
    };
  }, [load]);

  const title = <h3 className="profile-extras-title" ref={headingRef} tabIndex={-1}>Estadísticas</h3>;

  if (!data) {
    return (
      <section className="profile-stats" aria-busy={!error}>
        {title}
        {error ? (
          <>
            <p className="auth-error" role="alert">{error}</p>
            <button type="button" className="btn-save" onClick={handleRetry}>Reintentar</button>
          </>
        ) : (
          <p className="profile-extras-empty" role="status">Cargando estadísticas...</p>
        )}
      </section>
    );
  }

  const { solo, room, daily, hums, topGenres } = data;
  if (solo.games === 0 && room.games === 0 && daily.played === 0) {
    return (
      <section className="profile-stats">
        {title}
        <p className="profile-extras-empty">
          {own
            ? "Todavía no jugaste ninguna partida. Cuando juegues, acá vas a ver tus aciertos y tus rachas."
            : `${username || "Este usuario"} todavía no jugó ninguna partida.`}
        </p>
      </section>
    );
  }

  const tiles = [
    { key: "solo", icon: "🎧", label: "Partidas en solitario", value: solo.games },
    {
      key: "hits",
      icon: "🎵",
      label: "Canciones adivinadas",
      value: solo.hits,
      detail: solo.accuracy === null ? null : `${solo.accuracy}% de aciertos`,
    },
    { key: "streak", icon: "🎼", label: "Mejor racha", value: solo.bestStreak, detail: solo.bestStreak === 1 ? "acierto seguido" : "aciertos seguidos" },
    { key: "room", icon: "🎹", label: "Partidas multijugador", value: room.games },
    { key: "wins", icon: "🎺", label: "Partidas ganadas", value: room.wins },
    { key: "hums", icon: "🎤", label: "Aciertos tarareando", value: hums },
    {
      key: "daily",
      icon: "📻",
      label: "Desafíos del día",
      value: daily.played,
      detail: daily.played ? plural(daily.solved, "resuelto", "resueltos") : null,
    },
  ];

  return (
    <section className="profile-stats">
      {title}
      <dl className="profile-stats-grid">
        {tiles.map((t) => (
          <div key={t.key} className="profile-stat">
            <dt className="profile-stat-label">
              <span className="profile-stat-icon" aria-hidden="true">{t.icon}</span> <span>{t.label}</span>
            </dt>
            <dd className="profile-stat-value">
              {t.value}
              {t.detail && <span className="profile-stat-detail">{t.detail}</span>}
            </dd>
          </div>
        ))}
      </dl>
      {topGenres.length > 0 && (
        <div className="profile-stats-genres">
          <h4 className="profile-stats-subtitle">{own ? "Géneros que más adivinás" : "Géneros que más adivina"}</h4>
          <ol className="profile-extras-chips profile-stats-genre-list">
            {topGenres.map((g) => (
              <li key={g.id} className="profile-extras-chip">
                {g.name || "Otro género"} <span className="profile-stats-genre-hits">· {plural(g.hits, "acierto", "aciertos")}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
