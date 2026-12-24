"""Reports on posts and comments, and the admin review queue.

Anyone who can see a post can report it or one of its comments, once per item.
Content with AUTO_HIDE_REPORTS pending reports is hidden from feeds and
threads until an admin reviews it: deleting the content, or dismissing the
reports (they stay stored as 'dismissed' so they don't hide it again).
"""

from fastapi import APIRouter, HTTPException, Depends
from pydantic import BaseModel
from mysql.connector import errors as mysql_errors

from auth import get_current_user, require_admin
from database import get_connection
from posts import can_view_post, AUTO_HIDE_REPORTS, parse_json_object
from notifications import notify

router = APIRouter(prefix="/posts", tags=["reports"])
admin_router = APIRouter(prefix="/admin/reports", tags=["admin"])

REASONS = ("inapropiado", "spam", "otro")
TARGET_TYPES = ("post", "comment")
ER_DUP_ENTRY = 1062


class ReportBody(BaseModel):
    reason: str


def _save_report(cursor, conn, user_id: int, target_type: str, target_id: int, reason: str) -> dict:
    if reason not in REASONS:
        raise HTTPException(status_code=400, detail="Motivo inválido")
    try:
        cursor.execute(
            "INSERT INTO reports (user_id, target_type, target_id, reason) VALUES (%s, %s, %s, %s)",
            (user_id, target_type, target_id, reason),
        )
        conn.commit()
    except mysql_errors.IntegrityError as e:
        if e.errno == ER_DUP_ENTRY:
            raise HTTPException(status_code=409, detail="Ya reportaste esto")
        raise
    return {"message": "Gracias, un administrador lo va a revisar"}


@router.post("/{post_id}/report")
def report_post(post_id: int, body: ReportBody, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        post = can_view_post(cursor, user["id"], post_id)
        if not post:
            raise HTTPException(status_code=404, detail="Publicación no encontrada")
        if post["user_id"] == user["id"]:
            raise HTTPException(status_code=400, detail="No podés reportar tu propia publicación")
        return _save_report(cursor, conn, user["id"], "post", post_id, body.reason)
    finally:
        cursor.close()
        conn.close()


@router.post("/{post_id}/comments/{comment_id}/report")
def report_comment(post_id: int, comment_id: int, body: ReportBody, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        if not can_view_post(cursor, user["id"], post_id):
            raise HTTPException(status_code=404, detail="Publicación no encontrada")
        cursor.execute("SELECT user_id FROM post_comments WHERE id = %s AND post_id = %s", (comment_id, post_id))
        comment = cursor.fetchone()
        if not comment:
            raise HTTPException(status_code=404, detail="Comentario no encontrado")
        if comment["user_id"] == user["id"]:
            raise HTTPException(status_code=400, detail="No podés reportar tu propio comentario")
        return _save_report(cursor, conn, user["id"], "comment", comment_id, body.reason)
    finally:
        cursor.close()
        conn.close()


# ── Admin ──

def _target_content(cursor, target_type: str, target_id: int) -> dict | None:
    """What the admin needs to judge the item, or None if it no longer exists."""
    if target_type == "post":
        cursor.execute(
            "SELECT p.id, p.type, p.payload, p.comment, p.created_at, u.id AS author_id, u.username"
            " FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = %s",
            (target_id,),
        )
        row = cursor.fetchone()
        if not row:
            return None
        payload = parse_json_object(row["payload"])
        summary = f"{payload.get('title', '')} — {payload.get('artist', '')}" if row["type"] == "song" else row["type"]
        return {"postId": row["id"], "text": row["comment"] or "", "summary": summary,
                "author": {"id": row["author_id"], "username": row["username"]},
                "createdAt": row["created_at"].isoformat() if row["created_at"] else None}
    cursor.execute(
        "SELECT c.id, c.post_id, c.body, c.created_at, u.id AS author_id, u.username"
        " FROM post_comments c JOIN users u ON u.id = c.user_id WHERE c.id = %s",
        (target_id,),
    )
    row = cursor.fetchone()
    if not row:
        return None
    return {"postId": row["post_id"], "text": row["body"], "summary": "Comentario",
            "author": {"id": row["author_id"], "username": row["username"]},
            "createdAt": row["created_at"].isoformat() if row["created_at"] else None}


def _notify_reporters(cursor, target_type: str, target_id: int, outcome: str) -> None:
    """Tell each user with a pending report on the item how the review ended."""
    cursor.execute(
        "SELECT DISTINCT user_id FROM reports WHERE target_type = %s AND target_id = %s AND status = 'pending'",
        (target_type, target_id),
    )
    for row in cursor.fetchall():
        notify(cursor, row["user_id"], "report_resolved", {"targetType": target_type, "outcome": outcome})


def _check_type(target_type: str) -> None:
    if target_type not in TARGET_TYPES:
        raise HTTPException(status_code=400, detail="Tipo de contenido inválido")


@admin_router.get("")
def list_reports(admin: dict = Depends(require_admin)):
    """Items with pending reports, most reported first."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "SELECT target_type, target_id, reason, COUNT(*) AS n, MAX(created_at) AS last_at"
            " FROM reports WHERE status = 'pending' GROUP BY target_type, target_id, reason"
        )
        items: dict[tuple[str, int], dict] = {}
        for row in cursor.fetchall():
            key = (row["target_type"], row["target_id"])
            item = items.setdefault(key, {
                "targetType": row["target_type"], "targetId": row["target_id"], "count": 0,
                "reasons": {r: 0 for r in REASONS}, "lastReportedAt": None,
            })
            item["count"] += row["n"]
            item["reasons"][row["reason"]] = item["reasons"].get(row["reason"], 0) + row["n"]
            last = row["last_at"].isoformat() if row["last_at"] else None
            if last and (item["lastReportedAt"] is None or last > item["lastReportedAt"]):
                item["lastReportedAt"] = last
        result = []
        for (target_type, target_id), item in items.items():
            content = _target_content(cursor, target_type, target_id)
            if content is None:
                # Deleted by its author (or with its post): the reports have nothing left to review.
                cursor.execute("DELETE FROM reports WHERE target_type = %s AND target_id = %s", (target_type, target_id))
                conn.commit()
                continue
            item["hidden"] = item["count"] >= AUTO_HIDE_REPORTS
            item["content"] = content
            result.append(item)
        result.sort(key=lambda i: (i["count"], i["lastReportedAt"] or ""), reverse=True)
        return result
    finally:
        cursor.close()
        conn.close()


@admin_router.post("/{target_type}/{target_id}/dismiss")
def dismiss_reports(target_type: str, target_id: int, admin: dict = Depends(require_admin)):
    _check_type(target_type)
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        _notify_reporters(cursor, target_type, target_id, "dismissed")
        cursor.execute(
            "UPDATE reports SET status = 'dismissed' WHERE target_type = %s AND target_id = %s AND status = 'pending'",
            (target_type, target_id),
        )
        conn.commit()
        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="No hay reportes pendientes para ese contenido")
        return {"message": "Reportes descartados"}
    finally:
        cursor.close()
        conn.close()


@admin_router.delete("/{target_type}/{target_id}/content")
def delete_reported_content(target_type: str, target_id: int, admin: dict = Depends(require_admin)):
    _check_type(target_type)
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        if target_type == "post":
            # Comments go with the post (FK cascade); drop their reports too.
            cursor.execute(
                "DELETE FROM reports WHERE target_type = 'comment'"
                " AND target_id IN (SELECT id FROM post_comments WHERE post_id = %s)",
                (target_id,),
            )
            cursor.execute("DELETE FROM posts WHERE id = %s", (target_id,))
        else:
            cursor.execute("DELETE FROM post_comments WHERE id = %s", (target_id,))
        deleted = cursor.rowcount
        if deleted:
            _notify_reporters(cursor, target_type, target_id, "removed")
        cursor.execute("DELETE FROM reports WHERE target_type = %s AND target_id = %s", (target_type, target_id))
        conn.commit()
        if not deleted:
            raise HTTPException(status_code=404, detail="Ese contenido ya no existe")
        return {"message": "Contenido borrado"}
    finally:
        cursor.close()
        conn.close()
