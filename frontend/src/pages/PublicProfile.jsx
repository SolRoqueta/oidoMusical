import { useState, useEffect, useCallback, useRef } from "react";
import { useParams, Link, Navigate } from "react-router-dom";
import { useAuth } from "../context/useAuth";
import { getAvatarEmoji } from "../utils/avatars";
import {
  getPublicProfile,
  sendFriendRequest,
  removeFriend,
  acceptRequest,
  rejectRequest,
} from "../utils/social";
import ConfirmDialog from "../components/ConfirmDialog";
import ProfileExtras from "../components/ProfileExtras";
import Achievements from "../components/Achievements";
import GameStats from "../components/GameStats";
import { streakText } from "../utils/daily";

export default function PublicProfile() {
  const { userId } = useParams();
  const { user } = useAuth();
  const [profile, setProfile] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [actionStatus, setActionStatus] = useState("");
  const actionRef = useRef(null);
  const [retrying, setRetrying] = useState(false);
  // Set after an action re-renders the friend buttons: "button" | "container" | false.
  const focusActionRef = useRef(false);
  const headingRef = useRef(null);
  // Set by Reintentar: the error view is replaced by the profile, focus its heading.
  const focusHeadingRef = useRef(false);
  // Bumped on every load and on userId change/unmount: a stale response is dropped.
  const requestRef = useRef(0);

  const loadProfile = useCallback(
    async ({ initial = false } = {}) => {
      const requestId = ++requestRef.current;
      if (initial) {
        setLoading(true);
        setError(null);
        setProfile(null);
      }
      try {
        const data = await getPublicProfile(userId);
        if (requestId !== requestRef.current) return;
        setProfile(data);
      } catch (err) {
        if (requestId !== requestRef.current) return;
        setError(err.message);
      } finally {
        if (requestId === requestRef.current) setLoading(false);
      }
    },
    [userId]
  );

  useEffect(() => {
    loadProfile({ initial: true });
    return () => {
      requestRef.current += 1;
    };
  }, [loadProfile]);

  useEffect(() => {
    if (!focusActionRef.current || actionLoading) return;
    const target = focusActionRef.current;
    focusActionRef.current = false;
    const container = actionRef.current;
    ((target === "button" && container?.querySelector("button")) || container)?.focus();
  });

  useEffect(() => {
    if (!profile || !focusHeadingRef.current) return;
    focusHeadingRef.current = false;
    headingRef.current?.focus();
  }, [profile]);

  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    focusHeadingRef.current = true;
    await loadProfile({ initial: true });
    setRetrying(false);
  };

  const runAction = async (action, successMessage, { moveFocus = "button" } = {}) => {
    setError(null);
    setActionStatus("");
    setActionLoading(true);
    try {
      await action();
      await loadProfile();
      focusActionRef.current = moveFocus;
      setActionStatus(successMessage);
    } catch (err) {
      setError(err.message);
    } finally {
      setActionLoading(false);
    }
  };

  const handleSendRequest = () =>
    runAction(() => sendFriendRequest(profile.id), `Solicitud enviada a ${profile.username}.`);
  const handleRemoveFriend = async () => {
    await runAction(
      () => removeFriend(profile.friendshipId),
      `Eliminaste a ${profile.username} de tus amigos.`,
      { moveFocus: false }
    );
    setConfirmingRemove(false);
  };
  // For pending_received, friendshipId is the id of the request they sent us.
  const handleAcceptRequest = () =>
    runAction(() => acceptRequest(profile.friendshipId), `Ahora sos amigo de ${profile.username}.`, {
      moveFocus: "container",
    });
  const handleRejectRequest = () =>
    runAction(
      () => rejectRequest(profile.friendshipId),
      `Rechazaste la solicitud de ${profile.username}.`
    );

  if (!user) return null;

  if (loading || (error && !profile)) {
    return (
      <div className="friends-page">
        <div className="friends-card">
          {(!loading || retrying) && (
            <Link to="/friends" className="user-detail-back">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>
              </svg>
              Volver
            </Link>
          )}
          <p className={loading ? "admin-history-empty" : "sr-only"} role="status">
            {loading ? "Cargando perfil..." : ""}
          </p>
          <p className="auth-error" role="alert">{loading ? "" : error}</p>
          {(!loading || retrying) && (
            <button
              type="button"
              className="btn-friend-retry"
              onClick={retry}
              aria-disabled={retrying || undefined}
            >
              Reintentar
            </button>
          )}
        </div>
      </div>
    );
  }

  if (profile.isOwnProfile) {
    return <Navigate to="/profile" replace />;
  }

  const memberSince = profile.createdAt
    ? new Date(profile.createdAt).toLocaleDateString("es-ES", {
        year: "numeric",
        month: "long",
        day: "numeric",
      })
    : "Desconocido";

  return (
    <div className="friends-page">
      <div className="friends-card">
        <Link to="/friends" className="user-detail-back">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
            <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>
          </svg>
          Volver a Amigos
        </Link>

        <div className="public-profile-header">
          <span className="public-profile-avatar" aria-hidden="true">
            {getAvatarEmoji(profile.avatar)}
          </span>
          <h1 ref={headingRef} tabIndex={-1} className="public-profile-username">{profile.username}</h1>
        </div>

        <div className="public-profile-stats">
          <div className="public-profile-stat">
            <span className="public-profile-stat-label">Miembro desde</span>
            <span className="public-profile-stat-value">{memberSince}</span>
          </div>
          <div className="public-profile-stat">
            <span className="public-profile-stat-label">Canciones buscadas</span>
            <span className="public-profile-stat-value">{profile.searchCount}</span>
          </div>
          <div className="public-profile-stat">
            <span className="public-profile-stat-label">Amigos</span>
            <span className="public-profile-stat-value">{profile.friends.length}</span>
          </div>
          {profile.role !== "admin" && (
            <div className="public-profile-stat">
              <span className="public-profile-stat-label">Racha del desafío</span>
              <span className="public-profile-stat-value">{streakText(profile.dailyStreak || 0)}</span>
            </div>
          )}
        </div>

        <p className="auth-error" role="alert">{error}</p>
        <p className="sr-only" role="status">{actionStatus}</p>

        {profile.role !== "admin" && <div className="public-profile-action" ref={actionRef} tabIndex={-1}>
          {profile.friendshipStatus === "accepted" ? (
            <button
              className="btn-friend-remove-lg"
              onClick={() => setConfirmingRemove(true)}
              disabled={actionLoading}
            >
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                <path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/>
              </svg>
              Eliminar amigo
            </button>
          ) : profile.friendshipStatus === "pending_sent" ? (
            <span className="btn-friend-status pending">Solicitud enviada</span>
          ) : profile.friendshipStatus === "pending_received" ? (
            <div
              className="public-profile-request"
              role="group"
              aria-label={`Solicitud de amistad de ${profile.username}`}
            >
              <span className="btn-friend-status pending">Te envió una solicitud</span>
              <button
                type="button"
                className="btn-friend-add-lg"
                onClick={handleAcceptRequest}
                disabled={actionLoading}
                aria-label={`Aceptar solicitud de ${profile.username}`}
              >
                Aceptar
              </button>
              <button
                type="button"
                className="btn-friend-remove-lg"
                onClick={handleRejectRequest}
                disabled={actionLoading}
                aria-label={`Rechazar solicitud de ${profile.username}`}
              >
                Rechazar
              </button>
            </div>
          ) : (
            <button
              className="btn-friend-add-lg"
              onClick={handleSendRequest}
              disabled={actionLoading}
            >
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                <path d="M15 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm-9-2V7H4v3H1v2h3v3h2v-3h3v-2H6zm9 4c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"/>
              </svg>
              Agregar amigo
            </button>
          )}
        </div>}

        {profile.role !== "admin" && <GameStats key={profile.id} userId={profile.id} username={profile.username} />}

        {profile.role !== "admin" && <Achievements userId={profile.id} />}

        <ProfileExtras extras={profile} />

        {profile.friends.length > 0 && (
          <div className="public-profile-friends">
            <h3 className="public-profile-friends-title">Amigos ({profile.friends.length})</h3>
            <div className="public-profile-friends-grid">
              {profile.friends.map((f) => (
                <Link
                  key={f.id}
                  to={f.id === user.id ? "/profile" : `/user/${f.id}`}
                  className="public-profile-friend-chip"
                >
                  <span aria-hidden="true">{getAvatarEmoji(f.avatar)}</span>
                  <span>{f.username}</span>
                </Link>
              ))}
            </div>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={confirmingRemove}
        title="¿Eliminar amigo?"
        message={`${profile.username} va a dejar de estar en tu lista de amigos.`}
        confirmLabel="Eliminar"
        destructive
        busy={actionLoading}
        onConfirm={handleRemoveFriend}
        onCancel={() => setConfirmingRemove(false)}
        returnFocusRef={actionRef}
      />
    </div>
  );
}
