import { useState } from "react";
import { Link } from "react-router-dom";
import { getAvatarEmoji } from "../pages/Profile";
import { deletePost, formatPostDate, reportPost } from "../utils/posts";
import SongLinks from "./SongLinks";
import PostReactions from "./PostReactions";
import PostComments from "./PostComments";
import ReportButton from "./ReportButton";

function SongBody({ song }) {
  return (
    <div className="post-song">
      {song.cover ? (
        <img className="post-cover" src={song.cover} alt="" loading="lazy" />
      ) : (
        <span className="post-cover post-cover-empty" aria-hidden="true">🎵</span>
      )}
      <div className="post-song-info">
        <span className="song-title">{song.title}</span>
        <span className="song-artist">{song.artist}</span>
      </div>
      <SongLinks spotifyUrl={song.spotifyUrl} youtubeUrl={song.youtubeUrl} />
    </div>
  );
}

export default function PostCard({ post, onDeleted }) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState(null);

  const handleDelete = async () => {
    if (!window.confirm("¿Borrar esta publicación?")) return;
    setDeleting(true);
    setError(null);
    try {
      await deletePost(post.id);
      onDeleted?.(post.id);
    } catch (err) {
      setError(err.message);
      setDeleting(false);
    }
  };

  return (
    <article className="post-card">
      <header className="post-header">
        <Link to={`/user/${post.author.id}`} className="post-author">
          <span className="post-avatar">{getAvatarEmoji(post.author.avatar)}</span>
          <span className="post-username">{post.author.username}</span>
        </Link>
        <span className="post-action">
          {post.type === "song" ? "tarareó" : "publicó"}
        </span>
        <time className="post-date" dateTime={post.createdAt}>{formatPostDate(post.createdAt)}</time>
        {post.isOwn && (
          <button className="post-delete" onClick={handleDelete} disabled={deleting} title="Borrar publicación">
            ✕
          </button>
        )}
      </header>
      {post.type === "song" && <SongBody song={post.payload} />}
      {post.comment && <p className="post-comment">{post.comment}</p>}
      <div className="post-footer">
        <PostReactions
          key={JSON.stringify(post.reactions)}
          postId={post.id}
          initial={post.reactions}
        />
        {!post.isOwn && <ReportButton onReport={(reason) => reportPost(post.id, reason)} />}
      </div>
      <PostComments
        key={`${post.id}-${post.commentCount}`}
        postId={post.id}
        initialCount={post.commentCount}
      />
      {error && <p className="status error">{error}</p>}
    </article>
  );
}
