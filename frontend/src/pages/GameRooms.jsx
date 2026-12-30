import { useState, useEffect, useCallback, useRef } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../context/useAuth";
import { getAvatarEmoji } from "../utils/avatars";
import { getFriends } from "../utils/social";
import { createRoom, getMyRooms, closeRoom } from "../utils/gameRooms";
import TournamentsSection from "../components/TournamentsSection";
import ConfirmDialog from "../components/ConfirmDialog";

export default function GameRooms() {
  const { user } = useAuth();
  const navigate = useNavigate();

  const [rooms, setRooms] = useState([]);
  const [friends, setFriends] = useState([]);
  const [showCreate, setShowCreate] = useState(false);
  const [selectedFriends, setSelectedFriends] = useState(new Set());
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState(null);
  const [roomsError, setRoomsError] = useState(null); // the room list couldn't be loaded
  const [refreshing, setRefreshing] = useState(false);
  const [roomToClose, setRoomToClose] = useState(null);
  const [closing, setClosing] = useState(false);
  const listTitleRef = useRef(null); // the closed room's row is gone: focus lands here
  const [friendsError, setFriendsError] = useState(null); // the friend list couldn't be loaded
  const [retryingFriends, setRetryingFriends] = useState(false);
  const createBtnRef = useRef(null);   // "Crear Sala": focus returns here when the form closes
  const createPanelRef = useRef(null); // the form's title: focus lands here when it opens
  const createToggledRef = useRef(false); // set by opening/closing the form: move the focus after render
  const friendsFocusRef = useRef(null);   // set by a friends retry: where the focus goes once they load
  // Live-region copies of the load errors: emptied on each attempt so a repeated failure is announced again
  // (the visible errors stay until a load succeeds).
  const [roomsAlert, setRoomsAlert] = useState(null);
  const [friendsAlert, setFriendsAlert] = useState(null);
  const [retryingRooms, setRetryingRooms] = useState(false);
  const focusListTitleRef = useRef(false); // set by the rooms retry: focus the title once they load

  const loadRooms = useCallback(async () => {
    setRefreshing(true);
    setRoomsAlert(null);
    try {
      const data = await getMyRooms({ throwOnError: true });
      setRooms(data);
      setRoomsError(null);
      return true;
    } catch (err) {
      setRoomsError(err.message);
      setRoomsAlert(err.message);
      return false;
    } finally {
      setRefreshing(false);
    }
  }, []);

  // "Reintentar" is replaced by the room list: focus its title
  const retryRooms = async () => {
    if (retryingRooms) return;
    setRetryingRooms(true);
    focusListTitleRef.current = true;
    if (!(await loadRooms())) focusListTitleRef.current = false;
    setRetryingRooms(false);
  };

  useEffect(() => {
    if (!focusListTitleRef.current) return;
    focusListTitleRef.current = false;
    listTitleRef.current?.focus();
  }, [rooms]);

  const loadFriends = useCallback(async () => {
    setFriendsAlert(null);
    try {
      const data = await getFriends({ throwOnError: true });
      setFriends(data);
      setFriendsError(null);
      return true;
    } catch (err) {
      setFriendsError(err.message);
      setFriendsAlert(err.message);
      return false;
    }
  }, []);

  // "Reintentar" is replaced by the friend list: `focusRef` (the form's title) gets the focus
  const retryFriends = async (focusRef) => {
    if (retryingFriends) return;
    setRetryingFriends(true);
    friendsFocusRef.current = focusRef;
    if (!(await loadFriends())) friendsFocusRef.current = null;
    setRetryingFriends(false);
  };

  useEffect(() => {
    const target = friendsFocusRef.current;
    if (!target) return;
    friendsFocusRef.current = null;
    target.current?.focus();
  }, [friends]);

  // The button that opened/closed the form is gone: focus its replacement
  useEffect(() => {
    if (!createToggledRef.current) return;
    createToggledRef.current = false;
    (showCreate ? createPanelRef : createBtnRef).current?.focus();
  }, [showCreate]);

  const toggleCreate = (open) => {
    createToggledRef.current = true;
    setShowCreate(open);
    if (!open) setSelectedFriends(new Set());
  };

  useEffect(() => {
    Promise.all([loadRooms(), loadFriends()]).finally(() => setLoading(false));
  }, [loadRooms, loadFriends]);

  const toggleFriend = (id) => {
    setSelectedFriends((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCreate = async () => {
    if (selectedFriends.size === 0 || creating) return;
    setCreating(true);
    setError(null);
    try {
      const result = await createRoom([...selectedFriends]);
      navigate(`/game/${result.roomId}`);
    } catch (err) {
      setError(err.message);
      setCreating(false);
    }
  };

  const handleClose = async () => {
    const roomId = roomToClose.roomId;
    setClosing(true);
    setError(null);
    try {
      await closeRoom(roomId);
      await loadRooms();
    } catch (err) {
      setError(err.message);
    } finally {
      setClosing(false);
      setRoomToClose(null);
    }
  };

  const stateLabel = (state) => {
    switch (state) {
      case "LOBBY": return "En lobby";
      case "PLAYING": return "Jugando";
      case "THINKING": return "Pensando";
      case "HUMMING": return "Tarareando";
      case "GUESSING": return "Adivinando";
      case "ROUND_END": return "Fin de ronda";
      case "GAME_OVER": return "Terminada";
      default: return state;
    }
  };

  if (!user) return null;

  return (
    <div className="game-rooms-page">
      <div className="game-rooms-card">
        <Link to="/" className="user-detail-back">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
            <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>
          </svg>
          Volver
        </Link>

        <h1 className="auth-title">Salas de Juego</h1>

        <div className="game-rooms-alert" role="alert">
          {error && <p className="auth-error">{error}</p>}
        </div>
        <p className="sr-only" role="alert">{roomsAlert}</p>
        <p className="sr-only" role="alert">{friendsAlert}</p>
        <p className="sr-only" role="status">{loading ? "Cargando salas..." : ""}</p>

        {/* Solo Mode */}
        <Link to="/game/solo" className="btn btn-record game-rooms-solo-btn">
          Jugar Solo
        </Link>

        {/* Create Room Section */}
        {!showCreate ? (
          <button
            ref={createBtnRef}
            className="btn btn-record game-rooms-create-btn"
            onClick={() => toggleCreate(true)}
          >
            Crear Sala
          </button>
        ) : (
          <div className="game-rooms-create">
            <p ref={createPanelRef} tabIndex={-1} className="game-rooms-create-title">Invitar amigos a la sala:</p>
            {friendsError ? (
              <div className="game-rooms-load-error">
                <p className="admin-history-empty">{friendsError}.</p>
                <button type="button" className="game-rooms-refresh" onClick={() => retryFriends(createPanelRef)} aria-disabled={retryingFriends || undefined}>
                  {retryingFriends ? "Reintentando…" : "Reintentar"}
                </button>
              </div>
            ) : friends.length === 0 ? (
              <p className="admin-history-empty">
                No tenés amigos aún.{" "}
                <Link to="/friends" className="auth-link">Agregá amigos</Link> para jugar.
              </p>
            ) : (
              <>
                <div className="game-rooms-friend-list">
                  {friends.map((f) => (
                    <label key={f.id} className={`game-rooms-friend-item${selectedFriends.has(f.id) ? " selected" : ""}`}>
                      <input
                        type="checkbox"
                        checked={selectedFriends.has(f.id)}
                        onChange={() => toggleFriend(f.id)}
                      />
                      <span className="friends-list-avatar">{getAvatarEmoji(f.avatar)}</span>
                      <span className="friends-list-name">{f.username}</span>
                    </label>
                  ))}
                </div>
                <div className="game-rooms-create-actions">
                  <button
                    className="btn btn-record"
                    onClick={handleCreate}
                    disabled={selectedFriends.size === 0}
                    aria-disabled={creating || undefined}
                  >
                    {creating ? "Creando..." : "Crear"}
                  </button>
                  <button
                    className="btn game-btn-rindo"
                    onClick={() => toggleCreate(false)}
                  >
                    Cancelar
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* Room List */}
        <div className="game-rooms-list-section">
          <h2 ref={listTitleRef} tabIndex={-1} className="game-rooms-list-title">Mis Salas</h2>
          {loading ? (
            <p className="admin-history-empty" aria-hidden="true">Cargando...</p>
          ) : roomsError ? (
            <div className="game-rooms-load-error">
              <p className="admin-history-empty">{roomsError}.</p>
              <button type="button" className="game-rooms-refresh" onClick={retryRooms} aria-disabled={retryingRooms || undefined}>
                {retryingRooms ? "Reintentando…" : "Reintentar"}
              </button>
            </div>
          ) : rooms.length === 0 ? (
            <p className="admin-history-empty">No hay salas disponibles. Creá una para jugar con amigos.</p>
          ) : (
            <div className="game-rooms-list">
              {rooms.map((r) => (
                <div key={r.roomId} className="game-rooms-item">
                  <div className="game-rooms-item-info">
                    <span className="game-rooms-item-name">
                      Sala de {r.creatorUsername}
                    </span>
                    <span className="game-rooms-item-meta">
                      <span className={`game-room-status ${r.state.toLowerCase()}`}>{stateLabel(r.state)}</span>
                      <span className="game-rooms-item-players">{r.playerCount} jugador{r.playerCount !== 1 ? "es" : ""}</span>
                    </span>
                  </div>
                  <div className="game-rooms-item-actions">
                    <Link to={`/game/${r.roomId}`} className="btn-friend-accept">
                      Unirse
                    </Link>
                    {r.creatorId === user.id && (
                      <button
                        type="button"
                        className="btn-friend-remove"
                        onClick={() => setRoomToClose(r)}
                        title="Cerrar sala"
                        aria-label={`Cerrar sala de ${r.creatorUsername}`}
                      >
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                          <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
                        </svg>
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {!loading && (
          <TournamentsSection
            friends={friends}
            friendsError={friendsError}
            retryingFriends={retryingFriends}
            onRetryFriends={retryFriends}
          />
        )}

        {/* Refresh button */}
        <button type="button" className="game-rooms-refresh" onClick={loadRooms} title="Actualizar salas" aria-busy={refreshing}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
            <path d="M17.65 6.35A7.958 7.958 0 0012 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/>
          </svg>
          Actualizar
        </button>
      </div>
      <ConfirmDialog
        open={!!roomToClose}
        title="¿Cerrar la sala?"
        message="La partida se termina para todos los que estén adentro."
        confirmLabel="Cerrar sala"
        destructive
        busy={closing}
        onConfirm={handleClose}
        onCancel={() => setRoomToClose(null)}
        returnFocusRef={listTitleRef}
      />
    </div>
  );
}
