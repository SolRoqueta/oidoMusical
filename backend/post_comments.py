"""Friends' comments on posts (PG-13 moderated).

Only people who can see the post (its author and their accepted friends, see
posts.can_view_post) can read and write comments. A comment can be deleted by
whoever wrote it or by the author of the post.
"""

import unicodedata

from fastapi import APIRouter, HTTPException, Depends
from pydantic import BaseModel

from auth import get_current_user
from database import get_connection
from moderation import ensure_clean
from posts import can_view_post, hidden_ids_sql
from notifications import notify

router = APIRouter(prefix="/posts", tags=["posts"])

COMMENT_MAX_LENGTH = 300
COMMENTS_LIMIT = 200


class CommentBody(BaseModel):
    body: str


def _normalize_body(value: str) -> str:
    body = (value or "").strip()
    if not body:
        raise HTTPException(status_code=400, detail="El comentario está vacío")
    if len(body) > COMMENT_MAX_LENGTH:
        raise HTTPException(status_code=400, detail=f"El comentario no puede superar los {COMMENT_MAX_LENGTH} caracteres")
    if any(unicodedata.category(ch) == "Cc" and ch != "\n" for ch in body):
        raise HTTPException(status_code=400, detail="El comentario no puede contener caracteres de control")
    ensure_clean(body, "comment")
    return body


def _serialize(row: dict, viewer_id: int, post_author_id: int) -> dict:
    return {
        "id": row["id"],
        "author": {"id": row["user_id"], "username": row["username"], "avatar": row.get("avatar") or "default"},
        "body": row["body"],
        "createdAt": row["created_at"].isoformat() if row["created_at"] else None,
        "canDelete": viewer_id in (row["user_id"], post_author_id),
        "isOwn": row["user_id"] == viewer_id,
    }


_SELECT = (
    "SELECT c.id, c.user_id, c.body, c.created_at, u.username, u.avatar"
    " FROM post_comments c JOIN users u ON u.id = c.user_id"
)


@router.get("/{post_id}/comments")
def list_comments(post_id: int, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        post = can_view_post(cursor, user["id"], post_id)
        if not post:
            raise HTTPException(status_code=404, detail="Publicación no encontrada")
        cursor.execute(
            f"{_SELECT} WHERE c.post_id = %s AND c.id NOT IN ({hidden_ids_sql('comment')})"
            " ORDER BY c.created_at, c.id LIMIT %s",
            (post_id, COMMENTS_LIMIT),
        )
        return [_serialize(r, user["id"], post["user_id"]) for r in cursor.fetchall()]
    finally:
        cursor.close()
        conn.close()


@router.post("/{post_id}/comments")
def add_comment(post_id: int, body: CommentBody, user: dict = Depends(get_current_user)):
    text = _normalize_body(body.body)
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        post = can_view_post(cursor, user["id"], post_id)
        if not post:
            raise HTTPException(status_code=404, detail="Publicación no encontrada")
        cursor.execute(
            "INSERT INTO post_comments (post_id, user_id, body) VALUES (%s, %s, %s)",
            (post_id, user["id"], text),
        )
        comment_id = cursor.lastrowid
        notify(cursor, post["user_id"], "post_comment", {"postId": post_id, "commentId": comment_id, "actorId": user["id"]})
        conn.commit()
        cursor.execute(f"{_SELECT} WHERE c.id = %s", (comment_id,))
        return _serialize(cursor.fetchone(), user["id"], post["user_id"])
    finally:
        cursor.close()
        conn.close()


@router.delete("/{post_id}/comments/{comment_id}")
def delete_comment(post_id: int, comment_id: int, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "SELECT c.user_id, p.user_id AS post_author_id FROM post_comments c"
            " JOIN posts p ON p.id = c.post_id WHERE c.id = %s AND c.post_id = %s",
            (comment_id, post_id),
        )
        row = cursor.fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Comentario no encontrado")
        if user["id"] not in (row["user_id"], row["post_author_id"]):
            raise HTTPException(status_code=403, detail="No podés borrar este comentario")
        cursor.execute("DELETE FROM post_comments WHERE id = %s", (comment_id,))
        conn.commit()
        return {"message": "Comentario borrado"}
    finally:
        cursor.close()
        conn.close()
