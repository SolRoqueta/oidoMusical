import logging

from fastapi import APIRouter, HTTPException, Depends
from pydantic import BaseModel
from typing import Optional

from database import get_connection
from auth import require_admin, normalize_username, normalize_email, validated_or_400
from moderation import ensure_clean
import recognition

logger = logging.getLogger("oido.admin")

router = APIRouter(prefix="/admin", tags=["admin"])

VALID_ROLES = ("user", "admin")


def _count_admins(cursor) -> int:
    # FOR UPDATE locks the admin rows until commit, so two concurrent demotions
    # (or deletions) can't both see "2 admins" and leave the system with none.
    cursor.execute("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' FOR UPDATE")
    return cursor.fetchone()["count"]


class UpdateUserBody(BaseModel):
    username: Optional[str] = None
    email: Optional[str] = None
    role: Optional[str] = None


@router.get("/recognition-usage")
def recognition_usage(admin: dict = Depends(require_admin)):
    return recognition.usage_today()


@router.get("/users")
def list_users(admin: dict = Depends(require_admin)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT id, username, email, role, created_at FROM users ORDER BY created_at DESC")
        rows = cursor.fetchall()
        return [
            {
                "id": r["id"],
                "username": r["username"],
                "email": r["email"],
                "role": r["role"],
                "createdAt": r["created_at"].isoformat(),
            }
            for r in rows
        ]
    finally:
        cursor.close()
        conn.close()


@router.put("/users/{user_id}")
def update_user(user_id: int, body: UpdateUserBody, admin: dict = Depends(require_admin)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT id, username, email, role FROM users WHERE id = %s", (user_id,))
        target = cursor.fetchone()
        if not target:
            raise HTTPException(status_code=404, detail="Usuario no encontrado")
        current_role = target["role"]
        role_change = None

        updates = []
        values = []
        # The admin panel always sends the current username/email; only validate fields that change.
        if body.username is not None and body.username != target["username"]:
            username = validated_or_400(normalize_username, body.username)
            ensure_clean(username, "username")
            cursor.execute("SELECT id FROM users WHERE username = %s AND id != %s", (username, user_id))
            if cursor.fetchone():
                raise HTTPException(status_code=409, detail="Ese nombre de usuario ya está en uso")
            updates.append("username = %s")
            values.append(username)
        if body.email is not None and body.email != target["email"]:
            email = validated_or_400(normalize_email, body.email)
            cursor.execute("SELECT id FROM users WHERE email = %s AND id != %s", (email, user_id))
            if cursor.fetchone():
                raise HTTPException(status_code=409, detail="Ya existe una cuenta con ese email")
            updates.append("email = %s")
            values.append(email)
        if body.role is not None:
            if body.role not in VALID_ROLES:
                raise HTTPException(status_code=400, detail="Rol inválido")
            # Sending the current role is a no-op (the panel may send it unchanged).
            if body.role != current_role:
                if user_id == admin["id"]:
                    raise HTTPException(status_code=400, detail="No podés cambiar tu propio rol")
                if current_role == "admin" and _count_admins(cursor) <= 1:
                    conn.rollback()  # release the FOR UPDATE locks
                    raise HTTPException(status_code=400, detail="No se puede quitar el rol al último administrador")
                updates.append("role = %s")
                values.append(body.role)
                role_change = (current_role, body.role)

        if not updates:
            if body.username is None and body.email is None and body.role is None:
                raise HTTPException(status_code=400, detail="No se proporcionaron campos para actualizar")
            return {"message": "Usuario actualizado"}

        values.append(user_id)
        cursor.execute(f"UPDATE users SET {', '.join(updates)} WHERE id = %s", values)
        conn.commit()
        if role_change:
            logger.info(
                "Role changed by admin_id=%s for target_id=%s: %s -> %s",
                admin["id"], user_id, role_change[0], role_change[1],
            )
        return {"message": "Usuario actualizado"}
    finally:
        cursor.close()
        conn.close()


@router.get("/users/{user_id}/search-log")
def get_user_search_log(user_id: int, admin: dict = Depends(require_admin)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT id FROM users WHERE id = %s", (user_id,))
        if not cursor.fetchone():
            raise HTTPException(status_code=404, detail="Usuario no encontrado")

        cursor.execute(
            "SELECT id, title, artist, album, spotify_url, youtube_url, score, created_at "
            "FROM search_log WHERE user_id = %s ORDER BY created_at DESC LIMIT 200",
            (user_id,),
        )
        rows = cursor.fetchall()
        return [
            {
                "id": r["id"],
                "title": r["title"],
                "artist": r["artist"],
                "album": r["album"],
                "spotifyUrl": r["spotify_url"],
                "youtubeUrl": r["youtube_url"],
                "score": r["score"],
                "timestamp": r["created_at"].isoformat(),
            }
            for r in rows
        ]
    finally:
        cursor.close()
        conn.close()


@router.get("/users/{user_id}/saved")
def get_user_saved(user_id: int, admin: dict = Depends(require_admin)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "SELECT id, title, artist, album, spotify_url, youtube_url, created_at "
            "FROM search_history WHERE user_id = %s ORDER BY created_at DESC",
            (user_id,),
        )
        rows = cursor.fetchall()
        return [
            {
                "id": r["id"],
                "title": r["title"],
                "artist": r["artist"],
                "album": r["album"],
                "spotifyUrl": r["spotify_url"],
                "youtubeUrl": r["youtube_url"],
                "timestamp": r["created_at"].isoformat(),
            }
            for r in rows
        ]
    finally:
        cursor.close()
        conn.close()


@router.get("/moderation-log")
def get_moderation_log(include_ok: bool = False, admin: dict = Depends(require_admin)):
    """Latest decisions of the claude moderation provider, newest first. Approvals are
    left out unless include_ok, so they don't push out what needs review."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "SELECT id, field, text_excerpt, category, decision, provider, latency_ms, created_at"
            " FROM moderation_log" + ("" if include_ok else " WHERE decision <> 'ok'") +
            " ORDER BY id DESC LIMIT 100"
        )
        return [
            {
                "id": r["id"],
                "field": r["field"],
                "text": r["text_excerpt"],
                "category": r["category"],
                "decision": r["decision"],
                "provider": r["provider"],
                "latencyMs": r["latency_ms"],
                "timestamp": r["created_at"].isoformat(),
            }
            for r in cursor.fetchall()
        ]
    finally:
        cursor.close()
        conn.close()


@router.delete("/users/{user_id}")
def delete_user(user_id: int, admin: dict = Depends(require_admin)):
    if user_id == admin["id"]:
        raise HTTPException(status_code=400, detail="No puedes eliminarte a ti mismo")

    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT id, role FROM users WHERE id = %s", (user_id,))
        target = cursor.fetchone()
        if not target:
            raise HTTPException(status_code=404, detail="Usuario no encontrado")
        if target["role"] == "admin" and _count_admins(cursor) <= 1:
            conn.rollback()  # release the FOR UPDATE locks
            raise HTTPException(status_code=400, detail="No se puede eliminar al último administrador")

        cursor.execute("DELETE FROM users WHERE id = %s", (user_id,))
        conn.commit()
        if target["role"] == "admin":
            logger.info("Admin user target_id=%s deleted by admin_id=%s", user_id, admin["id"])
        return {"message": "Usuario eliminado"}
    finally:
        cursor.close()
        conn.close()
