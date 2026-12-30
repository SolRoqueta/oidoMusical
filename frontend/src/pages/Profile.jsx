import { useState, useEffect, useRef, useCallback, useId } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../context/useAuth";
import { getFriends, createInvite } from "../utils/social";
import { getProfileExtras, updateProfileExtras } from "../utils/profile";
import { getDailyStreak, streakText } from "../utils/daily";
import { copyToClipboard, canUseNativeShare } from "../utils/share";
import ProfileExtras from "../components/ProfileExtras";
import Achievements from "../components/Achievements";
import GameStats from "../components/GameStats";
import ProfileExtrasEditor from "../components/ProfileExtrasEditor";
import MusicLoadingOverlay from "../components/MusicLoadingOverlay";
import { AVATARS, getAvatarEmoji } from "../utils/avatars";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

const EMPTY_EXTRAS = {
  bio: "",
  favoriteGenres: [],
  favoriteSongs: [],
  favoriteArtists: [],
  spotifyUrl: "",
  youtubeMusicUrl: "",
};

const ids = (items) => items.map((i) => i.id);

// Editor field a save error points to, when we can tell (for aria-invalid).
const EXTRAS_ERROR_FIELDS = {
  bio: "bio",
  spotify_url: "spotifyUrl",
  youtube_music_url: "youtubeMusicUrl",
};

function extrasErrorField(extrasBody, message) {
  const keys = Object.keys(extrasBody);
  if (keys.length === 1) return EXTRAS_ERROR_FIELDS[keys[0]] || null;
  if (/spotify/i.test(message) && "spotify_url" in extrasBody) return "spotifyUrl";
  if (/youtube/i.test(message) && "youtube_music_url" in extrasBody) return "youtubeMusicUrl";
  if (/\bbio\b/i.test(message) && "bio" in extrasBody) return "bio";
  return null;
}

// Only the fields that changed: the backend keeps the ones we don't send.
function extrasChanges(draft, saved) {
  const changes = {};
  if (draft.bio.trim() !== saved.bio) changes.bio = draft.bio;
  for (const [field, key] of [
    ["favoriteGenres", "genre_ids"],
    ["favoriteSongs", "song_ids"],
    ["favoriteArtists", "artist_ids"],
  ]) {
    if (ids(draft[field]).join() !== ids(saved[field]).join()) changes[key] = ids(draft[field]);
  }
  if (draft.spotifyUrl.trim() !== saved.spotifyUrl) changes.spotify_url = draft.spotifyUrl;
  if (draft.youtubeMusicUrl.trim() !== saved.youtubeMusicUrl) changes.youtube_music_url = draft.youtubeMusicUrl;
  return changes;
}

const SHARE_FEEDBACK_MS = 3000;
function ShareProfile({ username }) {
  const [inviteUrl, setInviteUrl] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [error, setError] = useState(null);
  const [showManual, setShowManual] = useState(false);
  const [busy, setBusy] = useState(false);
  const feedbackTimer = useRef(null);

  const loadInvite = useCallback(async () => {
    const data = await createInvite();
    const url = `${window.location.origin}${data.path}`;
    setInviteUrl(url);
    return url;
  }, []);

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
    feedbackTimer.current = setTimeout(() => setFeedback(null), SHARE_FEEDBACK_MS);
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
      text: `\ud83c\udfb5 Agregame como amigo en Oído Musical: soy ${username}`,
      url,
    };
    if (canUseNativeShare(shareData)) {
      try {
        await navigator.share(shareData);
        return;
      } catch (err) {
        if (err?.name === "AbortError") return; // The user closed the share sheet.
        // Otherwise fall back to copying.
      }
    }

    try {
      await copyToClipboard(url);
      setShowManual(false);
      flash("\u00a1Link copiado!");
    } catch {
      // No clipboard access (old browser / not allowed): show the link to copy by hand.
      setShowManual(true);
    }
  };

  return (
    <div className="profile-share">
      <button type="button" className="btn-profile-share" onClick={handleShare} disabled={busy}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
          <path d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81 1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3c0 .24.04.47.09.7L8.04 9.81C7.5 9.31 6.79 9 6 9c-1.66 0-3 1.34-3 3s1.34 3 3 3c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65 0 1.61 1.31 2.92 2.92 2.92s2.92-1.31 2.92-2.92-1.31-2.92-2.92-2.92z"/>
        </svg>
        {busy ? "Generando link..." : "Compartir perfil"}
      </button>
      <p className="profile-share-hint">
        Mandale el link a tus amigos para que te agreguen. Vence en 7 días.
      </p>
      <p className="profile-success" role="status">{feedback}</p>
      <p className="auth-error" role="alert">{error}</p>
      {showManual && inviteUrl && (
        <div className="profile-share-manual">
          <label className="profile-label" htmlFor="profile-share-link">Copiá este link:</label>
          <input
            id="profile-share-link"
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

export default function Profile() {
  const { user, token, refreshUser } = useAuth();
  const [editing, setEditing] = useState(false);
  const [username, setUsername] = useState(user?.username || "");
  const [selectedAvatar, setSelectedAvatar] = useState(user?.avatar || "default");
  const [error, setError] = useState(null);
  const [errorField, setErrorField] = useState(null);
  const [success, setSuccess] = useState(null);
  const [saving, setSaving] = useState(false);
  const [friendsCount, setFriendsCount] = useState(0);
  const [dailyStreak, setDailyStreak] = useState(0);
  const [friendsError, setFriendsError] = useState(false);
  const [extras, setExtras] = useState(EMPTY_EXTRAS);
  const [draftExtras, setDraftExtras] = useState(EMPTY_EXTRAS);
  const [extrasError, setExtrasError] = useState(null);
  const [extrasRetrying, setExtrasRetrying] = useState(false);
  // Until extras load, the draft is EMPTY_EXTRAS: diffing it would clear every saved field.
  const [extrasLoaded, setExtrasLoaded] = useState(false);

  const usernameId = useId();
  const emailId = useId();
  const errorId = useId();
  const avatarRefs = useRef([]);
  const editButtonRef = useRef(null);
  const wasEditing = useRef(false);
  const extrasRef = useRef(null);
  const focusExtrasOnLoad = useRef(false);

  // Entering edit mode focuses the first control (the selected avatar); leaving it
  // (Cancelar / Guardar) returns focus to "Editar perfil".
  useEffect(() => {
    if (editing) {
      const index = Math.max(0, AVATARS.findIndex((a) => a.id === selectedAvatar));
      avatarRefs.current[index]?.focus();
    } else if (wasEditing.current) {
      editButtonRef.current?.focus();
    }
    wasEditing.current = editing;
    // Only on editing changes: picking another avatar must not move focus here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  useEffect(() => {
    getFriends({ throwOnError: true })
      .then((f) => {
        setFriendsCount(f.length);
        setFriendsError(false);
      })
      .catch(() => setFriendsError(true));
    getDailyStreak().then(setDailyStreak);
  }, []);

  // The error stays visible until a retry succeeds.
  const loadExtras = useCallback(() => {
    getProfileExtras()
      .then((data) => {
        setExtras(data);
        // Edit mode may have been entered while this was loading: its draft is still
        // EMPTY_EXTRAS, and diffing that on save would clear every saved field.
        setDraftExtras(data);
        setExtrasLoaded(true);
        setExtrasError(null);
      })
      .catch((err) => {
        focusExtrasOnLoad.current = false;
        setExtrasError(err.message || "No pudimos cargar tus gustos musicales.");
      })
      .finally(() => setExtrasRetrying(false));
  }, []);

  useEffect(() => {
    loadExtras();
  }, [loadExtras]);

  const retryExtras = () => {
    if (extrasRetrying) return;
    focusExtrasOnLoad.current = true;
    setExtrasRetrying(true);
    loadExtras();
  };

  // After a successful retry the Reintentar button is gone: focus what loaded.
  useEffect(() => {
    if (extrasLoaded && focusExtrasOnLoad.current) {
      focusExtrasOnLoad.current = false;
      extrasRef.current?.focus();
    }
  }, [extrasLoaded]);

  const handleEdit = () => {
    setEditing(true);
    setDraftExtras(extras);
    setError(null);
    setErrorField(null);
    setSuccess(null);
  };

  const handleCancel = () => {
    setEditing(false);
    setUsername(user.username);
    setSelectedAvatar(user.avatar || "default");
    setDraftExtras(extras);
    setError(null);
    setErrorField(null);
    setSuccess(null);
  };

  const handleAvatarKeyDown = (e, index) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = (index + step + AVATARS.length) % AVATARS.length;
    setSelectedAvatar(AVATARS[next].id);
    avatarRefs.current[next]?.focus();
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError(null);
    setErrorField(null);
    setSuccess(null);
    setSaving(true);

    const body = {};
    if (username !== user.username) body.username = username;
    if (selectedAvatar !== (user.avatar || "default")) body.avatar = selectedAvatar;

    const extrasBody = extrasLoaded ? extrasChanges(draftExtras, extras) : {};

    if (Object.keys(body).length === 0 && Object.keys(extrasBody).length === 0) {
      setError("No hay cambios para guardar");
      setSaving(false);
      return;
    }

    // Which request is in flight, to point a failure at its field.
    let stage = "extras";
    try {
      // Extras first: they are the ones most likely to be rejected (links, Deezer).
      if (Object.keys(extrasBody).length > 0) {
        const saved = await updateProfileExtras(extrasBody);
        setExtras(saved);
        setDraftExtras(saved);
      }
      if (Object.keys(body).length === 0) {
        setSuccess("Perfil actualizado correctamente");
        setEditing(false);
        return;
      }
      stage = "profile";
      const res = await fetch(`${API_URL}/auth/profile`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409) setErrorField("username");
        throw new Error(data.detail);
      }
      localStorage.setItem("oidoMusical_token", data.token);
      refreshUser(data.token, data.user);
      setSuccess("Perfil actualizado correctamente");
      setEditing(false);
    } catch (err) {
      if (stage === "extras") setErrorField(extrasErrorField(extrasBody, err.message || ""));
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  if (!user) return null;

  return (
    <div className="profile-page">
      {saving && <MusicLoadingOverlay message="Guardando perfil..." />}
      <div className="profile-card">
        <Link to="/" className="user-detail-back">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
            <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>
          </svg>
          Volver
        </Link>

        <h1 className="auth-title">Mi Perfil</h1>
        {/* Always mounted: the view below remounts on save, so its own text can't announce. */}
        <p className="sr-only" role="status">{success}</p>
        {/* Emptied while retrying so a retry that fails the same way is announced again. */}
        <p className="sr-only" role="alert">{editing || extrasRetrying ? null : extrasError}</p>

        <div className="profile-avatar-current">
          <span className="profile-avatar-big">{getAvatarEmoji(editing ? selectedAvatar : (user.avatar || "default"))}</span>
        </div>

        {editing ? (
          <>
            <div className="profile-avatar-grid" role="radiogroup" aria-label="Elegí tu avatar">
              {AVATARS.map((a, index) => {
                const checked = selectedAvatar === a.id;
                return (
                  <button
                    key={a.id}
                    ref={(el) => (avatarRefs.current[index] = el)}
                    className={`profile-avatar-option ${checked ? "selected" : ""}`}
                    onClick={() => setSelectedAvatar(a.id)}
                    onKeyDown={(e) => handleAvatarKeyDown(e, index)}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    aria-label={a.label}
                    tabIndex={checked ? 0 : -1}
                    title={a.label}
                  >
                    <span aria-hidden="true">{a.emoji}</span>
                  </button>
                );
              })}
            </div>

            <form onSubmit={handleSubmit} className="auth-form">
              <div className="profile-field">
                <label className="profile-label" htmlFor={usernameId}>Nombre de usuario</label>
                <input
                  id={usernameId}
                  type="text"
                  className="auth-input"
                  aria-invalid={errorField === "username" || undefined}
                  aria-describedby={errorField === "username" ? errorId : undefined}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                />
              </div>
              <div className="profile-field">
                <label className="profile-label" htmlFor={emailId}>Email (de Google)</label>
                <input
                  id={emailId}
                  type="email"
                  className="auth-input"
                  value={user.email}
                  disabled
                />
              </div>

              {extrasLoaded && (
                <ProfileExtrasEditor
                  value={draftExtras}
                  onChange={setDraftExtras}
                  invalidField={errorField}
                  errorId={errorId}
                />
              )}

              <p id={errorId} className="auth-error" role="alert">{error}</p>

              <div className="profile-buttons">
                <button type="submit" className="btn btn-auth" disabled={saving}>
                  {saving ? "Guardando..." : "Guardar cambios"}
                </button>
                <button type="button" className="btn-profile-cancel" onClick={handleCancel}>
                  Cancelar
                </button>
              </div>
            </form>
          </>
        ) : (
          <div className="profile-view">
            <div className="profile-info">
              <div className="profile-field-view">
                <span className="profile-label">Nombre de usuario</span>
                <span className="profile-value">{user.username}</span>
              </div>
              <div className="profile-field-view">
                <span className="profile-label">Email</span>
                <span className="profile-value">{user.email}</span>
              </div>
              <div className="profile-field-view">
                <span className="profile-label">Rol</span>
                <span className={`admin-role ${user.role}`}>{user.role}</span>
              </div>
              <div className="profile-field-view">
                <span className="profile-label">Amigos</span>
                <Link to="/friends" className="profile-friends-link">
                  {friendsError
                    ? "Ver amigos"
                    : `${friendsCount} ${friendsCount === 1 ? "amigo" : "amigos"}`}
                </Link>
              </div>
              {user.role !== "admin" && (
                <div className="profile-field-view">
                  <span className="profile-label">Racha del desafío</span>
                  <Link to="/daily" className="profile-friends-link">{streakText(dailyStreak)}</Link>
                </div>
              )}
            </div>

            {user.role !== "admin" && <GameStats userId={user.id} own />}

            {user.role !== "admin" && <Achievements userId={user.id} own />}

            {extrasError ? (
              <div>
                {/* Announced by the always-mounted alert region at the top of the card. */}
                <p className="auth-error">{extrasError}</p>
                <button
                  type="button"
                  className="btn-save"
                  onClick={retryExtras}
                  aria-disabled={extrasRetrying ? "true" : undefined}
                >
                  {extrasRetrying ? "Reintentando…" : "Reintentar"}
                </button>
              </div>
            ) : (
              <div ref={extrasRef} tabIndex={-1}>
                <ProfileExtras
                  extras={extras}
                  emptyText="Todavía no completaste tu bio, tus géneros, canciones y artistas favoritos. Tocá «Editar perfil» para agregarlos."
                />
              </div>
            )}

            {/* Announced by the always-mounted status region at the top of the card. */}
            {success && <p className="profile-success" aria-hidden="true">{success}</p>}

            <button
              ref={editButtonRef}
              className="btn btn-auth"
              onClick={handleEdit}
              disabled={(!extrasLoaded && !extrasError) || extrasRetrying}
            >
              Editar perfil
            </button>

            {user.role !== "admin" && <ShareProfile username={user.username} />}
          </div>
        )}
      </div>
    </div>
  );
}
