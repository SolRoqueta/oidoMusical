import { useState, useEffect } from "react";
import { getAchievements, publishAchievement, onAchievementPublished, playStreakText } from "../utils/achievements";

// Play streak and achievements of a profile, shared by "Mi perfil" (`own`: can
// publish the unlocked ones) and the public profile. Locked ones show their progress.
export default function Achievements({ userId, own = false }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [publishing, setPublishing] = useState(null);

  useEffect(() => {
    let active = true;
    getAchievements(userId)
      .then((d) => active && setData(d))
      .catch((err) => active && setError(err.message));
    return () => {
      active = false;
    };
  }, [userId]);

  useEffect(() => onAchievementPublished((id) => {
    setData((prev) => prev && {
      ...prev,
      achievements: prev.achievements.map((a) => (a.id === id ? { ...a, posted: true } : a)),
    });
  }), []);

  const handlePublish = async (item) => {
    setPublishing(item.id);
    setError(null);
    try {
      await publishAchievement(item.id, "");
    } catch (err) {
      setError(err.message);
    } finally {
      setPublishing(null);
    }
  };

  if (!data) {
    return error ? <p className="auth-error">{error}</p> : null;
  }

  const unlockedCount = data.achievements.filter((a) => a.unlocked).length;

  return (
    <section className="achievements">
      <div className="achievements-head">
        <h3 className="profile-extras-title">Logros ({unlockedCount}/{data.achievements.length})</h3>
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
              <button className="btn-save achievement-publish" onClick={() => handlePublish(a)} disabled={publishing === a.id}>
                {publishing === a.id ? "Publicando..." : "Publicar"}
              </button>
            )}
            {own && a.unlocked && a.posted && <span className="achievement-posted">Publicado</span>}
          </li>
        ))}
      </ul>
      {error && <p className="auth-error">{error}</p>}
    </section>
  );
}
