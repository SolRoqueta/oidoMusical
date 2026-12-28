import { useState, useEffect, useRef, useCallback } from "react";
import { createRoomInvite } from "../utils/gameRooms";
import { copyToClipboard, canUseNativeShare } from "../utils/share";

const FEEDBACK_MS = 3000;

// "Invitar por link" in the lobby: share sheet on phones, copy elsewhere (#83).
export default function RoomInviteLink({ roomId, hostName }) {
  const [inviteUrl, setInviteUrl] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [error, setError] = useState(null);
  const [showManual, setShowManual] = useState(false);
  const [busy, setBusy] = useState(false);
  const feedbackTimer = useRef(null);

  const loadInvite = useCallback(async () => {
    const data = await createRoomInvite(roomId);
    const url = `${window.location.origin}${data.path}`;
    setInviteUrl(url);
    return url;
  }, [roomId]);

  // Generate the link up front so the click can share/copy right away: Safari only
  // allows share/clipboard while the click is still "fresh".
  useEffect(() => {
    loadInvite().catch(() => {
      // Retried on click.
    });
    return () => clearTimeout(feedbackTimer.current);
  }, [loadInvite]);

  const flash = (msg) => {
    setFeedback(msg);
    clearTimeout(feedbackTimer.current);
    feedbackTimer.current = setTimeout(() => setFeedback(null), FEEDBACK_MS);
  };

  const handleShare = async () => {
    setError(null);
    let url = inviteUrl;
    if (!url) {
      setBusy(true);
      try {
        url = await loadInvite();
      } catch (err) {
        setError(err.message);
        return;
      } finally {
        setBusy(false);
      }
    }

    const shareData = {
      title: "Oído Musical",
      text: `\ud83c\udfb5 Sumate a la sala de ${hostName} para adivinar canciones en Oído Musical`,
      url,
    };
    if (canUseNativeShare(shareData)) {
      try {
        await navigator.share(shareData);
        return;
      } catch (err) {
        if (err?.name === "AbortError") return; // The user closed the share sheet.
      }
    }

    try {
      await copyToClipboard(url);
      setShowManual(false);
      flash("\u00a1Link copiado!");
    } catch {
      setShowManual(true);
    }
  };

  return (
    <div className="room-invite-link">
      <button type="button" className="btn-profile-share" onClick={handleShare} disabled={busy}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
          <path d="M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z"/>
        </svg>
        {busy ? "Generando link..." : "Invitar por link"}
      </button>
      <p className="profile-share-hint">
        Cualquiera con el link puede sumarse a esta sala mientras esté abierta. Vence en 2 horas.
      </p>
      <div role="status">
        {feedback && <p className="profile-success">{feedback}</p>}
      </div>
      <div role="alert">
        {error && <p className="auth-error">{error}</p>}
      </div>
      {showManual && inviteUrl && (
        <div className="profile-share-manual">
          <label className="profile-label" htmlFor="room-invite-link">Copiá este link:</label>
          <input
            id="room-invite-link"
            className="auth-input"
            value={inviteUrl}
            readOnly
            onFocus={(e) => e.target.select()}
          />
        </div>
      )}
    </div>
  );
}
