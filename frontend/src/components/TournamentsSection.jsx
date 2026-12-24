import { useState, useEffect } from "react";
import { Link, useNavigate } from "react-router-dom";
import { getAvatarEmoji } from "../pages/Profile";
import { getTournaments, createTournament, TOURNAMENT_SIZES, STATUS_TEXT } from "../utils/tournaments";

function statusText(t) {
  if (t.status === "pending" && t.myStatus === "invited") return "Te invitaron";
  if (t.status === "active" && t.myTurn) return "Te toca jugar";
  if (t.status === "finished" && t.champion) return `Campeón: ${t.champion.username}`;
  return STATUS_TEXT[t.status] ?? t.status;
}

// Tournaments (#81) on the rooms page: the user's list and the form to set one up.
export default function TournamentsSection({ friends }) {
  const navigate = useNavigate();
  const [list, setList] = useState(null);
  const [showCreate, setShowCreate] = useState(false);
  const [size, setSize] = useState(4);
  const [selected, setSelected] = useState(new Set());
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    getTournaments().then(setList).catch((err) => setError(err.message));
  }, []);

  const seats = size - 1;

  const toggle = (id) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < seats) next.add(id);
      return next;
    });
  };

  const pickSize = (s) => {
    setSize(s);
    setSelected((prev) => new Set([...prev].slice(0, s - 1)));
  };

  const handleCreate = async () => {
    setCreating(true);
    setError(null);
    try {
      const t = await createTournament(size, [...selected]);
      navigate(`/tournaments/${t.id}`);
    } catch (err) {
      setError(err.message);
      setCreating(false);
    }
  };

  return (
    <section className="game-rooms-list-section tourney-section" aria-labelledby="tourney-section-title">
      <p className="game-rooms-list-title" id="tourney-section-title">🏆 Torneos</p>
      {error && <p className="auth-error">{error}</p>}

      {!showCreate ? (
        <button className="btn btn-record tourney-create-btn" onClick={() => setShowCreate(true)}>
          Armar torneo
        </button>
      ) : (
        <div className="game-rooms-create">
          <fieldset className="tourney-sizes">
            <legend className="game-rooms-create-title">¿De cuántos jugadores?</legend>
            {TOURNAMENT_SIZES.map((s) => (
              <label key={s} className={`tourney-size${size === s ? " selected" : ""}`}>
                <input type="radio" name="tourney-size" value={s} checked={size === s} onChange={() => pickSize(s)} />
                {s}
              </label>
            ))}
          </fieldset>
          <p className="tourney-hint">
            Invitá a {seats} amigos ({selected.size}/{seats}). Si alguno no acepta, podés invitar a otro después.
          </p>
          {friends.length === 0 ? (
            <p className="admin-history-empty">
              No tenés amigos todavía. <Link to="/friends" className="auth-link">Agregá amigos</Link> para jugar.
            </p>
          ) : (
            <div className="game-rooms-friend-list">
              {friends.map((f) => {
                const checked = selected.has(f.id);
                return (
                  <label key={f.id} className={`game-rooms-friend-item${checked ? " selected" : ""}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!checked && selected.size >= seats}
                      onChange={() => toggle(f.id)}
                    />
                    <span className="friends-list-avatar">{getAvatarEmoji(f.avatar)}</span>
                    <span className="friends-list-name">{f.username}</span>
                  </label>
                );
              })}
            </div>
          )}
          <div className="game-rooms-create-actions">
            <button className="btn btn-record" onClick={handleCreate} disabled={selected.size === 0 || creating}>
              {creating ? "Armando..." : "Armar"}
            </button>
            <button className="btn game-btn-rindo" onClick={() => { setShowCreate(false); setSelected(new Set()); }}>
              Cancelar
            </button>
          </div>
        </div>
      )}

      {list === null ? (
        !error && <p className="admin-history-empty">Cargando...</p>
      ) : list.length === 0 ? (
        <p className="admin-history-empty">No tenés torneos. Armá uno con tus amigos.</p>
      ) : (
        <ul className="game-rooms-list tourney-list">
          {list.map((t) => (
            <li key={t.id} className="game-rooms-item">
              <div className="game-rooms-item-info">
                <span className="game-rooms-item-name">Torneo de {t.creator?.username ?? "..."}</span>
                <span className="game-rooms-item-meta">
                  <span className={`tourney-status ${t.myTurn || t.myStatus === "invited" ? "alert" : t.status}`}>
                    {statusText(t)}
                  </span>
                  <span className="game-rooms-item-players">
                    {t.status === "pending" ? `${t.accepted}/${t.size} jugadores` : `${t.size} jugadores`}
                  </span>
                </span>
              </div>
              <div className="game-rooms-item-actions">
                <Link to={`/tournaments/${t.id}`} className="btn-friend-accept">Ver</Link>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
