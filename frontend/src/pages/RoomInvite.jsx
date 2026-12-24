import { useState, useEffect } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { getAvatarEmoji } from "./Profile";
import { joinRoomInvite, requestFromRoomInvite } from "../utils/gameRooms";

// Landing of a room invite link (#83): joins the room, and if the joiner isn't
// friends with whoever shared it, offers a friend request before going in.
export default function RoomInvite() {
  const { token } = useParams();
  const navigate = useNavigate();
  const [invite, setInvite] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);

  useEffect(() => {
    let cancelled = false;
    joinRoomInvite(token)
      .then((data) => {
        if (cancelled) return;
        if (data.friendStatus === "can_request") setInvite(data);
        else navigate(`/game/${data.roomId}`, { replace: true });
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [token, navigate]);

  const handleSendRequest = async () => {
    setActionError(null);
    setSending(true);
    try {
      await requestFromRoomInvite(token);
      setSent(true);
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
          <div className="invite-icon" aria-hidden="true">{"\ud83c\udfb6"}</div>
          <p className="auth-error">{loadError}</p>
          <Link to="/game" className="btn-friend-add-lg room-invite-cta">Ir a mis salas</Link>
        </div>
      </div>
    );
  }

  if (!invite) {
    return (
      <div className="friends-page">
        <div className="friends-card">
          <p className="admin-history-empty">Entrando a la sala...</p>
        </div>
      </div>
    );
  }

  const { inviter, roomId } = invite;
  return (
    <div className="friends-page">
      <div className="friends-card invite-card">
        <p className="invite-kicker">Te invitaron a una sala para adivinar canciones {"\ud83c\udfb5"}</p>

        <div className="public-profile-header">
          <span className="public-profile-avatar">{getAvatarEmoji(inviter.avatar)}</span>
          <h2 className="public-profile-username">{inviter.username}</h2>
        </div>

        {actionError && <p className="auth-error">{actionError}</p>}

        <div className="public-profile-action invite-action">
          <Link to={`/game/${roomId}`} replace className="btn-friend-add-lg room-invite-cta">
            Entrar a la sala
          </Link>

          {sent ? (
            <>
              <span className="btn-friend-status pending">Solicitud enviada</span>
              <p className="invite-message">
                {inviter.username} la va a ver en Amigos y, cuando la acepte, van a ser amigos.
              </p>
            </>
          ) : (
            <>
              <p className="invite-message">Todavía no son amigos. ¿Querés mandarle una solicitud?</p>
              <button className="btn-profile-share" onClick={handleSendRequest} disabled={sending}>
                {sending ? "Enviando..." : `Enviar solicitud de amistad a ${inviter.username}`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
