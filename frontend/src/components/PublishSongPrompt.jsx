import { useId, useState } from "react";
import { publishSong, POST_COMMENT_MAX_LENGTH } from "../utils/posts";

// Shown under a recognized song once the user picks it: offers to post it to the
// friends feed, with an optional comment (moderated by the backend).
export default function PublishSongPrompt({ song, onDone }) {
  const [composing, setComposing] = useState(false);
  const [comment, setComment] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState(null);
  const commentId = useId();

  const handlePublish = async () => {
    setPublishing(true);
    setError(null);
    try {
      await publishSong(song, comment.trim());
      onDone(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setPublishing(false);
    }
  };

  if (!composing) {
    return (
      <div className="publish-prompt">
        <p className="publish-question">¿Querés publicarla para que la vean tus amigos?</p>
        <div className="publish-actions">
          <button className="btn-save" onClick={() => setComposing(true)}>Sí, publicar</button>
          <button className="btn-publish-cancel" onClick={() => onDone(false)}>No, gracias</button>
        </div>
      </div>
    );
  }

  return (
    <div className="publish-prompt">
      <label className="publish-question" htmlFor={commentId}>Comentario (opcional)</label>
      <textarea
        id={commentId}
        className="publish-comment"
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        maxLength={POST_COMMENT_MAX_LENGTH}
        rows={2}
        placeholder="¿Qué te pareció?"
        disabled={publishing}
      />
      <span className="publish-counter">{comment.length}/{POST_COMMENT_MAX_LENGTH}</span>
      {error && <p className="status error">{error}</p>}
      <div className="publish-actions">
        <button className="btn-save" onClick={handlePublish} disabled={publishing}>
          {publishing ? "Publicando..." : "Publicar"}
        </button>
        <button className="btn-publish-cancel" onClick={() => onDone(false)} disabled={publishing}>
          Cancelar
        </button>
      </div>
    </div>
  );
}
