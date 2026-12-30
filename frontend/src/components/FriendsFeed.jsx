import { useState, useEffect, useCallback, useRef } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { getFeed, getPost } from "../utils/posts";
import PostCard from "./PostCard";

export default function FriendsFeed({ refreshKey }) {
  const [posts, setPosts] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  const [retryKey, setRetryKey] = useState(0);
  const [searchParams, setSearchParams] = useSearchParams();
  const focusId = Number(searchParams.get("post")) || null;
  const focusComments = searchParams.get("comments") === "1";
  const { key: locationKey } = useLocation();
  // The post a notification links to (#82): { post } or { error }.
  const [focus, setFocus] = useState(null);
  const focusRef = useRef(null);
  const headingRef = useRef(null); // where the focus lands after deleting a post
  // Closing the post also moves the feed back below the side on phones (Home's
  // .feed-first), so the heading is focused once that layout has been committed.
  const refocusHeadingRef = useRef(false);

  useEffect(() => {
    if (!focusId) return;
    let cancelled = false;
    getPost(focusId)
      .then((post) => !cancelled && setFocus({ id: focusId, key: locationKey, post }))
      .catch((err) => !cancelled && setFocus({ id: focusId, key: locationKey, error: err.message }));
    return () => {
      cancelled = true;
    };
  }, [focusId, locationKey]);

  useEffect(() => {
    if (!focus) return;
    focusRef.current?.scrollIntoView({ block: "start" });
    focusRef.current?.focus({ preventScroll: true });
  }, [focus]);

  useEffect(() => {
    if (!focusId && refocusHeadingRef.current) {
      refocusHeadingRef.current = false;
      headingRef.current?.focus();
      headingRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [focusId]);

  const closeFocus = () => {
    refocusHeadingRef.current = true;
    setFocus(null);
    setSearchParams({});
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    getFeed()
      .then((data) => {
        if (cancelled) return;
        setPosts(data.posts);
        setNextCursor(data.nextCursor);
        setError(null);
      })
      .catch((err) => !cancelled && setError(err.message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [refreshKey, retryKey]);

  const loadMore = async () => {
    setLoadingMore(true);
    setError(null);
    try {
      const data = await getFeed(nextCursor);
      setPosts((prev) => [...prev, ...data.posts.filter((p) => !prev.some((q) => q.id === p.id))]);
      setNextCursor(data.nextCursor);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoadingMore(false);
    }
  };

  const handleDeleted = useCallback((id) => setPosts((prev) => prev.filter((p) => p.id !== id)), []);

  return (
    <section className="home-feed">
      <h2 ref={headingRef} tabIndex={-1}>Tus amigos</h2>
      {focusId && focus?.id === focusId && focus.key === locationKey && (
        <div className="feed-focus" ref={focusRef} tabIndex={-1} role="group" aria-label="Publicación de tu notificación">
          <div className="feed-focus-head">
            <span>{focus.post ? "La publicación de tu notificación" : focus.error}</span>
            <button type="button" className="notif-more" onClick={closeFocus} aria-label="Cerrar la publicación de la notificación">Cerrar</button>
          </div>
          {focus.post && (
            <PostCard
              key={`${focus.post.id}-${focusComments}-${focus.key}`}
              post={focus.post}
              commentsOpen={focusComments}
              returnFocusRef={headingRef}
              onDeleted={(id) => {
                closeFocus();
                handleDeleted(id);
              }}
            />
          )}
        </div>
      )}
      <p role="status" className={loading ? "status loading" : "sr-only"}>
        {loading ? "Cargando publicaciones..." : ""}
      </p>
      <div role="alert">
        {!loading && error && (
          <>
            <p className="status error">{error}</p>
            {posts.length === 0 && (
              <button type="button" className="btn-save" onClick={() => setRetryKey((k) => k + 1)}>
                Reintentar
              </button>
            )}
          </>
        )}
      </div>
      {!loading && !error && posts.length === 0 && (
        <div className="feed-empty">
          <span className="feed-empty-icon" aria-hidden="true">🎧</span>
          <p>Todavía no hay publicaciones de tus amigos.</p>
          <Link to="/friends" className="btn-save">Buscar amigos</Link>
        </div>
      )}
      <div className="feed-list">
        {posts.map((post) => (
          <PostCard key={post.id} post={post} onDeleted={handleDeleted} returnFocusRef={headingRef} />
        ))}
      </div>
      {nextCursor && !loading && (
        <button className="btn-save feed-more" onClick={loadMore} disabled={loadingMore}>
          {loadingMore ? "Cargando..." : "Ver más"}
        </button>
      )}
    </section>
  );
}
