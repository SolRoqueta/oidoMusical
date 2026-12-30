import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { getAvatarEmoji } from "../utils/avatars";
import { deletePost, describeGameResult, formatPostDate, gameModeText, reportPost } from "../utils/posts";
import SongLinks from "./SongLinks";
import PostReactions from "./PostReactions";
import PostComments from "./PostComments";
import ReportButton from "./ReportButton";
import ConfirmDialog from "./ConfirmDialog";
import { createRoom } from "../utils/gameRooms";
import { dailySquares, dailyScoreText } from "../utils/daily";
import { formatWeekDay, pointsText } from "../utils/league";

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
      <SongLinks spotifyUrl={song.spotifyUrl} youtubeUrl={song.youtubeUrl} title={song.title} />
    </div>
  );
}

// Play a song post's song (#58): a solo round, or a room that invites the author.
// Hidden when Deezer had no match for the song (nothing to play).
function SongChallenge({ post, onError }) {
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  if (!post.payload.deezerId) return null;

  const handleChallenge = async () => {
    if (creating) return;
    setCreating(true);
    onError(null);
    try {
      const { roomId } = await createRoom([post.author.id], post.id);
      navigate(`/game/${roomId}`);
    } catch (err) {
      onError(err.message);
      setCreating(false);
    }
  };

  return (
    <div className="post-play">
      <Link to={`/game/solo?post=${post.id}`} className="btn-save post-play-btn"><span aria-hidden="true">🎵</span> Jugar esta canción</Link>
      {!post.isOwn && (
        <button
          className="btn-save post-play-btn"
          onClick={handleChallenge}
          // aria-disabled (not disabled) so the button keeps focus while the room is created.
          aria-disabled={creating ? "true" : undefined}
        >
          {creating ? "Creando sala..." : <><span aria-hidden="true">🎤</span> Retar a {post.author.username}</>}
        </button>
      )}
    </div>
  );
}

// A game result: solo (songs guessed, best streak) or a room game (place, points).
function GameBody({ result }) {
  const { headline, detail } = describeGameResult(result);
  return (
    <div className="post-song post-game">
      <span className="post-cover post-cover-empty" aria-hidden="true">{result.mode === "solo" ? "🎧" : "🎤"}</span>
      <div className="post-song-info">
        <span className="song-title">{headline}</span>
        {detail && <span className="song-artist">{detail}</span>}
      </div>
    </div>
  );
}

// A Desafío del día result. The server only includes the song once the viewer
// played that day (or the day is over), so it doesn't spoil it.
function DailyBody({ result }) {
  return (
    <div className="post-song post-game">
      <span className="post-cover post-cover-empty" aria-hidden="true">🎵</span>
      <div className="post-song-info">
        <span className="song-title">
          #{result.number} {dailySquares(result.marks)} ({dailyScoreText(result)})
        </span>
        {result.song ? (
          <span className="song-artist">{result.song.title} — {result.song.artist}</span>
        ) : (
          <Link to="/daily" className="song-artist">Jugá el desafío para ver la canción</Link>
        )}
      </div>
    </div>
  );
}

// An unlocked achievement (#84): what the server stored when it was published.
function BadgeBody({ badge }) {
  return (
    <div className="post-song post-game">
      <span className="post-cover post-cover-empty" aria-hidden="true">{badge.icon}</span>
      <div className="post-song-info">
        <span className="song-title">{badge.title}</span>
        {badge.description && <span className="song-artist">{badge.description}</span>}
      </div>
    </div>
  );
}

// A weekly league win (#85), published by the server when the week closes.
function LeagueBody({ result }) {
  return (
    <div className="post-song post-game">
      <span className="post-cover post-cover-empty" aria-hidden="true">🎶</span>
      <div className="post-song-info">
        <span className="song-title">Salió 1.º en su liga con {pointsText(result.points)}</span>
        <Link to="/league" className="song-artist">Semana del {formatWeekDay(result.weekStart)}</Link>
      </div>
    </div>
  );
}

// A tournament won (#81): what the server stored when it was published.
function TourneyBody({ result }) {
  return (
    <div className="post-song post-game">
      <span className="post-cover post-cover-empty" aria-hidden="true">🏆</span>
      <div className="post-song-info">
        <span className="song-title">Campeón de un torneo de {result.size} jugadores</span>
        {result.runnerUp && <span className="song-artist">Le ganó la final a {result.runnerUp}</span>}
      </div>
    </div>
  );
}

function actionText(post) {
  if (post.type === "song") return "tarareó";
  if (post.type === "game") return gameModeText(post.payload.mode);
  if (post.type === "daily") return "jugó el desafío del día";
  if (post.type === "badge") return "desbloqueó un logro";
  if (post.type === "league") return "ganó la liga semanal";
  if (post.type === "tourney") return "ganó un torneo";
  return "publicó";
}

// `returnFocusRef`: where the focus goes once the deleted card is gone.
export default function PostCard({ post, onDeleted, commentsOpen = false, returnFocusRef }) {
  const [deleting, setDeleting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState(null);

  const handleDelete = async () => {
    setDeleting(true);
    setError(null);
    try {
      await deletePost(post.id);
      onDeleted?.(post.id);
    } catch (err) {
      setError(err.message);
      setDeleting(false);
    }
    setConfirmingDelete(false);
  };

  return (
    <article className="post-card">
      <header className="post-header">
        <Link to={`/user/${post.author.id}`} className="post-author">
          <span className="post-avatar" aria-hidden="true">{getAvatarEmoji(post.author.avatar)}</span>
          <span className="post-username">{post.author.username}</span>
        </Link>
        <span className="post-action">
          {actionText(post)}
        </span>
        <time className="post-date" dateTime={post.createdAt}>{formatPostDate(post.createdAt)}</time>
        {post.isOwn && (
          <button
            className="post-delete"
            onClick={() => setConfirmingDelete(true)}
            disabled={deleting}
            title="Borrar publicación"
            aria-label="Borrar publicación"
          >
            <span aria-hidden="true">✕</span>
          </button>
        )}
      </header>
      {post.type === "song" && <SongBody song={post.payload} />}
      {post.type === "song" && <SongChallenge post={post} onError={setError} />}
      {post.type === "game" && <GameBody result={post.payload} />}
      {post.type === "daily" && <DailyBody result={post.payload} />}
      {post.type === "badge" && <BadgeBody badge={post.payload} />}
      {post.type === "league" && <LeagueBody result={post.payload} />}
      {post.type === "tourney" && <TourneyBody result={post.payload} />}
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
        defaultOpen={commentsOpen}
      />
      <p className={error ? "status error" : "sr-only"} role="alert">{error}</p>
      <ConfirmDialog
        open={confirmingDelete}
        title="¿Borrar esta publicación?"
        message="Tus amigos ya no la van a ver. No se puede deshacer."
        confirmLabel="Borrar"
        destructive
        busy={deleting}
        onConfirm={handleDelete}
        onCancel={() => setConfirmingDelete(false)}
        returnFocusRef={returnFocusRef}
      />
    </article>
  );
}
