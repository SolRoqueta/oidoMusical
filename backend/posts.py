"""Posts that friends see in their feed: songs the user hummed and game results.

A post has a type and a JSON payload, built server-side by the type's builder in
POST_TYPES, never taken from the request:
- "song": copied from the user's own search_log row, so a post can only show a song
  that ACRCloud recognized for that user (and its links can't point anywhere else).
- "game" (#54): copied from the user's own game_results row, which the game server
  recorded when the game ended, so nobody can post a made-up score.
- "daily" (#78): the user's own Desafío del día result (daily.py), without the song:
  it's added per viewer, once they played that day or the day is over.
- "badge" (#84): one of the user's own unlocked achievements (achievements.py), at
  most once each. Not "achievement": posts.type is a VARCHAR(10).
- "tourney" (#81): a tournament the user won (tournaments.py), at most once each.
- "league" (#85): {weekStart, points}, published by league.py when the user wins their
  weekly league. Not in POST_TYPES: users can't create it.

Visibility: the author and their accepted friends. can_view_post() is the single
place that rule lives, for the feed and for anything attached to a post.
"""

import json
import asyncio
import logging
from datetime import datetime

import httpx
from fastapi import APIRouter, HTTPException, Depends, Query
from pydantic import BaseModel

from auth import get_current_user
from database import get_connection
from moderation import ensure_clean
import game_results
from notifications import notify_reaction

router = APIRouter(prefix="/posts", tags=["posts"])
logger = logging.getLogger("oido.posts")

COMMENT_MAX_LENGTH = 280
FEED_DEFAULT_LIMIT = 20
FEED_MAX_LIMIT = 50
# A song can be posted while its recognition is recent; a game result, while the game is.
SONG_POST_WINDOW_HOURS = 24
GAME_POST_WINDOW_HOURS = 24
DEEZER_SEARCH_URL = "https://api.deezer.com/search/track"
DEEZER_TIMEOUT = 5


class SongRef(BaseModel):
    title: str
    artist: str


class CreatePostBody(BaseModel):
    type: str
    song: SongRef | None = None
    resultId: int | None = None
    comment: str | None = None


class ReactionBody(BaseModel):
    reaction: str


# Stored keys -> emoji shown by the frontend (❤️ 🔥 😂 🎵). One reaction per user per post.
REACTIONS = ("heart", "fire", "laugh", "note")


# Posts and comments with this many pending reports are hidden until an admin reviews them.
AUTO_HIDE_REPORTS = 3


def hidden_ids_sql(target_type: str) -> str:
    """Subquery with the ids of auto-hidden items of a type ('post' or 'comment')."""
    return (
        f"SELECT target_id FROM reports WHERE target_type = '{target_type}' AND status = 'pending'"
        f" GROUP BY target_id HAVING COUNT(*) >= {AUTO_HIDE_REPORTS}"
    )


# Accepted friends of a user, as a subquery with two %s for the user id.
FRIEND_IDS_SQL = (
    "SELECT CASE WHEN sender_id = %s THEN receiver_id ELSE sender_id END"
    " FROM friendships WHERE (sender_id = %s OR receiver_id = %s) AND status = 'accepted'"
)


def _normalize_comment(value: str | None) -> str | None:
    comment = (value or "").strip()
    if not comment:
        return None
    if len(comment) > COMMENT_MAX_LENGTH:
        raise HTTPException(status_code=400, detail=f"El comentario no puede superar los {COMMENT_MAX_LENGTH} caracteres")
    ensure_clean(comment, "comment")
    return comment


async def _deezer_search(client: httpx.AsyncClient, query: str, limit: int) -> list[dict]:
    resp = await client.get(DEEZER_SEARCH_URL, params={"q": query, "limit": limit})
    resp.raise_for_status()
    return resp.json().get("data") or []


def _plain_query(title: str, artist: str) -> str:
    """'<first artist> <title>' without "(feat. X)", "- Remix" and similar notes, for Deezer's plain search."""
    from game import _ARTIST_SPLIT_RE, _DASH_SUFFIX_RE, _FEAT_RE, _PAREN_RE

    first_artist = _ARTIST_SPLIT_RE.split(artist or "")[0].strip() or (artist or "").strip()
    base_title = _FEAT_RE.sub("", _DASH_SUFFIX_RE.sub("", _PAREN_RE.sub("", title or ""))).strip() or (title or "").strip()
    return f"{first_artist} {base_title}".strip()


def _matching_track(tracks: list[dict], title: str, artist: str) -> dict | None:
    from game import _same_song

    candidates = [
        (track, {"title": track.get("title") or "", "artist": (track.get("artist") or {}).get("name") or ""})
        for track in tracks
    ]
    song = {"title": title, "artist": artist}
    for track, candidate in candidates:
        if _same_song(song, candidate):
            return track
    # Deezer spells "Ke$ha" as "Kesha", and _normalize turns "$" into a word break.
    if "$" in title + artist:
        song = {key: value.replace("$", "s") for key, value in song.items()}
        for track, candidate in candidates:
            if _same_song(song, {key: value.replace("$", "s") for key, value in candidate.items()}):
                return track
    return None


async def deezer_lookup(title: str, artist: str) -> dict | None:
    """Deezer id and cover for a recognized song: {} when Deezer has no such track, None when the lookup failed.

    The exact artist/track search often misses (and never matches ACRCloud's "Song (feat. X)" / "A, B"),
    so it falls back to a plain search and keeps the first result that is the same song.
    """
    try:
        async with httpx.AsyncClient(timeout=DEEZER_TIMEOUT) as client:
            tracks = await _deezer_search(client, f'artist:"{artist}" track:"{title}"', 1)
            if not tracks:
                found = _matching_track(await _deezer_search(client, _plain_query(title, artist), 25), title, artist)
                tracks = [found] if found else []
    except Exception as e:
        logger.info("Deezer lookup failed: %s", e)
        return None
    if not tracks:
        return {}
    album = tracks[0].get("album") or {}
    return {"deezerId": tracks[0].get("id"), "cover": album.get("cover_medium") or album.get("cover") or ""}


async def deezer_match(title: str, artist: str) -> dict:
    """Best-effort Deezer id and cover for a recognized song ({} when not found or on failure)."""
    return await deezer_lookup(title, artist) or {}


async def _song_payload(cursor, user_id: int, song: SongRef | None) -> dict:
    if song is None:
        raise HTTPException(status_code=400, detail="Falta la canción")
    cursor.execute(
        "SELECT title, artist, album, spotify_url, youtube_url FROM search_log"
        " WHERE user_id = %s AND title = %s AND artist = %s"
        " AND created_at >= NOW() - INTERVAL %s HOUR ORDER BY id DESC LIMIT 1",
        (user_id, song.title, song.artist, SONG_POST_WINDOW_HOURS),
    )
    row = cursor.fetchone()
    if not row:
        raise HTTPException(status_code=400, detail="Solo podés publicar canciones que tarareaste hace poco")
    payload = {
        "title": row["title"],
        "artist": row["artist"],
        "album": row["album"] or "",
        "spotifyUrl": row["spotify_url"] or "",
        "youtubeUrl": row["youtube_url"] or "",
        "deezerId": None,
        "cover": "",
    }
    payload.update(await deezer_match(row["title"], row["artist"]))
    return payload


async def _game_payload(cursor, user_id: int, result_id: int | None) -> dict:
    """The user's own recent game result, marked as posted (in the same transaction as
    the post, so two requests can't publish it twice)."""
    if result_id is None:
        raise HTTPException(status_code=400, detail="Falta el resultado de la partida")
    cursor.execute(
        "UPDATE game_results SET posted = 1 WHERE id = %s AND user_id = %s AND posted = 0"
        " AND created_at >= NOW() - INTERVAL %s HOUR",
        (result_id, user_id, GAME_POST_WINDOW_HOURS),
    )
    if cursor.rowcount != 1:
        raise HTTPException(status_code=400, detail="Ese resultado no se puede publicar (ya lo publicaste o es viejo)")
    cursor.execute("SELECT * FROM game_results WHERE id = %s", (result_id,))
    return game_results.result_info(cursor.fetchone())


async def _daily_payload(cursor, user_id: int, result_id: int | None) -> dict:
    from daily import daily_post_payload

    return daily_post_payload(cursor, user_id, result_id)


async def _badge_payload(cursor, user_id: int, achievement_id: int | None) -> dict:
    from achievements import achievement_post_payload

    return achievement_post_payload(cursor, user_id, achievement_id)


async def _tourney_payload(cursor, user_id: int, tournament_id: int | None) -> dict:
    from tournaments import tournament_post_payload

    return tournament_post_payload(cursor, user_id, tournament_id)


def _attach_daily_songs(cursor, posts: list[dict], viewer_id: int) -> list[dict]:
    from daily import attach_daily_songs

    return attach_daily_songs(cursor, posts, viewer_id)


# type -> async builder(cursor, user_id, body) returning the payload to store.
POST_TYPES = {
    "song": lambda cursor, user_id, body: _song_payload(cursor, user_id, body.song),
    "game": lambda cursor, user_id, body: _game_payload(cursor, user_id, body.resultId),
    "daily": lambda cursor, user_id, body: _daily_payload(cursor, user_id, body.resultId),
    "badge": lambda cursor, user_id, body: _badge_payload(cursor, user_id, body.resultId),
    "tourney": lambda cursor, user_id, body: _tourney_payload(cursor, user_id, body.resultId),
}


def parse_json_object(value) -> dict:
    if isinstance(value, (bytes, bytearray)):
        value = value.decode("utf-8")
    if isinstance(value, str):
        value = json.loads(value)
    return value if isinstance(value, dict) else {}


def serialize_post(row: dict, viewer_id: int) -> dict:
    """Post row (joined with users as username/avatar) -> API shape."""
    return {
        "id": row["id"],
        "type": row["type"],
        "author": {"id": row["user_id"], "username": row["username"], "avatar": row.get("avatar") or "default"},
        "payload": parse_json_object(row["payload"]),
        "comment": row["comment"] or "",
        "createdAt": row["created_at"].isoformat() if row["created_at"] else None,
        "isOwn": row["user_id"] == viewer_id,
    }


def attach_reactions(cursor, posts: list[dict], viewer_id: int) -> list[dict]:
    """Add {"reactions": {"counts": {key: n}, "mine": key | None}} to serialized posts."""
    for post in posts:
        post["reactions"] = {"counts": {key: 0 for key in REACTIONS}, "mine": None}
    if not posts:
        return posts
    by_id = {post["id"]: post for post in posts}
    placeholders = ",".join(["%s"] * len(by_id))
    cursor.execute(
        f"SELECT post_id, reaction, COUNT(*) AS n, MAX(user_id = %s) AS mine FROM post_reactions"
        f" WHERE post_id IN ({placeholders}) GROUP BY post_id, reaction",
        [viewer_id, *by_id],
    )
    for row in cursor.fetchall():
        reactions = by_id[row["post_id"]]["reactions"]
        if row["reaction"] in reactions["counts"]:
            reactions["counts"][row["reaction"]] = row["n"]
            if row["mine"]:
                reactions["mine"] = row["reaction"]
    return posts


def attach_comment_counts(cursor, posts: list[dict]) -> list[dict]:
    """Add "commentCount" to serialized posts (comments are loaded on demand)."""
    for post in posts:
        post["commentCount"] = 0
    if not posts:
        return posts
    by_id = {post["id"]: post for post in posts}
    placeholders = ",".join(["%s"] * len(by_id))
    cursor.execute(
        f"SELECT post_id, COUNT(*) AS n FROM post_comments WHERE post_id IN ({placeholders})"
        f" AND id NOT IN ({hidden_ids_sql('comment')}) GROUP BY post_id",
        list(by_id),
    )
    for row in cursor.fetchall():
        by_id[row["post_id"]]["commentCount"] = row["n"]
    return posts


def can_view_post(cursor, viewer_id: int, post_id: int) -> dict | None:
    """The post row when the viewer is its author or an accepted friend of the author,
    and it isn't hidden by reports.

    `cursor` must be a dictionary cursor. Returns None both when the post doesn't exist
    and when it can't be seen, so callers answer 404 and don't reveal which.
    """
    cursor.execute(
        "SELECT p.id, p.user_id, p.type FROM posts p WHERE p.id = %s"
        f" AND (p.user_id = %s OR p.user_id IN ({FRIEND_IDS_SQL}))"
        f" AND p.id NOT IN ({hidden_ids_sql('post')})",
        (post_id, viewer_id, viewer_id, viewer_id, viewer_id),
    )
    return cursor.fetchone()


def _parse_cursor(value: str) -> tuple[datetime, int]:
    try:
        stamp, _, post_id = value.rpartition("_")
        return datetime.fromisoformat(stamp), int(post_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="Cursor inválido")


@router.post("")
async def create_post(body: CreatePostBody, user: dict = Depends(get_current_user)):
    builder = POST_TYPES.get(body.type)
    if builder is None:
        raise HTTPException(status_code=400, detail="Tipo de publicación inválido")
    comment = await asyncio.to_thread(_normalize_comment, body.comment)

    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        payload = await builder(cursor, user["id"], body)
        cursor.execute(
            "INSERT INTO posts (user_id, type, payload, comment) VALUES (%s, %s, %s, %s)",
            (user["id"], body.type, json.dumps(payload, ensure_ascii=False), comment),
        )
        conn.commit()
        cursor.execute(
            "SELECT p.*, u.username, u.avatar FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = %s",
            (cursor.lastrowid,),
        )
        post = attach_reactions(cursor, [serialize_post(cursor.fetchone(), user["id"])], user["id"])[0]
        _attach_daily_songs(cursor, [post], user["id"])
        post["commentCount"] = 0
        return post
    finally:
        cursor.close()
        conn.close()


@router.delete("/{post_id}")
def delete_post(post_id: int, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT user_id FROM posts WHERE id = %s", (post_id,))
        post = cursor.fetchone()
        if not post:
            raise HTTPException(status_code=404, detail="Publicación no encontrada")
        if post["user_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Solo podés borrar tus publicaciones")
        cursor.execute("DELETE FROM posts WHERE id = %s", (post_id,))
        conn.commit()
        return {"message": "Publicación borrada"}
    finally:
        cursor.close()
        conn.close()


@router.get("/feed")
def get_feed(
    cursor_param: str | None = Query(None, alias="cursor"),
    limit: int = Query(FEED_DEFAULT_LIMIT, ge=1, le=FEED_MAX_LIMIT),
    user: dict = Depends(get_current_user),
):
    """Posts by the user and their accepted friends, newest first.

    Pass the previous page's nextCursor as ?cursor= to get the next page
    (keyset pagination, so new posts don't shift pages).
    """
    where = [
        f"(p.user_id = %s OR p.user_id IN ({FRIEND_IDS_SQL}))",
        f"p.id NOT IN ({hidden_ids_sql('post')})",
    ]
    params: list = [user["id"]] * 4
    if cursor_param:
        stamp, last_id = _parse_cursor(cursor_param)
        where.append("(p.created_at < %s OR (p.created_at = %s AND p.id < %s))")
        params += [stamp, stamp, last_id]

    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "SELECT p.*, u.username, u.avatar FROM posts p JOIN users u ON u.id = p.user_id"
            f" WHERE {' AND '.join(where)} ORDER BY p.created_at DESC, p.id DESC LIMIT %s",
            params + [limit + 1],
        )
        rows = cursor.fetchall()
        has_more = len(rows) > limit
        rows = rows[:limit]
        next_cursor = None
        if has_more:
            last = rows[-1]
            next_cursor = f"{last['created_at'].isoformat()}_{last['id']}"
        posts = attach_reactions(cursor, [serialize_post(r, user["id"]) for r in rows], user["id"])
        attach_comment_counts(cursor, posts)
        _attach_daily_songs(cursor, posts, user["id"])
        return {"posts": posts, "nextCursor": next_cursor}
    finally:
        cursor.close()
        conn.close()


@router.put("/{post_id}/reaction")
def react_to_post(post_id: int, body: ReactionBody, user: dict = Depends(get_current_user)):
    """Toggle a reaction: the same one again removes it, another one replaces it."""
    if body.reaction not in REACTIONS:
        raise HTTPException(status_code=400, detail="Reacción inválida")
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        post = can_view_post(cursor, user["id"], post_id)
        if not post:
            raise HTTPException(status_code=404, detail="Publicación no encontrada")
        cursor.execute(
            "SELECT reaction FROM post_reactions WHERE post_id = %s AND user_id = %s",
            (post_id, user["id"]),
        )
        current = cursor.fetchone()
        if current and current["reaction"] == body.reaction:
            cursor.execute("DELETE FROM post_reactions WHERE post_id = %s AND user_id = %s", (post_id, user["id"]))
        else:
            # Only a first reaction notifies: switching or toggling it shouldn't ping again.
            # Before the INSERT: notify_reaction locks the post, and taking that lock after
            # the INSERT's foreign-key share lock would let two reactions deadlock.
            if not current:
                notify_reaction(cursor, post["user_id"], post_id, user["id"], body.reaction)
            cursor.execute(
                "INSERT INTO post_reactions (post_id, user_id, reaction) VALUES (%s, %s, %s)"
                " ON DUPLICATE KEY UPDATE reaction = VALUES(reaction)",
                (post_id, user["id"], body.reaction),
            )
        conn.commit()
        post = attach_reactions(cursor, [{"id": post_id}], user["id"])[0]
        return post["reactions"]
    finally:
        cursor.close()
        conn.close()


# Declared after /feed so "feed" isn't taken for a post id.
@router.get("/{post_id}")
def get_post(post_id: int, user: dict = Depends(get_current_user)):
    """One post, for links such as a notification's (404 if it's gone or can't be seen)."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        if not can_view_post(cursor, user["id"], post_id):
            raise HTTPException(status_code=404, detail="Publicación no encontrada")
        cursor.execute(
            "SELECT p.*, u.username, u.avatar FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = %s",
            (post_id,),
        )
        posts = attach_reactions(cursor, [serialize_post(cursor.fetchone(), user["id"])], user["id"])
        return attach_comment_counts(cursor, posts)[0]
    finally:
        cursor.close()
        conn.close()
