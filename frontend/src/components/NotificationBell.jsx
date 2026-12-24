import { useState, useEffect, useRef, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { getAvatarEmoji } from "../pages/Profile";
import { formatPostDate } from "../utils/posts";
import { formatWeekDay, pointsText } from "../utils/league";
import {
  getNotifications,
  getUnreadCount,
  markNotificationRead,
  markAllNotificationsRead,
} from "../utils/notifications";

const POLL_MS = 45000;
const REACTION_EMOJI = { heart: "❤️", fire: "🔥", laugh: "😂", note: "🎵" };
const TARGET_LABEL = { post: "la publicación", comment: "el comentario" };

// { text, to, goneText } for a notification; `to` null means it doesn't link anywhere.
function describe(n) {
  const who = n.actor?.username ?? "Alguien";
  const d = n.data;
  switch (n.type) {
    case "friend_request":
      return { text: <><strong>{who}</strong> te mandó una solicitud de amistad</>, to: "/friends" };
    case "friend_accepted":
      return { text: <><strong>{who}</strong> aceptó tu solicitud de amistad</>, to: n.actor ? `/user/${n.actor.id}` : null };
    case "post_reaction": {
      const emoji = REACTION_EMOJI[d.reaction] ?? "";
      const text = d.others > 0
        ? <><strong>{who}</strong> y {d.others === 1 ? "1 persona más" : `${d.others} personas más`} reaccionaron a tu publicación</>
        : <><strong>{who}</strong> reaccionó {emoji} a tu publicación</>;
      return { text, to: `/?post=${d.postId}`, goneText: "La publicación ya no está disponible" };
    }
    case "post_comment":
      return {
        text: <><strong>{who}</strong> comentó tu publicación</>,
        to: `/?post=${d.postId}&comments=1`,
        goneText: "El comentario ya no está disponible",
      };
    case "song_challenge":
      return {
        text: <><strong>{who}</strong> te retó con la canción de tu publicación 🎵</>,
        to: `/game/${d.roomId}`,
        goneText: "La sala ya se cerró",
      };
    case "room_invite":
      return { text: <><strong>{who}</strong> te invitó a una sala de juego</>, to: `/game/${d.roomId}`, goneText: "La sala ya se cerró" };
    case "report_resolved":
      return {
        text: d.outcome === "removed"
          ? <>Revisamos tu reporte y borramos {TARGET_LABEL[d.targetType] ?? "el contenido"}. ¡Gracias!</>
          : <>Revisamos tu reporte: {TARGET_LABEL[d.targetType] ?? "el contenido"} no infringe las normas.</>,
        to: null,
      };
    case "achievement":
      return { text: <>Desbloqueaste el logro <strong>{d.title}</strong>: {d.description}</>, to: "/profile" };
    case "league_win":
      return {
        text: <>¡Ganaste la liga semanal del {d.weekStart ? formatWeekDay(d.weekStart) : ""} con {pointsText(d.points ?? 0)}! 🎶</>,
        to: "/league",
      };
    case "tournament_invite":
      return { text: <><strong>{who}</strong> te invitó a su torneo 🏆</>, to: `/tournaments/${d.tournamentId}`, goneText: "El torneo ya no existe" };
    case "tournament_match":
      return { text: <>Te toca jugar tu partido del torneo contra <strong>{who}</strong> 🎵</>, to: `/tournaments/${d.tournamentId}`, goneText: "El torneo ya no existe" };
    case "tournament_result":
      return {
        text: d.won
          ? <>Le ganaste a <strong>{who}</strong> y pasás de ronda en el torneo</>
          : <>Perdiste con <strong>{who}</strong>: quedaste afuera del torneo</>,
        to: `/tournaments/${d.tournamentId}`,
        goneText: "El torneo ya no existe",
      };
    case "tournament_won":
      return { text: <>¡Ganaste el torneo! 🏆</>, to: `/tournaments/${d.tournamentId}`, goneText: "El torneo ya no existe" };
    case "tournament_end":
      return { text: <><strong>{who}</strong> ganó el torneo 🏆</>, to: `/tournaments/${d.tournamentId}`, goneText: "El torneo ya no existe" };
    case "tournament_cancel":
      return { text: <><strong>{who}</strong> canceló su torneo</>, to: `/tournaments/${d.tournamentId}`, goneText: "El torneo ya no existe" };
    default:
      return { text: "Notificación", to: null };
  }
}

export default function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [items, setItems] = useState(null);
  const [nextBefore, setNextBefore] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const wrapRef = useRef(null);
  const buttonRef = useRef(null);
  const listRef = useRef(null);
  const navigate = useNavigate();

  const refreshCount = useCallback(() => {
    if (document.visibilityState !== "visible") return;
    getUnreadCount().then(setUnread).catch(() => {});
  }, []);

  useEffect(() => {
    refreshCount();
    const timer = setInterval(refreshCount, POLL_MS);
    window.addEventListener("focus", refreshCount);
    document.addEventListener("visibilitychange", refreshCount);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refreshCount);
      document.removeEventListener("visibilitychange", refreshCount);
    };
  }, [refreshCount]);

  const load = useCallback(async (before) => {
    setLoading(true);
    try {
      const data = await getNotifications(before);
      setItems((prev) => (before ? [...(prev ?? []), ...data.notifications] : data.notifications));
      setNextBefore(data.nextBefore);
      setUnread(data.unread);
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  const close = useCallback((focusButton) => {
    setOpen(false);
    if (focusButton) buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e) => {
      if (!wrapRef.current?.contains(e.target)) close(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") close(true);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  const toggle = () => {
    if (open) {
      close(false);
      return;
    }
    setOpen(true);
    load();
  };

  const handleItem = async (n, to) => {
    if (!n.read) {
      setItems((prev) => prev.map((i) => (i.id === n.id ? { ...i, read: true } : i)));
      markNotificationRead(n.id).then((data) => setUnread(data.count)).catch(() => {});
    }
    if (to) {
      close(false);
      // A fresh state gives a new location.key, so the same link opened again reloads the post.
      navigate(to, { state: { from: "notification", at: Date.now() } });
    }
  };

  const handleReadAll = async () => {
    try {
      await markAllNotificationsRead();
      setItems((prev) => prev?.map((i) => ({ ...i, read: true })) ?? prev);
      setUnread(0);
    } catch (err) {
      setError(err.message);
    }
  };

  // Up/Down move between the items, like a menu.
  const handleListKey = (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const buttons = [...(listRef.current?.querySelectorAll(".notif-item") ?? [])];
    if (!buttons.length) return;
    e.preventDefault();
    const index = buttons.indexOf(document.activeElement);
    const next = e.key === "ArrowDown" ? index + 1 : index - 1;
    buttons[(next + buttons.length) % buttons.length].focus();
  };

  const label = unread > 0
    ? `Notificaciones, ${unread} sin leer`
    : "Notificaciones, ninguna sin leer";

  return (
    <div className="notif" ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className="btn-notif"
        onClick={toggle}
        aria-label={label}
        aria-expanded={open}
        aria-controls="notif-panel"
        title="Notificaciones"
      >
        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
          <path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4a1.5 1.5 0 00-3 0v.68C7.64 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z" />
        </svg>
        {unread > 0 && <span className="notif-badge" aria-hidden="true">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <div id="notif-panel" className="notif-panel" role="region" aria-label="Notificaciones">
          <div className="notif-head">
            <span className="notif-title">Notificaciones</span>
            <button className="notif-readall" onClick={handleReadAll} disabled={unread === 0}>
              Marcar todas como leídas
            </button>
          </div>
          {error && <p className="status error" role="alert">{error}</p>}
          {items === null && loading && <p className="notif-empty">Cargando...</p>}
          {items?.length === 0 && (
            <p className="notif-empty"><span aria-hidden="true">🎶 </span>No tenés notificaciones todavía.</p>
          )}
          {items?.length > 0 && (
            <ul className="notif-list" ref={listRef} onKeyDown={handleListKey}>
              {items.map((n) => {
                const { text, to, goneText } = describe(n);
                const target = n.gone ? null : to;
                return (
                  <li key={n.id}>
                    <button className={`notif-item${n.read ? "" : " unread"}`} onClick={() => handleItem(n, target)}>
                      <span className="notif-avatar" aria-hidden="true">
                        {n.actor ? getAvatarEmoji(n.actor.avatar) : (n.data.icon ?? "🎼")}
                      </span>
                      <span className="notif-body">
                        <span className="notif-text">{text}</span>
                        {!n.read && <span className="notif-sr">Sin leer.</span>}
                        {n.gone && goneText && <span className="notif-gone">{goneText}</span>}
                        <time className="notif-date" dateTime={n.createdAt}>{formatPostDate(n.createdAt)}</time>
                      </span>
                      {!n.read && <span className="notif-dot" aria-hidden="true" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {nextBefore && (
            <button className="notif-more" onClick={() => load(nextBefore)} disabled={loading}>
              {loading ? "Cargando..." : "Ver más"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
