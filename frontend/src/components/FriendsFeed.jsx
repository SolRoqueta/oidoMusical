import { useState, useEffect, useCallback } from "react";
import { Link } from "react-router-dom";
import { getFeed } from "../utils/posts";
import PostCard from "./PostCard";
import EmptyState, { HeadphonesIcon } from "./EmptyState";

export default function FriendsFeed({ refreshKey }) {
  const [posts, setPosts] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(null);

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
  }, [refreshKey]);

  const loadMore = async () => {
    setLoadingMore(true);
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
      <h2>Tus amigos</h2>
      {loading && <p className="status loading">Cargando publicaciones...</p>}
      {!loading && error && <p className="status error">{error}</p>}
      {!loading && !error && posts.length === 0 && (
        <EmptyState
          icon={<HeadphonesIcon />}
          title="Tus amigos todavía no publicaron nada"
          action={<Link to="/friends" className="btn-save">Buscar amigos</Link>}
        >
          Acá aparecen las canciones que descubren tus amigos. Sumá a alguien y, cuando
          reconozcas una canción, publicala para que la vean.
        </EmptyState>
      )}
      <div className="feed-list">
        {posts.map((post) => (
          <PostCard key={post.id} post={post} onDeleted={handleDeleted} />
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
