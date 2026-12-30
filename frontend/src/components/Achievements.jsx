import { useState, useEffect, useRef, useCallback } from "react";
import { getAchievements, publishAchievement, onAchievementPublished, playStreakText } from "../utils/achievements";

// Play streak and achievements of a profile, shared by "Mi perfil" (`own`: can
// publish the unlocked ones) and the public profile. Locked ones show their progress.
export default function Achievements({ userId, own = false }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [publishing, setPublishing] = useState(null);
  const [focusId, setFocusId] = useState(null);
  const postedRef = useRef(null);
  const focusedRef = useRef(null);
  const activeRef = useRef(true);
  const headingRef = useRef(null);
  const retriedRef = useRef(false);

  const load = useCallback(() => {
    getAchievements(userId)
      .then((d) => {
        if (!activeRef.current) return;
        setError(null);
        setData(d);
      })
      .catch((err) => {
        if (!activeRef.current) return;
        retriedRef.current = false;
        setError(err.message);
      });
  }, [userId]);

  const handleRetry = () => {
    retriedRef.current = true;
    load();
  };

  useEffect(() => {
    if (!data || !retriedRef.current) return;
    retriedRef.current = false;
    headingRef.current?.focus();
  }, [data]);

  useEffect(() => {
    activeRef.current = true;
    load();
    return () => {
      activeRef.current = false;
    };
  }, [load]);

  useEffect(() => {
    if (focusId === null || focusedRef.current === focusId || !postedRef.current) return;
    focusedRef.current = focusId;
    postedRef.current.focus();
  }, [focusId, data]);

  useEffect(() => onAchievementPublished((id) => {
    setData((prev) => prev && {
      ...prev,
      achievements: prev.achievements.map((a) => (a.id === id ? { ...a, posted: true } : a)),
    });
  }), []);

  const handlePublish = async (item) => {
    if (publishing === item.id) return;
    setPublishing(item.id);
    setError(null);
    try {
      await publishAchievement(item.id, "");
      setFocusId(item.id);
    } catch (err) {
      setError(err.message);
    } finally {
      setPublishing(null);
    }
  };

  if (!data) {
    return (
      <div>
        <p className={error ? "auth-error" : "sr-only"} role="alert">{error || ""}</p>
        {error && <button type="button" className="btn-save" onClick={handleRetry}>Reintentar</button>}
      </div>
    );
  }

  const unlockedCount = data.achievements.filter((a) => a.unlocked).length;

  return (
    <section className="achievements">
      <div className="achievements-head">
        <h3 className="profile-extras-title" ref={headingRef} tabIndex={-1}>Logros ({unlockedCount}/{data.achievements.length})</h3>
        <span className="achievements-streak">🔥 {playStreakText(data.streak)}</span>
        {data.trophies > 0 && (
          <span className="achievements-streak tourney-trophies">
            🏆 {data.trophies === 1 ? "1 torneo ganado" : `${data.trophies} torneos ganados`}
          </span>
        )}
      </div>
      <ul className="achievements-grid">
        {data.achievements.map((a) => (
          <li
            key={a.code}
            className={`achievement${a.unlocked ? "" : " locked"}`}
            title={a.unlocked ? a.description : `${a.description} (bloqueado)`}
          >
            <span className="achievement-icon" aria-hidden="true">{a.icon}</span>
            <span className="achievement-title">{a.title}</span>
            <span className="achievement-desc">{a.description}</span>
            {!a.unlocked && a.progress && (
              <span className="achievement-progress">
                <span className="achievement-bar" aria-hidden="true">
                  <span style={{ width: `${(a.progress.current / a.progress.goal) * 100}%` }} />
                </span>
                <span className="achievement-count">{a.progress.current}/{a.progress.goal}</span>
              </span>
            )}
            {!a.unlocked && <span className="notif-sr">Bloqueado.</span>}
            {own && a.unlocked && !a.posted && (
              <button
                className="btn-save achievement-publish"
                onClick={() => handlePublish(a)}
                // aria-disabled (not disabled) so the button keeps focus while it publishes.
                aria-disabled={publishing === a.id ? "true" : undefined}
              >
                {publishing === a.id ? "Publicando..." : "Publicar"}
              </button>
            )}
            {own && a.unlocked && a.posted && (
              <span className="achievement-posted" ref={a.id === focusId ? postedRef : undefined} tabIndex={-1}>Publicado</span>
            )}
          </li>
        ))}
      </ul>
      <p className={error ? "auth-error" : "sr-only"} role="alert">{error || ""}</p>
    </section>
  );
}
