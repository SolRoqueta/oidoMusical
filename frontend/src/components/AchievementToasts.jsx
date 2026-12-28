import { useState, useEffect, useRef } from "react";
import { onAchievements, onAchievementPublished, publishAchievement } from "../utils/achievements";

const TOAST_MS = 9000;

function AchievementToast({ achievement, onClose }) {
  const [state, setState] = useState("idle"); // "idle" | "publishing" | "published"
  const [error, setError] = useState(null);

  useEffect(() => onAchievementPublished((id) => {
    if (id === achievement.id) setState("published");
  }), [achievement.id]);

  const handlePublish = async () => {
    setState("publishing");
    setError(null);
    try {
      await publishAchievement(achievement.id, "");
    } catch (err) {
      setError(err.message);
      setState("idle");
    }
  };

  return (
    <div className="achievement-toast">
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
      <button type="button" className="achievement-toast-close" onClick={onClose} aria-label={`Cerrar el logro ${achievement.title}`}>✕</button>
    </div>
  );
}

// Toasts for achievements unlocked by any flow (solo, room, daily, recognition),
// announced with announceAchievements().
export default function AchievementToasts() {
  const [toasts, setToasts] = useState([]);
  const [announcement, setAnnouncement] = useState(""); // always-mounted live region text
  const timersRef = useRef(new Map());

  useEffect(() => {
    const timers = timersRef.current;
    const remove = (key) => {
      clearTimeout(timers.get(key));
      timers.delete(key);
      setToasts((prev) => prev.filter((t) => t.key !== key));
    };
    const unsubscribe = onAchievements((list) => {
      const added = list.map((a) => ({ ...a, key: `${a.id}-${a.code}` }));
      setToasts((prev) => [...prev.filter((t) => !added.some((a) => a.key === t.key)), ...added]);
      if (added.length) {
        setAnnouncement(added.map((a) => `¡Logro desbloqueado! ${a.title}. ${a.description}`).join(" "));
      }
      added.forEach((a) => {
        clearTimeout(timers.get(a.key));
        timers.set(a.key, setTimeout(() => remove(a.key), TOAST_MS));
      });
    });
    return () => {
      unsubscribe();
      timers.forEach(clearTimeout);
      timers.clear();
    };
  }, []);

  const close = (key) => {
    clearTimeout(timersRef.current.get(key));
    timersRef.current.delete(key);
    setToasts((prev) => prev.filter((t) => t.key !== key));
  };

  // The live region stays mounted so the first unlock is announced too; the
  // toasts themselves aren't live, so "Publicando..." isn't re-read.
  return (
    <>
      <p className="sr-only" role="status">{toasts.length > 0 ? announcement : ""}</p>
      {toasts.length > 0 && (
        <div className="achievement-toasts">
          {toasts.map((t) => (
            <AchievementToast key={t.key} achievement={t} onClose={() => close(t.key)} />
          ))}
        </div>
      )}
    </>
  );
}
