import { useEffect, useId, useRef, useState } from "react";
import { POST_COMMENT_MAX_LENGTH } from "../utils/posts";

// Asks whether to post something to the friends feed, with an optional comment
// (moderated by the backend). `onPublish(comment)` does the request; `onDone(published)`
// runs when it's done or the user says no.
export default function PublishPrompt({ question, placeholder, onPublish, onDone }) {
  const [composing, setComposing] = useState(false);
  const [comment, setComment] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState(null);
  const commentId = useId();
  const commentRef = useRef(null);

  useEffect(() => {
    if (composing) commentRef.current?.focus();
  }, [composing]);

  const handlePublish = async () => {
    if (publishing) return; // aria-disabled, not disabled: it keeps the focus if it fails
    setPublishing(true);
    setError(null);
    try {
      await onPublish(comment.trim());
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
        <p className="publish-question">{question}</p>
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
        ref={commentRef}
        className="publish-comment"
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        maxLength={POST_COMMENT_MAX_LENGTH}
        rows={2}
        placeholder={placeholder}
        disabled={publishing}
      />
      <span className="publish-counter">{comment.length}/{POST_COMMENT_MAX_LENGTH}</span>
      <p className={error ? "status error" : "sr-only"} role="alert">{error || ""}</p>
      <div className="publish-actions">
        <button className="btn-save" onClick={handlePublish} aria-disabled={publishing ? "true" : undefined}>
          {publishing ? "Publicando..." : "Publicar"}
        </button>
        <button className="btn-publish-cancel" onClick={() => onDone(false)} disabled={publishing}>
          Cancelar
        </button>
      </div>
    </div>
  );
}
