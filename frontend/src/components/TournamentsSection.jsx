import { useState, useEffect, useCallback, useRef } from "react";
import { Link, useNavigate } from "react-router-dom";
import { getAvatarEmoji } from "../utils/avatars";
import { getTournaments, createTournament, TOURNAMENT_SIZES, STATUS_TEXT } from "../utils/tournaments";

function statusText(t) {
  if (t.status === "pending" && t.myStatus === "invited") return "Te invitaron";
  if (t.status === "active" && t.myTurn) return "Te toca jugar";
  if (t.status === "finished" && t.champion) return `Campeón: ${t.champion.username}`;
  return STATUS_TEXT[t.status] ?? t.status;
}

// Tournaments (#81) on the rooms page: the user's list and the form to set one up.
// `friendsError`/`onRetryFriends`: the friend list (loaded by the page) failed, offer to retry it.
export default function TournamentsSection({ friends, friendsError, retryingFriends, onRetryFriends }) {
  const navigate = useNavigate();
  const [list, setList] = useState(null);
  const [showCreate, setShowCreate] = useState(false);
  const [size, setSize] = useState(4);
  const [selected, setSelected] = useState(new Set());
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState(null);         // creating failed
  const [listError, setListError] = useState(null); // the list couldn't be loaded
  const [retrying, setRetrying] = useState(false);
  const titleRef = useRef(null);       // the section title: focus lands here after a list retry
  const createBtnRef = useRef(null);   // "Armar torneo": focus returns here when the form closes
  const sizeRef = useRef(null);        // the form's checked size: focus lands here when it opens
  const createPanelRef = useRef(null); // the form's hint: focus lands here after a friends retry
  const toggledRef = useRef(false);    // set by opening/closing the form: move the focus after render
  const focusTitleRef = useRef(false); // set by Reintentar: focus the title once the list loads

  // Live-region copy of listError: emptied on each retry so a repeated failure is announced again
  const [listAlert, setListAlert] = useState(null);

  const loadList = useCallback(() => {
    return getTournaments().then((data) => {
      setList(data);
      setListError(null);
    }).catch((err) => {
      setListError(err.message);
      setListAlert(err.message);
    });
  }, []);

  useEffect(() => {
    loadList();
  }, [loadList]);

  useEffect(() => {
    if (!list || !focusTitleRef.current) return;
    focusTitleRef.current = false;
    titleRef.current?.focus();
  }, [list]);

  // The button that opened/closed the form is gone: focus its replacement
  useEffect(() => {
    if (!toggledRef.current) return;
    toggledRef.current = false;
    (showCreate ? sizeRef : createBtnRef).current?.focus();
  }, [showCreate]);

  const toggleCreate = (open) => {
    toggledRef.current = true;
    setShowCreate(open);
    if (!open) setSelected(new Set());
  };

  const retryList = async () => {
    if (retrying) return;
    setRetrying(true);
    setListAlert(null);
    focusTitleRef.current = true;
    await loadList();
    setRetrying(false);
  };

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
    if (creating || selected.size === 0) return;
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
      <h2 ref={titleRef} tabIndex={-1} className="game-rooms-list-title" id="tourney-section-title">
        <span aria-hidden="true">🏆 </span>Torneos
      </h2>
      <div role="alert">
        {error && <p className="auth-error">{error}</p>}
      </div>

      {!showCreate ? (
        <button ref={createBtnRef} className="btn btn-record tourney-create-btn" onClick={() => toggleCreate(true)}>
          Armar torneo
        </button>
      ) : (
        <div className="game-rooms-create">
          <fieldset className="tourney-sizes">
            <legend className="game-rooms-create-title">¿De cuántos jugadores?</legend>
            {TOURNAMENT_SIZES.map((s) => (
              <label key={s} className={`tourney-size${size === s ? " selected" : ""}`}>
                <input
                  ref={size === s ? sizeRef : undefined}
                  type="radio"
                  name="tourney-size"
                  value={s}
                  checked={size === s}
                  onChange={() => pickSize(s)}
                />
                {s}
              </label>
            ))}
          </fieldset>
          <p ref={createPanelRef} tabIndex={-1} className="tourney-hint">
            Invitá a {seats} amigos ({selected.size}/{seats}). Si alguno no acepta, podés invitar a otro después.
          </p>
          {friendsError ? (
            <div className="game-rooms-load-error">
              <p className="admin-history-empty">{friendsError}.</p>
              <button
                type="button"
                className="game-rooms-refresh"
                onClick={() => onRetryFriends(createPanelRef)}
                aria-disabled={retryingFriends || undefined}
              >
                {retryingFriends ? "Reintentando…" : "Reintentar"}
              </button>
            </div>
          ) : friends.length === 0 ? (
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
            <button
              className="btn btn-record"
              onClick={handleCreate}
              disabled={selected.size === 0}
              aria-disabled={creating || undefined}
            >
              {creating ? "Armando..." : "Armar"}
            </button>
            <button className="btn game-btn-rindo" onClick={() => toggleCreate(false)}>
              Cancelar
            </button>
          </div>
        </div>
      )}

      <p role="status" className="sr-only">{list === null && !listError ? "Cargando torneos..." : ""}</p>
      <p className="sr-only" role="alert">{listAlert}</p>
      {listError && (
        <div className="game-rooms-load-error">
          <p className="admin-history-empty">{listError}.</p>
          <button type="button" className="game-rooms-refresh" onClick={retryList} aria-disabled={retrying || undefined}>
            {retrying ? "Reintentando…" : "Reintentar"}
          </button>
        </div>
      )}
      {list === null ? (
        !listError && <p className="admin-history-empty" aria-hidden="true">Cargando...</p>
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
