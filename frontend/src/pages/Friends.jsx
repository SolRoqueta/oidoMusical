import { useState, useEffect, useCallback, useId, useRef } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../context/useAuth";
import { getAvatarEmoji } from "../utils/avatars";
import ConfirmDialog from "../components/ConfirmDialog";
import {
  searchUsers,
  sendFriendRequest,
  getPendingRequests,
  acceptRequest,
  rejectRequest,
  getFriends,
  removeFriend,
} from "../utils/social";

const TABS = ["users", "friends", "requests"];
const LOAD_ERROR = "No pudimos cargar tus amigos.";
const REFRESH_ERROR = "No pudimos actualizar la lista. Probá recargar la página.";
const SEARCH_ERROR = "No pudimos buscar usuarios.";
const THROW = { throwOnError: true };
const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_LIMIT = 50; // backend/social.py caps the search at 50 users

export default function Friends() {
  const { user } = useAuth();
  const [tab, setTab] = useState("users");
  const [friends, setFriends] = useState([]);
  const [requests, setRequests] = useState([]);
  const [allUsers, setAllUsers] = useState([]);
  const [userFilter, setUserFilter] = useState("");
  // The query the user list was last fetched for (the server filters; it caps at 50).
  const [searchedQuery, setSearchedQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [error, setError] = useState(null);
  const [friendToRemove, setFriendToRemove] = useState(null);
  const [actionStatus, setActionStatus] = useState("");
  const friendsListRef = useRef(null);
  const requestsListRef = useRef(null);
  const rowLinkRefs = useRef({});
  // Where focus goes once an action re-renders the list (its button may be gone).
  const pendingFocus = useRef(null);
  // Rows with an action in flight (keyed by friendship id, or `send-<userId>`).
  const [pendingIds, setPendingIds] = useState(() => new Set());
  const baseId = useId();
  const searchId = useId();
  const tabRefs = useRef({});
  const queryRef = useRef("");
  // Bumped on every users fetch so a slower, older response can't overwrite a newer one.
  const usersReqId = useRef(0);
  const usersListRef = useRef(null);
  const focusUsersOnLoad = useRef(false);

  // Fetches the users matching the current query. Returns false if a newer fetch superseded it.
  const fetchUsers = useCallback(async () => {
    const id = ++usersReqId.current;
    try {
      const data = await searchUsers(queryRef.current, THROW);
      if (id !== usersReqId.current) return false;
      setAllUsers(data);
      setSearchError(null);
      return true;
    } catch (err) {
      if (id !== usersReqId.current) return false;
      throw err;
    } finally {
      if (id === usersReqId.current) setSearching(false);
    }
  }, []);

  const tabId = (t) => `${baseId}-tab-${t}`;
  const panelId = (t) => `${baseId}-panel-${t}`;

  // Each loader throws on network/server errors so a failure isn't shown as "empty".
  const loaders = {
    // A failed refresh leaves the previous query's list: flag it so it isn't read as the results.
    users: async () => {
      try {
        await fetchUsers();
      } catch (err) {
        setSearchError(SEARCH_ERROR);
        throw err;
      }
    },
    friends: async () => setFriends(await getFriends(THROW)),
    requests: async () => setRequests(await getPendingRequests(THROW)),
  };

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [, friendsData, requestsData] = await Promise.all([
        fetchUsers(),
        getFriends(THROW),
        getPendingRequests(THROW),
      ]);
      setFriends(friendsData);
      setRequests(requestsData);
    } catch {
      setLoadError(LOAD_ERROR);
    } finally {
      setLoading(false);
    }
  }, [fetchUsers]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // The error (with its Reintentar, in place of the list) stays visible until a search succeeds.
  const runSearch = useCallback(async () => {
    setSearching(true);
    try {
      await fetchUsers();
    } catch {
      setSearchError(SEARCH_ERROR);
      focusUsersOnLoad.current = false;
    }
  }, [fetchUsers]);

  // Debounced server-side search.
  useEffect(() => {
    const q = userFilter.trim();
    if (q === queryRef.current) return;
    const timer = setTimeout(() => {
      queryRef.current = q;
      setSearchedQuery(q);
      runSearch();
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [userFilter, runSearch]);

  const retrySearch = () => {
    if (searching) return;
    focusUsersOnLoad.current = true;
    runSearch();
  };

  // After a successful retry the Reintentar button is gone: move focus to the results.
  useEffect(() => {
    if (focusUsersOnLoad.current && !searching && !searchError) {
      focusUsersOnLoad.current = false;
      usersListRef.current?.focus();
    }
  }, [searching, searchError]);

  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    if (target.userId != null) {
      // If the refresh failed the list is hidden behind its Reintentar: fall back to the search box.
      (rowLinkRefs.current[`user-${target.userId}`] || usersListRef.current || document.getElementById(searchId))?.focus();
    } else if (target.requestIndex != null) {
      const next = requests[Math.min(target.requestIndex, requests.length - 1)];
      const el = next && rowLinkRefs.current[`req-${next.id}`];
      (el || requestsListRef.current)?.focus();
    }
  });

  // Refetch after an action, in parallel. A failure keeps the current lists.
  const refresh = async (...which) => {
    try {
      await Promise.all(which.map((w) => loaders[w]()));
    } catch {
      setError(REFRESH_ERROR);
    }
  };

  const runAction = async (key, action) => {
    setError(null);
    setActionStatus("");
    setPendingIds((prev) => new Set(prev).add(key));
    try {
      await action();
    } catch (err) {
      setError(err.message);
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const handleSendRequest = (receiver) =>
    runAction(`send-${receiver.id}`, async () => {
      const result = await sendFriendRequest(receiver.id);
      await refresh(...(result.autoAccepted ? ["friends", "requests", "users"] : ["users"]));
      pendingFocus.current = { userId: receiver.id };
      setActionStatus(
        result.autoAccepted
          ? `Ahora sos amigo de ${receiver.username}.`
          : `Solicitud enviada a ${receiver.username}.`
      );
    });

  // focus: { userId } in the users tab, { requestIndex } in the requests tab.
  const handleAccept = (requestId, username, focus) =>
    runAction(requestId, async () => {
      await acceptRequest(requestId);
      await refresh("requests", "friends", "users");
      pendingFocus.current = focus;
      setActionStatus(`Ahora sos amigo de ${username}.`);
    });

  const handleReject = (requestId, username, focus) =>
    runAction(requestId, async () => {
      await rejectRequest(requestId);
      await refresh("requests", "users");
      pendingFocus.current = focus;
      setActionStatus(`Rechazaste la solicitud de ${username}.`);
    });

  // Confirmed through the ConfirmDialog (friendToRemove is the friend it asks about).
  const handleRemove = async () => {
    const friend = friendToRemove;
    if (!friend) return;
    await runAction(friend.friendshipId, async () => {
      await removeFriend(friend.friendshipId);
      await refresh("friends", "users");
      setActionStatus(`Eliminaste a ${friend.username} de tus amigos.`);
    });
    setFriendToRemove(null);
  };

  const handleTabKeyDown = (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length];
    setTab(next);
    tabRefs.current[next]?.focus();
  };

  const tabProps = (t) => ({
    id: tabId(t),
    ref: (el) => (tabRefs.current[t] = el),
    type: "button",
    role: "tab",
    "aria-selected": tab === t,
    // The panel only exists once the lists loaded; don't point at a missing id.
    "aria-controls": tab === t && !loading && !loadError ? panelId(t) : undefined,
    tabIndex: tab === t ? 0 : -1,
    className: `admin-tab ${tab === t ? "active" : ""}`,
    onClick: () => setTab(t),
    onKeyDown: handleTabKeyDown,
  });

  if (!user) return null;

  const resultsStatus =
    loading || loadError || tab !== "users" || searchError
      ? ""
      : searching
        ? "Buscando..."
        : searchedQuery
          ? allUsers.length === 1
            ? "1 usuario encontrado"
            : allUsers.length >= SEARCH_LIMIT
              ? `Mostrando los primeros ${SEARCH_LIMIT} usuarios`
              : `${allUsers.length} usuarios encontrados`
          : "";

  return (
    <div className="friends-page">
      <div className="friends-card">
        <Link to="/" className="user-detail-back">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
            <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>
          </svg>
          Volver
        </Link>

        <h1 className="auth-title">Amigos</h1>

        <div className="admin-history-tabs" role="tablist" aria-label="Amigos">
          <button {...tabProps("users")}>
            Usuarios
          </button>
          <button {...tabProps("friends")}>
            Mis Amigos ({friends.length})
          </button>
          <button {...tabProps("requests")}>
            Solicitudes
            {requests.length > 0 && (
              <>
                <span className="friends-badge" aria-hidden="true">{requests.length}</span>
                <span className="sr-only"> ({requests.length} pendientes)</span>
              </>
            )}
          </button>
        </div>

        <p className="auth-error" role="alert">{error}</p>
        {/* Emptied while a search runs so a retry that fails the same way is announced again. */}
        <p className="sr-only" role="alert">{loadError || (tab === "users" && !searching ? searchError : null)}</p>
        <p className="sr-only" role="status">
          {loading ? "Cargando..." : actionStatus || resultsStatus}
        </p>

        {loading ? (
          <p className="admin-history-empty">Cargando...</p>
        ) : loadError ? (
          <div className="friends-load-error">
            <p className="auth-error">{loadError}</p>
            <button type="button" className="btn-friend-retry" onClick={loadAll}>
              Reintentar
            </button>
          </div>
        ) : (
          <div role="tabpanel" id={panelId(tab)} aria-labelledby={tabId(tab)}>
            {/* All Users Tab */}
            {tab === "users" && (
              <div>
                <label htmlFor={searchId} className="sr-only">Buscar usuarios</label>
                <input
                  id={searchId}
                  type="search"
                  className="friends-search-input"
                  placeholder="Buscar por nombre de usuario..."
                  value={userFilter}
                  onChange={(e) => {
                    setUserFilter(e.target.value);
                    // Typing again: a pending retry must not pull focus out of the input.
                    focusUsersOnLoad.current = false;
                    setActionStatus("");
                  }}
                />
                {searchError && (
                  <div className="friends-load-error">
                    <p className="auth-error">{searchError}</p>
                    <button
                      type="button"
                      className="btn-friend-retry"
                      onClick={retrySearch}
                      aria-disabled={searching ? "true" : undefined}
                    >
                      {searching ? "Reintentando…" : "Reintentar"}
                    </button>
                  </div>
                )}
                <div
                  className="friends-list"
                  ref={usersListRef}
                  tabIndex={-1}
                  role="group"
                  aria-label="Usuarios"
                  aria-busy={searching}
                >
                  {searchError ? null : allUsers.length === 0 ? (
                    <p className="admin-history-empty">
                      {searching ? "Buscando..." : "No se encontraron usuarios."}
                    </p>
                  ) : (
                    allUsers.map((u) => (
                      <div key={u.id} className="friends-list-item">
                        <Link
                          to={`/user/${u.id}`}
                          className="friends-list-info"
                          ref={(el) => (rowLinkRefs.current[`user-${u.id}`] = el)}
                        >
                          <span className="friends-list-avatar" aria-hidden="true">
                            {getAvatarEmoji(u.avatar)}
                          </span>
                          <span className="friends-list-name">{u.username}</span>
                        </Link>
                        {u.friendshipStatus === "accepted" ? (
                          <span className="btn-friend-status accepted">Amigos</span>
                        ) : u.friendshipStatus === "pending_sent" ? (
                          <span className="btn-friend-status pending">Pendiente</span>
                        ) : u.friendshipStatus === "pending_received" ? (
                          <button
                            type="button"
                            className="btn-friend-accept"
                            onClick={() => handleAccept(u.friendshipId, u.username, { userId: u.id })}
                            disabled={pendingIds.has(u.friendshipId)}
                            title="Aceptar solicitud"
                            aria-label={`Aceptar solicitud de ${u.username}`}
                          >
                            Aceptar
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn-friend-add"
                            onClick={() => handleSendRequest(u)}
                            disabled={pendingIds.has(`send-${u.id}`)}
                            aria-label={`Agregar a ${u.username}`}
                          >
                            <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                              <path d="M15 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm-9-2V7H4v3H1v2h3v3h2v-3h3v-2H6zm9 4c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"/>
                            </svg>
                            Agregar
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {/* Friends Tab */}
            {tab === "friends" && (
              <div className="friends-list" ref={friendsListRef} tabIndex={-1} role="group" aria-label="Tus amigos">
                {friends.length === 0 ? (
                  <p className="admin-history-empty">No tenés amigos aún. Buscá usuarios para agregar.</p>
                ) : (
                  friends.map((friend) => (
                    <div key={friend.id} className="friends-list-item">
                      <Link to={`/user/${friend.id}`} className="friends-list-info">
                        <span className="friends-list-avatar" aria-hidden="true">
                          {getAvatarEmoji(friend.avatar)}
                        </span>
                        <span className="friends-list-name">{friend.username}</span>
                      </Link>
                      <button
                        type="button"
                        className="btn-friend-remove"
                        onClick={() => setFriendToRemove(friend)}
                        disabled={pendingIds.has(friend.friendshipId)}
                        title="Eliminar amigo"
                        aria-label={`Eliminar a ${friend.username} de tus amigos`}
                      >
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                          <path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/>
                        </svg>
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}

            {/* Requests Tab */}
            {tab === "requests" && (
              <div className="friends-list" ref={requestsListRef} tabIndex={-1} role="group" aria-label="Solicitudes pendientes">
                {requests.length === 0 ? (
                  <p className="admin-history-empty">No tenés solicitudes pendientes.</p>
                ) : (
                  requests.map((req, index) => (
                    <div key={req.id} className="friends-list-item">
                      <Link
                        to={`/user/${req.senderId}`}
                        className="friends-list-info"
                        ref={(el) => (rowLinkRefs.current[`req-${req.id}`] = el)}
                      >
                        <span className="friends-list-avatar" aria-hidden="true">
                          {getAvatarEmoji(req.avatar)}
                        </span>
                        <span className="friends-list-name">{req.username}</span>
                      </Link>
                      <div className="friends-list-actions">
                        <button
                          type="button"
                          className="btn-friend-accept"
                          onClick={() => handleAccept(req.id, req.username, { requestIndex: index })}
                          disabled={pendingIds.has(req.id)}
                          title="Aceptar"
                          aria-label={`Aceptar solicitud de ${req.username}`}
                        >
                          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                            <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
                          </svg>
                        </button>
                        <button
                          type="button"
                          className="btn-friend-reject"
                          onClick={() => handleReject(req.id, req.username, { requestIndex: index })}
                          disabled={pendingIds.has(req.id)}
                          title="Rechazar"
                          aria-label={`Rechazar solicitud de ${req.username}`}
                        >
                          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                            <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
                          </svg>
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

          </div>
        )}
      </div>
      <ConfirmDialog
        open={!!friendToRemove}
        title="¿Eliminar amigo?"
        message={friendToRemove && `${friendToRemove.username} va a dejar de estar en tu lista de amigos.`}
        confirmLabel="Eliminar"
        destructive
        busy={!!friendToRemove && pendingIds.has(friendToRemove.friendshipId)}
        onConfirm={handleRemove}
        onCancel={() => setFriendToRemove(null)}
        returnFocusRef={friendsListRef}
      />
    </div>
  );
}
