import { useState, useEffect, useRef, useCallback } from "react";
import { onAchievements, onAchievementPublished, publishAchievement } from "../utils/achievements";

const TOAST_MS = 9000;

function AchievementToast({ achievement, onClose, onHold }) {
  const [state, setState] = useState("idle"); // "idle" | "publishing" | "published"
  const [error, setError] = useState(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const closeRef = useRef(null);
  const toastRef = useRef(null);
  const publishedHereRef = useRef(false);
  const held = hovered || focused || state === "publishing";

  useEffect(() => {
    onHold(achievement.key, held);
  }, [onHold, achievement.key, held]);

  useEffect(() => {
    if (state !== "published" || !publishedHereRef.current) return;
    const active = document.activeElement;
    if (active === document.body || toastRef.current?.contains(active)) closeRef.current?.focus();
  }, [state]);

  useEffect(() => onAchievementPublished((id) => {
    if (id === achievement.id) setState("published");
  }), [achievement.id]);

  const handlePublish = async () => {
    setState("publishing");
    setError(null);
    publishedHereRef.current = true;
    try {
      await publishAchievement(achievement.id, "");
    } catch (err) {
      publishedHereRef.current = false;
      setError(err.message);
      setState("idle");
    }
  };

  return (
    <div
      className="achievement-toast"
      ref={toastRef}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={(e) => {
        if (e.target.matches(":focus-visible")) setFocused(true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
      }}
    >
      <span className="achievement-toast-icon" aria-hidden="true">{achievement.icon}</span>
      <div className="achievement-toast-body">
        <span className="achievement-toast-kicker">¡Logro desbloqueado!</span>
        <strong className="achievement-toast-title">{achievement.title}</strong>
        <span className="achievement-toast-desc">{achievement.description}</span>
        {error && <span className="achievement-toast-error" role="alert">{error}</span>}
        <span role="status" className={state === "published" ? "publish-done" : "sr-only"}>
          {state === "published" ? "Publicado para tus amigos" : ""}
        </span>
        {state !== "published" && (
          <button type="button" className="btn-save achievement-toast-publish" onClick={handlePublish} disabled={state === "publishing"}>
            {state === "publishing" ? "Publicando..." : "Publicar en el feed"}
          </button>
        )}
      </div>
      <button type="button" className="achievement-toast-close" ref={closeRef} data-toast-key={achievement.key} onClick={onClose} aria-label={`Cerrar el logro ${achievement.title}`}>✕</button>
    </div>
  );
}

// Toasts for achievements unlocked by any flow (solo, room, daily, recognition),
// announced with announceAchievements().
export default function AchievementToasts() {
  const [toasts, setToasts] = useState([]);
  const [announcement, setAnnouncement] = useState(""); // always-mounted live region text
  const timersRef = useRef(new Map());
  const listRef = useRef(null);
  const focusKeyRef = useRef(null);

  const remove = useCallback((key) => {
    clearTimeout(timersRef.current.get(key));
    timersRef.current.delete(key);
    setToasts((prev) => prev.filter((t) => t.key !== key));
  }, []);

  const hold = useCallback((key, held) => {
    const timers = timersRef.current;
    clearTimeout(timers.get(key));
    timers.delete(key);
    if (!held) timers.set(key, setTimeout(() => remove(key), TOAST_MS));
  }, [remove]);

  useEffect(() => {
    const timers = timersRef.current;
    const unsubscribe = onAchievements((list) => {
      const added = list.map((a) => ({ ...a, key: `${a.id}-${a.code}` }));
      setToasts((prev) => [...prev.filter((t) => !added.some((a) => a.key === t.key)), ...added]);
      if (added.length) {
        setAnnouncement(added.map((a) => `¡Logro desbloqueado! ${a.title}. ${a.description}`).join(" "));
      }
    });
    return () => {
      unsubscribe();
      timers.forEach(clearTimeout);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    const key = focusKeyRef.current;
    if (!key) return;
    focusKeyRef.current = null;
    listRef.current?.querySelector(`[data-toast-key="${CSS.escape(key)}"]`)?.focus();
  }, [toasts]);

  const close = (key, e) => {
    const index = toasts.findIndex((t) => t.key === key);
    focusKeyRef.current = e.detail === 0 ? (toasts[index + 1] ?? toasts[index - 1])?.key ?? null : null;
    remove(key);
  };

  // The live region stays mounted so the first unlock is announced too; the
  // toasts themselves aren't live, so "Publicando..." isn't re-read.
  return (
    <>
      <p className="sr-only" role="status">{toasts.length > 0 ? announcement : ""}</p>
      {toasts.length > 0 && (
        <div className="achievement-toasts" ref={listRef}>
          {toasts.map((t) => (
            <AchievementToast key={t.key} achievement={t} onClose={(e) => close(t.key, e)} onHold={hold} />
          ))}
        </div>
      )}
    </>
  );
}
