import { useState, useEffect, useRef } from "react";
import { useParams, Link } from "react-router-dom";
import { getAvatarEmoji } from "../utils/avatars";
import ProfileExtras from "../components/ProfileExtras";
import { getInvite, requestFromInvite } from "../utils/social";

function BackLink() {
  return (
    <Link to="/" className="user-detail-back">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
        <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>
      </svg>
      Ir al inicio
    </Link>
  );
}

export default function Invite() {
  const { token } = useParams();
  const [invite, setInvite] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [sending, setSending] = useState(false);
  const [justSent, setJustSent] = useState(false);
  const sentRef = useRef(null);
  const headingRef = useRef(null);
  const submittedRef = useRef(false);
  const [retryKey, setRetryKey] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  // Set when a retry succeeds: the error screen (and its button) goes away, so the heading takes the focus.
  const focusHeadingRef = useRef(false);
  const inviteStatus = invite?.status;

  useEffect(() => {
    let cancelled = false;
    getInvite(token)
      .then((data) => {
        if (cancelled) return;
        setInvite(data);
        setLoadError(null);
        if (retryingRef.current) focusHeadingRef.current = true;
        retryingRef.current = false;
        setRetrying(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(err.message);
        retryingRef.current = false;
        setRetrying(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, retryKey]);

  useEffect(() => {
    if (!focusHeadingRef.current || !invite) return;
    focusHeadingRef.current = false;
    headingRef.current?.focus();
  }, [invite]);

  // The error stays on screen (and the button mounted) until the retry succeeds.
  const retry = () => {
    if (retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);
    setRetryKey((k) => k + 1);
  };

  useEffect(() => {
    if (!submittedRef.current || inviteStatus === "can_request") return;
    submittedRef.current = false;
    (sentRef.current ?? headingRef.current)?.focus();
  }, [inviteStatus]);

  const handleSendRequest = async () => {
    setActionError(null);
    setSending(true);
    try {
      const data = await requestFromInvite(token);
      submittedRef.current = true;
      setInvite((prev) => ({ ...prev, status: data.status }));
      setJustSent(data.created);
    } catch (err) {
      setActionError(err.message);
    } finally {
      setSending(false);
    }
  };

  if (loadError) {
    return (
      <div className="friends-page">
        <div className="friends-card invite-card">
          <BackLink />
          <h1 className="sr-only">Invitación de amistad</h1>
          <div className="invite-icon" aria-hidden="true">{"\ud83c\udfb6"}</div>
          {/* The alert empties while retrying, so a retry that fails with the same message is announced again. */}
          <p className="auth-error" aria-hidden="true">{loadError}</p>
          <p className="sr-only" role="alert">{retrying ? "" : loadError}</p>
          <button type="button" className="btn-friend-add-lg" onClick={retry} aria-disabled={retrying || undefined}>
            {retrying ? "Reintentando…" : "Reintentar"}
          </button>
        </div>
      </div>
    );
  }

  if (!invite) {
    return (
      <div className="friends-page">
        <div className="friends-card">
          <h1 className="sr-only">Invitación de amistad</h1>
          <p className="admin-history-empty" role="status">Cargando invitación...</p>
        </div>
      </div>
    );
  }

  const { sharer, status } = invite;
  const memberSince = sharer.createdAt
    ? new Date(sharer.createdAt).toLocaleDateString("es-ES", { year: "numeric", month: "long", day: "numeric" })
    : "Desconocido";

  return (
    <div className="friends-page">
      <div className="friends-card invite-card">
        <BackLink />

        <p className="invite-kicker">
          {status === "self" ? "Tu link de invitación" : "Te invitaron a ser amigos en Oído Musical \ud83c\udfb5"}
        </p>

        <div className="public-profile-header">
          <span className="public-profile-avatar" aria-hidden="true">{getAvatarEmoji(sharer.avatar)}</span>
          <h1 ref={headingRef} tabIndex={-1} className="public-profile-username">{sharer.username}</h1>
        </div>

        <ProfileExtras extras={sharer} />

        <div className="public-profile-stats">
          <div className="public-profile-stat">
            <span className="public-profile-stat-label">Miembro desde</span>
            <span className="public-profile-stat-value">{memberSince}</span>
          </div>
          <div className="public-profile-stat">
            <span className="public-profile-stat-label">Canciones buscadas</span>
            <span className="public-profile-stat-value">{sharer.searchCount}</span>
          </div>
          <div className="public-profile-stat">
            <span className="public-profile-stat-label">Amigos</span>
            <span className="public-profile-stat-value">{sharer.friendsCount}</span>
          </div>
        </div>

        <p className="sr-only" role="status">
          {sending ? "Enviando solicitud..." : justSent ? "Solicitud enviada" : ""}
        </p>
        <div role="alert">
          {actionError && <p className="auth-error">{actionError}</p>}
        </div>

        <div className="public-profile-action invite-action">
          {status === "self" && (
            <>
              <p className="invite-message">
                Este es tu propio link. Compartilo con tus amigos para que te manden una solicitud.
              </p>
              <Link to="/profile" className="btn-friend-add-lg">Ir a Mi Perfil</Link>
            </>
          )}

          {status === "friends" && (
            <>
              <p className="invite-message">Ya sos amigo de {sharer.username}.</p>
              <Link to={`/user/${sharer.id}`} className="btn-friend-add-lg">Ver perfil</Link>
            </>
          )}

          {status === "pending_sent" && (
            <>
              <span ref={sentRef} tabIndex={-1} className="btn-friend-status pending">
                {justSent ? "Solicitud enviada" : "Ya le enviaste una solicitud"}
              </span>
              <p className="invite-message">
                {sharer.username} la va a ver en Amigos y, cuando la acepte, van a ser amigos.
              </p>
            </>
          )}

          {status === "pending_received" && (
            <>
              <p className="invite-message">
                {sharer.username} ya te mandó una solicitud de amistad. Aceptala desde Amigos.
              </p>
              <Link to="/friends" className="btn-friend-add-lg">Ir a Amigos</Link>
            </>
          )}

          {status === "can_request" && (
            <button className="btn-friend-add-lg" onClick={handleSendRequest} disabled={sending}>
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                <path d="M15 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm-9-2V7H4v3H1v2h3v3h2v-3h3v-2H6zm9 4c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"/>
              </svg>
              {sending ? "Enviando..." : `Enviar solicitud de amistad a ${sharer.username}`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
