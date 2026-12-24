from datetime import datetime

import jwt
from fastapi import APIRouter, HTTPException, Depends
from mysql.connector import errors as mysql_errors
from pydantic import BaseModel

from database import get_connection
from auth import get_current_user, create_invite_token, decode_invite_token
from profile_extras import load_profile_extras
from notifications import notify
from daily import daily_streak as load_daily_streak

router = APIRouter(prefix="/social", tags=["social"])


class FriendRequestBody(BaseModel):
    receiver_id: int


def _escape_like(term: str) -> str:
    """Escape LIKE wildcards so the term is matched literally (used with ESCAPE '\\')."""
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


@router.get("/search")
def search_users(q: str = "", user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        if q.strip():
            cursor.execute(
                "SELECT id, username, avatar FROM users "
                "WHERE username LIKE %s ESCAPE '\\\\' AND id != %s AND role != 'admin' ORDER BY username LIMIT 50",
                (f"%{_escape_like(q)}%", user["id"]),
            )
        else:
            cursor.execute(
                "SELECT id, username, avatar FROM users WHERE id != %s AND role != 'admin' ORDER BY username LIMIT 50",
                (user["id"],),
            )
        users = cursor.fetchall()

        if not users:
            return []

        user_ids = [u["id"] for u in users]
        placeholders = ",".join(["%s"] * len(user_ids))

        cursor.execute(
            f"""SELECT id, sender_id, receiver_id, status FROM friendships
                WHERE (sender_id = %s AND receiver_id IN ({placeholders}))
                   OR (receiver_id = %s AND sender_id IN ({placeholders}))""",
            [user["id"]] + user_ids + [user["id"]] + user_ids,
        )
        friendships = cursor.fetchall()

        friendship_map = {}
        for f in friendships:
            other_id = f["receiver_id"] if f["sender_id"] == user["id"] else f["sender_id"]
            if f["status"] == "accepted":
                friendship_map[other_id] = {"status": "accepted", "id": f["id"]}
            elif f["sender_id"] == user["id"]:
                friendship_map[other_id] = {"status": "pending_sent", "id": f["id"]}
            else:
                friendship_map[other_id] = {"status": "pending_received", "id": f["id"]}

        result = []
        for u in users:
            fship = friendship_map.get(u["id"])
            result.append({
                "id": u["id"],
                "username": u["username"],
                "avatar": u.get("avatar", "default"),
                "friendshipStatus": fship["status"] if fship else None,
                "friendshipId": fship["id"] if fship else None,
            })

        return result
    finally:
        cursor.close()
        conn.close()


@router.post("/friends/request")
def send_friend_request(body: FriendRequestBody, user: dict = Depends(get_current_user)):
    if body.receiver_id == user["id"]:
        raise HTTPException(status_code=400, detail="No puedes enviarte una solicitud a ti mismo")

    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT id, role FROM users WHERE id = %s", (body.receiver_id,))
        receiver = cursor.fetchone()
        if not receiver:
            raise HTTPException(status_code=404, detail="Usuario no encontrado")
        if receiver["role"] == "admin":
            raise HTTPException(status_code=400, detail="No se puede enviar solicitud a un administrador")

        # Check if there's already a friendship in either direction
        cursor.execute(
            """SELECT id, sender_id, receiver_id, status FROM friendships
               WHERE (sender_id = %s AND receiver_id = %s)
                  OR (sender_id = %s AND receiver_id = %s)""",
            (user["id"], body.receiver_id, body.receiver_id, user["id"]),
        )
        existing = cursor.fetchone()

        if existing:
            if existing["status"] == "accepted":
                raise HTTPException(status_code=409, detail="Ya son amigos")
            if existing["sender_id"] == user["id"]:
                raise HTTPException(status_code=409, detail="Ya enviaste una solicitud a este usuario")
            # The other user already sent us a request -> auto-accept
            cursor.execute(
                "UPDATE friendships SET status = 'accepted' WHERE id = %s",
                (existing["id"],),
            )
            notify(cursor, body.receiver_id, "friend_accepted", {"actorId": user["id"]})
            conn.commit()
            return {"message": "Solicitud aceptada automaticamente (ambos se enviaron solicitud)", "autoAccepted": True}

        cursor.execute(
            "INSERT INTO friendships (sender_id, receiver_id, status) VALUES (%s, %s, 'pending')",
            (user["id"], body.receiver_id),
        )
        friendship_id = cursor.lastrowid
        notify(cursor, body.receiver_id, "friend_request", {"actorId": user["id"], "friendshipId": friendship_id})
        conn.commit()
        return {"message": "Solicitud enviada", "id": friendship_id}
    finally:
        cursor.close()
        conn.close()


@router.get("/friends/requests")
def get_pending_requests(user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            """SELECT f.id, f.sender_id, u.username, u.avatar, f.created_at
               FROM friendships f
               JOIN users u ON u.id = f.sender_id
               WHERE f.receiver_id = %s AND f.status = 'pending'
               ORDER BY f.created_at DESC""",
            (user["id"],),
        )
        requests = cursor.fetchall()
        result = []
        for r in requests:
            result.append({
                "id": r["id"],
                "senderId": r["sender_id"],
                "username": r["username"],
                "avatar": r.get("avatar", "default"),
                "createdAt": r["created_at"].isoformat() if r["created_at"] else None,
            })
        return result
    finally:
        cursor.close()
        conn.close()


@router.put("/friends/requests/{request_id}/accept")
def accept_friend_request(request_id: int, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "SELECT id, sender_id, receiver_id, status FROM friendships WHERE id = %s",
            (request_id,),
        )
        req = cursor.fetchone()
        if not req:
            raise HTTPException(status_code=404, detail="Solicitud no encontrada")
        if req["receiver_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="No tienes permiso para aceptar esta solicitud")
        if req["status"] == "accepted":
            raise HTTPException(status_code=409, detail="La solicitud ya fue aceptada")

        cursor.execute(
            "UPDATE friendships SET status = 'accepted' WHERE id = %s AND status = 'pending'",
            (request_id,),
        )
        if cursor.rowcount == 1:
            notify(cursor, req["sender_id"], "friend_accepted", {"actorId": user["id"]})
        conn.commit()
        return {"message": "Solicitud aceptada"}
    finally:
        cursor.close()
        conn.close()


@router.put("/friends/requests/{request_id}/reject")
def reject_friend_request(request_id: int, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "SELECT id, receiver_id FROM friendships WHERE id = %s",
            (request_id,),
        )
        req = cursor.fetchone()
        if not req:
            raise HTTPException(status_code=404, detail="Solicitud no encontrada")
        if req["receiver_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="No tienes permiso para rechazar esta solicitud")

        cursor.execute("DELETE FROM friendships WHERE id = %s", (request_id,))
        conn.commit()
        return {"message": "Solicitud rechazada"}
    finally:
        cursor.close()
        conn.close()


@router.get("/friends")
def get_friends(user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            """SELECT f.id AS friendship_id, f.created_at AS friends_since,
                      u.id, u.username, u.avatar
               FROM friendships f
               JOIN users u ON u.id = CASE WHEN f.sender_id = %s THEN f.receiver_id ELSE f.sender_id END
               WHERE (f.sender_id = %s OR f.receiver_id = %s) AND f.status = 'accepted'
               ORDER BY u.username""",
            (user["id"], user["id"], user["id"]),
        )
        friends = cursor.fetchall()
        result = []
        for f in friends:
            result.append({
                "id": f["id"],
                "username": f["username"],
                "avatar": f.get("avatar", "default"),
                "friendshipId": f["friendship_id"],
                "friendsSince": f["friends_since"].isoformat() if f["friends_since"] else None,
            })
        return result
    finally:
        cursor.close()
        conn.close()


@router.delete("/friends/{friendship_id}")
def remove_friend(friendship_id: int, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "SELECT id, sender_id, receiver_id FROM friendships WHERE id = %s",
            (friendship_id,),
        )
        friendship = cursor.fetchone()
        if not friendship:
            raise HTTPException(status_code=404, detail="Amistad no encontrada")
        if friendship["sender_id"] != user["id"] and friendship["receiver_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="No tienes permiso para eliminar esta amistad")

        cursor.execute("DELETE FROM friendships WHERE id = %s", (friendship_id,))
        conn.commit()
        return {"message": "Amigo eliminado"}
    finally:
        cursor.close()
        conn.close()


@router.get("/users/{user_id}")
def get_public_profile(user_id: int, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "SELECT id, username, avatar, role, created_at FROM users WHERE id = %s",
            (user_id,),
        )
        profile = cursor.fetchone()
        if not profile:
            raise HTTPException(status_code=404, detail="Usuario no encontrado")

        # Count search_log entries
        cursor.execute(
            "SELECT COUNT(*) AS count FROM search_log WHERE user_id = %s",
            (user_id,),
        )
        search_count = cursor.fetchone()["count"]

        # Get friends list
        cursor.execute(
            """SELECT u.id, u.username, u.avatar
               FROM friendships f
               JOIN users u ON u.id = CASE WHEN f.sender_id = %s THEN f.receiver_id ELSE f.sender_id END
               WHERE (f.sender_id = %s OR f.receiver_id = %s) AND f.status = 'accepted'
               ORDER BY u.username""",
            (user_id, user_id, user_id),
        )
        friends = []
        for f in cursor.fetchall():
            friends.append({
                "id": f["id"],
                "username": f["username"],
                "avatar": f.get("avatar", "default"),
            })

        # Friendship status with current user
        friendship_status = None
        friendship_id = None
        if user_id != user["id"]:
            cursor.execute(
                """SELECT id, sender_id, receiver_id, status FROM friendships
                   WHERE (sender_id = %s AND receiver_id = %s)
                      OR (sender_id = %s AND receiver_id = %s)""",
                (user["id"], user_id, user_id, user["id"]),
            )
            rel = cursor.fetchone()
            if rel:
                friendship_id = rel["id"]
                if rel["status"] == "accepted":
                    friendship_status = "accepted"
                elif rel["sender_id"] == user["id"]:
                    friendship_status = "pending_sent"
                else:
                    friendship_status = "pending_received"

        extras = load_profile_extras(cursor, user_id)
        daily_streak = load_daily_streak(cursor, user_id)

        return {
            "id": profile["id"],
            "username": profile["username"],
            "avatar": profile.get("avatar", "default"),
            "role": profile.get("role", "user"),
            "createdAt": profile["created_at"].isoformat() if profile["created_at"] else None,
            "searchCount": search_count,
            "friends": friends,
            "friendshipStatus": friendship_status,
            "friendshipId": friendship_id,
            "isOwnProfile": user_id == user["id"],
            "dailyStreak": daily_streak,
            **extras,
        }
    finally:
        cursor.close()
        conn.close()


# ── Profile invite links ──
#
# A user shares a signed link (/invite/<token>, valid INVITE_EXPIRATION_DAYS days).
# Whoever opens it sees the sharer's public info and can send them a regular friend
# request, which the sharer accepts or rejects from Amigos as usual.

INVITE_INVALID = "El link de invitación no es válido. Pedile a tu amigo que te comparta uno nuevo."
INVITE_EXPIRED = "El link de invitación venció. Pedile a tu amigo que te comparta uno nuevo."
INVITE_SHARER_GONE = "La persona que te invitó ya no tiene cuenta en OidoMusical."
INVITE_SHARER_ADMIN = "Este link no sirve para agregar amigos: es de una cuenta de administrador."
INVITE_ADMIN_VIEWER = "Las cuentas de administrador no usan amigos."
INVITE_OWN_LINK = "Este es tu propio link de invitación. Compartilo con tus amigos para que te agreguen."


def _user_role(cursor, user_id: int) -> str | None:
    # Read the role from the database: the JWT role can be stale.
    cursor.execute("SELECT role FROM users WHERE id = %s", (user_id,))
    row = cursor.fetchone()
    return row["role"] if row else None


def _friendship_between(cursor, viewer_id: int, other_id: int) -> dict | None:
    cursor.execute(
        """SELECT id, sender_id, receiver_id, status FROM friendships
           WHERE (sender_id = %s AND receiver_id = %s)
              OR (sender_id = %s AND receiver_id = %s)""",
        (viewer_id, other_id, other_id, viewer_id),
    )
    return cursor.fetchone()


def _invite_status(viewer_id: int, sharer_id: int, rel: dict | None) -> str:
    """One of: self, friends, pending_sent, pending_received, can_request."""
    if viewer_id == sharer_id:
        return "self"
    if not rel:
        return "can_request"
    if rel["status"] == "accepted":
        return "friends"
    return "pending_sent" if rel["sender_id"] == viewer_id else "pending_received"


def _resolve_invite(cursor, token: str, viewer: dict) -> tuple[dict, datetime]:
    """Validate an invite token for `viewer`. Returns (sharer row, expires_at) or raises HTTPException."""
    try:
        sharer_id, expires_at = decode_invite_token(token)
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=410, detail=INVITE_EXPIRED)
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=400, detail=INVITE_INVALID)

    if _user_role(cursor, viewer["id"]) == "admin":
        raise HTTPException(status_code=403, detail=INVITE_ADMIN_VIEWER)

    cursor.execute(
        "SELECT id, username, avatar, role, created_at FROM users WHERE id = %s",
        (sharer_id,),
    )
    sharer = cursor.fetchone()
    if not sharer:
        raise HTTPException(status_code=404, detail=INVITE_SHARER_GONE)
    if sharer["role"] == "admin":
        raise HTTPException(status_code=400, detail=INVITE_SHARER_ADMIN)
    return sharer, expires_at


@router.post("/invite")
def create_invite(user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        role = _user_role(cursor, user["id"])
    finally:
        cursor.close()
        conn.close()
    if role is None:
        raise HTTPException(status_code=404, detail="Usuario no encontrado")
    if role == "admin":
        raise HTTPException(status_code=403, detail=INVITE_ADMIN_VIEWER)

    token, expires_at = create_invite_token(user["id"])
    return {"token": token, "path": f"/invite/{token}", "expiresAt": expires_at.isoformat()}


@router.get("/invite/{token}")
def view_invite(token: str, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        sharer, expires_at = _resolve_invite(cursor, token, user)

        cursor.execute("SELECT COUNT(*) AS count FROM search_log WHERE user_id = %s", (sharer["id"],))
        search_count = cursor.fetchone()["count"]
        cursor.execute(
            """SELECT COUNT(*) AS count FROM friendships
               WHERE (sender_id = %s OR receiver_id = %s) AND status = 'accepted'""",
            (sharer["id"], sharer["id"]),
        )
        friends_count = cursor.fetchone()["count"]

        rel = None if sharer["id"] == user["id"] else _friendship_between(cursor, user["id"], sharer["id"])
        extras = load_profile_extras(cursor, sharer["id"])
        return {
            "sharer": {
                "id": sharer["id"],
                "username": sharer["username"],
                "avatar": sharer.get("avatar") or "default",
                "createdAt": sharer["created_at"].isoformat() if sharer["created_at"] else None,
                "searchCount": search_count,
                "friendsCount": friends_count,
                **extras,
            },
            "status": _invite_status(user["id"], sharer["id"], rel),
            "friendshipId": rel["id"] if rel else None,
            "expiresAt": expires_at.isoformat(),
        }
    finally:
        cursor.close()
        conn.close()


@router.post("/invite/{token}/request")
def request_from_invite(token: str, user: dict = Depends(get_current_user)):
    """Send a pending friend request from the viewer to the sharer. Idempotent.

    Unlike POST /friends/request, a pending request in the other direction is left
    alone (the viewer accepts it from Amigos) instead of being auto-accepted.
    """
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        sharer, _ = _resolve_invite(cursor, token, user)
        if sharer["id"] == user["id"]:
            raise HTTPException(status_code=400, detail=INVITE_OWN_LINK)

        return send_pending_request(conn, cursor, user["id"], sharer["id"])
    finally:
        cursor.close()
        conn.close()


def send_pending_request(conn, cursor, viewer_id: int, other_id: int) -> dict:
    """Send a pending friend request from viewer to other, as invite links do. Idempotent."""
    rel = _friendship_between(cursor, viewer_id, other_id)
    if rel:
        return {"status": _invite_status(viewer_id, other_id, rel), "created": False, "friendshipId": rel["id"]}

    try:
        cursor.execute(
            "INSERT INTO friendships (sender_id, receiver_id, status) VALUES (%s, %s, 'pending')",
            (viewer_id, other_id),
        )
        friendship_id = cursor.lastrowid
        notify(cursor, other_id, "friend_request", {"actorId": viewer_id, "friendshipId": friendship_id})
        conn.commit()
    except mysql_errors.IntegrityError:
        # A concurrent click already inserted this same request.
        conn.rollback()
        rel = _friendship_between(cursor, viewer_id, other_id)
        if not rel:
            raise
        return {"status": _invite_status(viewer_id, other_id, rel), "created": False, "friendshipId": rel["id"]}
    return {"status": "pending_sent", "created": True, "friendshipId": friendship_id}


def friend_offer_status(cursor, viewer_id: int, other_id: int) -> str | None:
    """Like _invite_status, or None when either is an admin (admins don't use friends) or is gone."""
    if viewer_id == other_id:
        return "self"
    roles = (_user_role(cursor, viewer_id), _user_role(cursor, other_id))
    if None in roles or "admin" in roles:
        return None
    return _invite_status(viewer_id, other_id, _friendship_between(cursor, viewer_id, other_id))
