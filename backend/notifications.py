"""In-app notifications (the navbar bell, #82).

Other modules call notify() with their own cursor, inside the transaction that
does the action, so a notification is stored only when the action is. The
payload keeps ids only (actorId, postId, ...): names are read when listing, and
items whose post, comment or room is gone are flagged "gone" instead of linking
to something that no longer exists.

Types and payloads:
- friend_request   {actorId, friendshipId}
- friend_accepted  {actorId}
- post_reaction    {postId, actorIds, reaction}  coalesced: one unread per post
- post_comment     {postId, commentId, actorId}
- song_challenge   {roomId, postId, actorId}     the author of the challenged post
- room_invite      {roomId, actorId}
- report_resolved  {targetType, outcome}         outcome: "removed" | "dismissed"
- achievement      {achievementId, code, label}  label: a genre's name (see achievements.py)
- league_win       {weekStart, points}           won their weekly league (league.py)
- tournament_invite {tournamentId, actorId}      invited to a tournament (tournaments.py)
- tournament_match  {tournamentId, matchId, actorId}  "te toca jugar": the actor is the rival
- tournament_result {tournamentId, matchId, won, reason, actorId?}  a match (not the final) ended
- tournament_won    {tournamentId}               won the tournament
- tournament_end    {tournamentId, actorId?}     the tournament ended: the actor is the champion
- tournament_cancel {tournamentId, actorId}      the creator cancelled it before it started
"""

import json
import logging

from fastapi import APIRouter, HTTPException, Depends, Query

from auth import get_current_user
from database import get_connection

router = APIRouter(prefix="/notifications", tags=["notifications"])
logger = logging.getLogger("oido.notifications")

TYPES = (
    "friend_request", "friend_accepted", "post_reaction", "post_comment",
    "song_challenge", "room_invite", "report_resolved", "achievement", "league_win",
    "tournament_invite", "tournament_match", "tournament_result", "tournament_won", "tournament_end",
    "tournament_cancel",
)
LIST_DEFAULT_LIMIT = 20
LIST_MAX_LIMIT = 50
# Reactors remembered by a coalesced post_reaction (enough for "X y N más").
REACTION_ACTORS_MAX = 50


def notify(cursor, user_id: int, type: str, payload: dict) -> None:
    """Queue a notification for `user_id` on the caller's dictionary cursor; the caller commits."""
    if type not in TYPES:
        raise ValueError(f"unknown notification type {type!r}")
    if payload.get("actorId") == user_id:
        return
    cursor.execute(
        "INSERT INTO notifications (user_id, type, payload) VALUES (%s, %s, %s)",
        (user_id, type, json.dumps(payload, ensure_ascii=False)),
    )


def notify_reaction(cursor, user_id: int, post_id: int, actor_id: int, reaction: str) -> None:
    """post_reaction, merged into the post's unread one so a popular post makes one item."""
    if actor_id == user_id:
        return
    # Lock the post row: two first reactions at once would otherwise both miss the
    # unread item and insert one each (a gap lock on notifications isn't enough on TiDB).
    # The SELECT below locks too: a plain read would use the transaction's snapshot and
    # miss the item another reaction committed while this one waited for the lock.
    cursor.execute("SELECT id FROM posts WHERE id = %s FOR UPDATE", (post_id,))
    cursor.fetchall()
    cursor.execute(
        "SELECT id, payload FROM notifications WHERE user_id = %s AND type = 'post_reaction'"
        " AND read_at IS NULL AND JSON_EXTRACT(payload, '$.postId') = %s ORDER BY id DESC LIMIT 1 FOR UPDATE",
        (user_id, post_id),
    )
    row = cursor.fetchone()
    actors = []
    if row:
        actors = [a for a in _payload(row["payload"]).get("actorIds") or [] if a != actor_id]
        # Delete and re-insert so it moves to the top (the list is ordered by id).
        cursor.execute("DELETE FROM notifications WHERE id = %s", (row["id"],))
    actors = [actor_id, *actors][:REACTION_ACTORS_MAX]
    notify(cursor, user_id, "post_reaction", {"postId": post_id, "actorIds": actors, "reaction": reaction})


def _payload(value) -> dict:
    if isinstance(value, (bytes, bytearray)):
        value = value.decode("utf-8")
    if isinstance(value, str):
        value = json.loads(value)
    return value if isinstance(value, dict) else {}


def _existing_ids(cursor, table: str, ids: set[int]) -> set[int]:
    if not ids:
        return set()
    placeholders = ",".join(["%s"] * len(ids))
    cursor.execute(f"SELECT id FROM {table} WHERE id IN ({placeholders})", list(ids))
    return {r["id"] for r in cursor.fetchall()}


def _actor_ids(payload: dict) -> list:
    """Who the notification is about: [actorId], or a post_reaction's reactors, latest first."""
    if "actorIds" in payload:
        return list(payload["actorIds"] or [])
    return [payload["actorId"]] if "actorId" in payload else []


def _serialize(rows: list[dict], cursor) -> list[dict]:
    # Imported here: game imports this module to notify room invitations, and
    # achievements to notify unlocks.
    from game import rooms
    from achievements import describe as describe_achievement

    items = [(row, _payload(row["payload"])) for row in rows]
    actor_ids, post_ids, comment_ids, tournament_ids = set(), set(), set(), set()
    for _, p in items:
        if isinstance(p.get("tournamentId"), int):
            tournament_ids.add(p["tournamentId"])
        actor_ids.update(a for a in _actor_ids(p) if isinstance(a, int))
        if isinstance(p.get("postId"), int):
            post_ids.add(p["postId"])
        if isinstance(p.get("commentId"), int):
            comment_ids.add(p["commentId"])

    actors = {}
    if actor_ids:
        placeholders = ",".join(["%s"] * len(actor_ids))
        cursor.execute(f"SELECT id, username, avatar FROM users WHERE id IN ({placeholders})", list(actor_ids))
        actors = {r["id"]: {"id": r["id"], "username": r["username"], "avatar": r["avatar"] or "default"}
                  for r in cursor.fetchall()}
    posts = _existing_ids(cursor, "posts", post_ids)
    comments = _existing_ids(cursor, "post_comments", comment_ids)
    tournaments = _existing_ids(cursor, "tournaments", tournament_ids)

    result = []
    for row, p in items:
        ids = _actor_ids(p)
        # Reactors who deleted their account drop out; the rest still make the item.
        present = [a for a in ids if a in actors]
        data = {}
        gone = False
        if row["type"] in ("post_reaction", "post_comment"):
            data["postId"] = p.get("postId")
            gone = p.get("postId") not in posts or (row["type"] == "post_comment" and p.get("commentId") not in comments)
        if row["type"] == "post_reaction":
            data["reaction"] = p.get("reaction")
            data["others"] = max(len(present) - 1, 0)
        if row["type"] in ("song_challenge", "room_invite"):
            data["roomId"] = p.get("roomId")
            gone = p.get("roomId") not in rooms
        if row["type"] == "report_resolved":
            data["targetType"] = p.get("targetType")
            data["outcome"] = p.get("outcome")
        if row["type"] == "achievement" and isinstance(p.get("code"), str):
            data = describe_achievement(p["code"], p.get("label"))
        if row["type"].startswith("tournament_"):
            data["tournamentId"] = p.get("tournamentId")
            data["won"] = p.get("won")
            data["reason"] = p.get("reason")
            gone = p.get("tournamentId") not in tournaments
        if row["type"] == "league_win":
            data["weekStart"] = p.get("weekStart")
            data["points"] = p.get("points")
        actor = actors[present[0]] if present else None
        if ids and not present:
            gone = True
        result.append({
            "id": row["id"],
            "type": row["type"],
            "actor": actor,
            "data": data,
            "gone": gone,
            "read": row["read_at"] is not None,
            "createdAt": row["created_at"].isoformat() if row["created_at"] else None,
        })
    return result


def _unread_count(cursor, user_id: int) -> int:
    cursor.execute("SELECT COUNT(*) AS n FROM notifications WHERE user_id = %s AND read_at IS NULL", (user_id,))
    return cursor.fetchone()["n"]


@router.get("")
def list_notifications(
    before: int | None = Query(None, ge=1),
    limit: int = Query(LIST_DEFAULT_LIMIT, ge=1, le=LIST_MAX_LIMIT),
    user: dict = Depends(get_current_user),
):
    """Newest first. Pass the previous page's nextBefore as ?before= for the next page."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        params: list = [user["id"]]
        where = "user_id = %s"
        if before is not None:
            where += " AND id < %s"
            params.append(before)
        cursor.execute(
            f"SELECT id, type, payload, read_at, created_at FROM notifications WHERE {where}"
            " ORDER BY id DESC LIMIT %s",
            params + [limit + 1],
        )
        rows = cursor.fetchall()
        has_more = len(rows) > limit
        rows = rows[:limit]
        return {
            "notifications": _serialize(rows, cursor),
            "nextBefore": rows[-1]["id"] if has_more else None,
            "unread": _unread_count(cursor, user["id"]),
        }
    finally:
        cursor.close()
        conn.close()


@router.get("/unread-count")
def unread_count(user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        return {"count": _unread_count(cursor, user["id"])}
    finally:
        cursor.close()
        conn.close()


@router.post("/read-all")
def mark_all_read(user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "UPDATE notifications SET read_at = NOW() WHERE user_id = %s AND read_at IS NULL",
            (user["id"],),
        )
        conn.commit()
        return {"count": 0}
    finally:
        cursor.close()
        conn.close()


@router.post("/{notification_id}/read")
def mark_read(notification_id: int, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT id FROM notifications WHERE id = %s AND user_id = %s", (notification_id, user["id"]))
        if not cursor.fetchone():
            raise HTTPException(status_code=404, detail="Notificación no encontrada")
        cursor.execute(
            "UPDATE notifications SET read_at = NOW() WHERE id = %s AND read_at IS NULL",
            (notification_id,),
        )
        conn.commit()
        return {"count": _unread_count(cursor, user["id"])}
    finally:
        cursor.close()
        conn.close()
