import { useState } from "react";
import { Link } from "react-router-dom";
import { getAvatarEmoji } from "../pages/Profile";
import { getComments, addComment, deleteComment, reportComment, formatPostDate, COMMENT_MAX_LENGTH } from "../utils/posts";
import ReportButton from "./ReportButton";

// Collapsed "Comentarios (n)" toggle; loads the thread the first time it opens.
export default function PostComments({ postId, initialCount }) {
  const [open, setOpen] = useState(false);
  const [comments, setComments] = useState(null);
  const [count, setCount] = useState(initialCount || 0);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);

  const [loadingComments, setLoadingComments] = useState(false);

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    // Guard against a second tap while the first load is still in flight
    if (next && comments === null && !loadingComments) {
      setLoadingComments(true);
      try {
        const data = await getComments(postId);
        setComments(data);
        setError(null);
      } catch (err) {
        setError(err.message);
      } finally {
        setLoadingComments(false);
      }
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!text.trim()) return;
    setSending(true);
    setError(null);
    try {
      const comment = await addComment(postId, text.trim());
      setComments((prev) => [...prev, comment]);
      setCount((c) => c + 1);
      setText("");
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
    }
  };

  const handleDelete = async (commentId) => {
    if (!window.confirm("¿Borrar este comentario?")) return;
    setError(null);
    try {
      await deleteComment(postId, commentId);
      setComments((prev) => prev.filter((c) => c.id !== commentId));
      setCount((c) => Math.max(0, c - 1));
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <div className="post-comments">
      <button className="post-comments-toggle" onClick={toggle} aria-expanded={open}>
        💬 {count > 0 ? `Comentarios (${count})` : "Comentar"}
      </button>
      {open && (
        <>
          {comments === null && !error && <p className="status loading">Cargando comentarios...</p>}
          {comments?.length > 0 && (
            <ul className="post-comment-list">
              {comments.map((c) => (
                <li key={c.id} className="post-comment-item">
                  <div className="post-comment-meta">
                    <Link to={`/user/${c.author.id}`} className="post-author">
                      <span className="post-comment-avatar">{getAvatarEmoji(c.author.avatar)}</span>
                      {c.author.username}
                    </Link>
                    <time className="post-date" dateTime={c.createdAt}>{formatPostDate(c.createdAt)}</time>
                    {c.canDelete && (
                      <button className="post-delete" onClick={() => handleDelete(c.id)} title="Borrar comentario" aria-label="Borrar comentario">
                        <span aria-hidden="true">✕</span>
                      </button>
                    )}
                  </div>
                  <p className="post-comment-body">{c.body}</p>
                  {!c.isOwn && (
                    <ReportButton what="comentario" onReport={(reason) => reportComment(postId, c.id, reason)} />
                  )}
                </li>
              ))}
            </ul>
          )}
          {comments !== null && (
            <form className="post-comment-form" onSubmit={handleSubmit}>
              <input
                className="post-comment-input"
                value={text}
                onChange={(e) => setText(e.target.value)}
                maxLength={COMMENT_MAX_LENGTH}
                placeholder="Escribí un comentario..."
                disabled={sending}
                aria-label="Comentario"
              />
              <button className="btn-save" type="submit" disabled={sending || !text.trim()}>
                {sending ? "..." : "Enviar"}
              </button>
            </form>
          )}
        </>
      )}
      {error && <p className="status error" role="alert">{error}</p>}
    </div>
  );
}
