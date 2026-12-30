import { useState } from "react";
import { reactToPost } from "../utils/posts";

const REACTIONS = [
  { key: "heart", emoji: "❤️", label: "Me encanta" },
  { key: "fire", emoji: "🔥", label: "Fuego" },
  { key: "laugh", emoji: "😂", label: "Me hizo reír" },
  { key: "note", emoji: "🎵", label: "Temazo" },
];

export default function PostReactions({ postId, initial }) {
  const [reactions, setReactions] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const handleClick = async (key) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setReactions(await reactToPost(postId, key));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="post-reactions">
      {REACTIONS.map(({ key, emoji, label }) => {
        const count = reactions?.counts?.[key] || 0;
        const mine = reactions?.mine === key;
        return (
          <button
            key={key}
            className={`post-reaction ${mine ? "post-reaction-mine" : ""}`}
            onClick={() => handleClick(key)}
            // aria-disabled (not disabled) so the pressed button keeps focus while it saves.
            aria-disabled={busy ? "true" : undefined}
            title={mine ? `${label} (tocá para sacarla)` : label}
            aria-pressed={mine}
            aria-label={`${label}${count ? `, ${count}` : ""}`}
          >
            <span aria-hidden="true">{emoji}</span>
            {count > 0 && <span className="post-reaction-count">{count}</span>}
          </button>
        );
      })}
      <span className={error ? "status error post-reaction-error" : "sr-only"} role="alert">{error}</span>
    </div>
  );
}
