import { useState, useEffect, useRef, useCallback } from "react";
import { Link } from "react-router-dom";
import { getAvatarEmoji } from "../utils/avatars";
import { getComments, addComment, deleteComment, reportComment, formatPostDate, COMMENT_MAX_LENGTH } from "../utils/posts";
import ReportButton from "./ReportButton";
import ConfirmDialog from "./ConfirmDialog";

// Collapsed "Comentarios (n)" toggle; loads the thread the first time it opens.
// `defaultOpen` starts it open (a comment notification, #82).
export default function PostComments({ postId, initialCount, defaultOpen = false }) {
  const [open, setOpen] = useState(defaultOpen);
  const [comments, setComments] = useState(null);
  const [count, setCount] = useState(initialCount || 0);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const [commentToDelete, setCommentToDelete] = useState(null); // id being confirmed
  const [deleting, setDeleting] = useState(false);
  const [status, setStatus] = useState("");
  // Loading the thread failed: kept apart from send/delete errors so it gets a Reintentar.
  const [loadError, setLoadError] = useState(null);
  const [retrying, setRetrying] = useState(false);
  const listRef = useRef(null);
  const focusOnLoad = useRef(false); // set by Reintentar: its button is gone once the thread loads
  const toggleRef = useRef(null); // the deleted comment's button is gone: focus lands here
  const inputRef = useRef(null);
  const refocusInput = useRef(false); // the input is disabled while sending, so it loses focus

  useEffect(() => {
    if (sending || !refocusInput.current) return;
    refocusInput.current = false;
    inputRef.current?.focus();
  }, [sending]);

  // The error stays visible until a load succeeds.
  const loadComments = useCallback(async () => {
    try {
      const data = await getComments(postId);
      setComments(data);
      setLoadError(null);
    } catch (err) {
      focusOnLoad.current = false;
      setLoadError(err.message || "No pudimos cargar los comentarios.");
    } finally {
      setRetrying(false);
    }
  }, [postId]);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && comments === null && !loadError) loadComments();
  };

  const retryLoad = () => {
    if (retrying) return;
    focusOnLoad.current = true;
    setRetrying(true);
    loadComments();
  };

  // After a successful retry: focus the thread, or the input when it has no comments.
  useEffect(() => {
    if (comments === null || !focusOnLoad.current) return;
    focusOnLoad.current = false;
    (listRef.current || inputRef.current)?.focus();
  }, [comments]);

  useEffect(() => {
    if (!defaultOpen) return;
    let cancelled = false;
    getComments(postId)
      .then((data) => !cancelled && setComments(data))
      .catch((err) => !cancelled && setLoadError(err.message || "No pudimos cargar los comentarios."));
    return () => {
      cancelled = true;
    };
  }, [defaultOpen, postId]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!text.trim()) return;
    setSending(true);
    setError(null);
    setStatus("");
    refocusInput.current = true;
    try {
      const comment = await addComment(postId, text.trim());
      setComments((prev) => [...prev, comment]);
      setCount((c) => c + 1);
      setText("");
      setStatus("Comentario publicado");
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
    }
  };

  const handleDelete = async () => {
    const commentId = commentToDelete;
    setDeleting(true);
    setError(null);
    setStatus("");
    try {
      await deleteComment(postId, commentId);
      setComments((prev) => prev.filter((c) => c.id !== commentId));
      setCount((c) => Math.max(0, c - 1));
      setStatus("Comentario borrado");
    } catch (err) {
      setError(err.message);
    } finally {
      setDeleting(false);
      setCommentToDelete(null);
    }
  };

  return (
    <div className="post-comments">
      <button ref={toggleRef} className="post-comments-toggle" onClick={toggle} aria-expanded={open}>
        <span aria-hidden="true">💬</span> {count > 0 ? `Comentarios (${count})` : "Comentar"}
      </button>
      {open && (
        <>
          {comments === null && !loadError && <p className="status loading">Cargando comentarios...</p>}
          {comments === null && loadError && (
            <div>
              {/* Announced by the always-mounted alert region below. */}
              <p className="status error">{loadError}</p>
              <button
                type="button"
                className="btn-save"
                onClick={retryLoad}
                aria-disabled={retrying ? "true" : undefined}
              >
                {retrying ? "Reintentando…" : "Reintentar"}
              </button>
            </div>
          )}
          {comments?.length > 0 && (
            <ul className="post-comment-list" ref={listRef} tabIndex={-1} aria-label="Comentarios">
              {comments.map((c) => (
                <li key={c.id} className="post-comment-item">
                  <div className="post-comment-meta">
                    <Link to={`/user/${c.author.id}`} className="post-author">
                      <span className="post-comment-avatar" aria-hidden="true">{getAvatarEmoji(c.author.avatar)}</span>
                      {c.author.username}
                    </Link>
                    <time className="post-date" dateTime={c.createdAt}>{formatPostDate(c.createdAt)}</time>
                    {c.canDelete && (
                      <button
                        className="post-delete"
                        onClick={() => setCommentToDelete(c.id)}
                        title="Borrar comentario"
                        aria-label="Borrar comentario"
                      >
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
                ref={inputRef}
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
      <p className={error ? "status error" : "sr-only"} role="alert">{error}</p>
      <p className="sr-only" role="status">{status}</p>
      {/* Emptied while retrying so a retry that fails the same way is announced again. */}
      <p className="sr-only" role="alert">{open && comments === null && !retrying ? loadError : null}</p>
      <ConfirmDialog
        open={commentToDelete !== null}
        title="¿Borrar este comentario?"
        message="No se puede deshacer."
        confirmLabel="Borrar"
        destructive
        busy={deleting}
        onConfirm={handleDelete}
        onCancel={() => setCommentToDelete(null)}
        returnFocusRef={toggleRef}
      />
    </div>
  );
}
