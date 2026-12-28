import os
import logging
import secrets
import unicodedata
from datetime import datetime, timedelta, timezone

import jwt
from fastapi import APIRouter, HTTPException, Depends, Request
from pydantic import BaseModel
from dotenv import load_dotenv
from google.oauth2 import id_token
from google.auth.transport import requests as google_requests
from mysql.connector import errors as mysql_errors

from database import get_connection
from moderation import check_text, ensure_clean

load_dotenv()

logger = logging.getLogger("oido.auth")

JWT_MIN_SECRET_LENGTH = 32


def _load_jwt_secret() -> str:
    secret = os.getenv("JWT_SECRET", "").strip()
    if len(secret) < JWT_MIN_SECRET_LENGTH:
        raise RuntimeError(
            f"JWT_SECRET no está definido o tiene menos de {JWT_MIN_SECRET_LENGTH} caracteres. "
            "Generá uno con: python -c \"import secrets; print(secrets.token_urlsafe(48))\""
        )
    return secret


JWT_SECRET = _load_jwt_secret()
JWT_ALGORITHM = "HS256"
JWT_EXPIRATION_HOURS = 24
GOOGLE_CLIENT_ID = os.getenv("GOOGLE_CLIENT_ID", "")


def _load_admin_emails() -> frozenset[str]:
    """ADMIN_EMAILS: comma-separated emails promoted to admin when they log in with Google."""
    raw = os.getenv("ADMIN_EMAILS", "")
    return frozenset(e.strip().lower() for e in raw.split(",") if e.strip())


ADMIN_EMAILS = _load_admin_emails()

router = APIRouter(prefix="/auth", tags=["auth"])

# users.username is VARCHAR(50) UNIQUE.
USERNAME_MAX_LENGTH = 50
# Leave room for a "-N" suffix when the name is already taken.
USERNAME_BASE_MAX_LENGTH = 46
USERNAME_MAX_ATTEMPTS = 1000
USERNAME_MIN_LENGTH = 3
# users.email is VARCHAR(255) UNIQUE; a valid email has at most 254 characters (RFC 5321).
EMAIL_MAX_LENGTH = 254

USER_COLUMNS = "id, username, email, role, avatar, google_id"


def normalize_username(value: str) -> str:
    """Validate a username chosen by a user or an admin and return it stripped.

    Raises ValueError with a user-facing message when it is invalid.
    """
    username = (value or "").strip()
    if not USERNAME_MIN_LENGTH <= len(username) <= USERNAME_MAX_LENGTH:
        raise ValueError(
            f"El nombre de usuario debe tener entre {USERNAME_MIN_LENGTH} y {USERNAME_MAX_LENGTH} caracteres"
        )
    if any(unicodedata.category(ch) == "Cc" for ch in username):
        raise ValueError("El nombre de usuario no puede contener caracteres de control")
    return username


def normalize_email(value: str) -> str:
    """Minimal email check (no extra dependencies). Raises ValueError when invalid."""
    email = (value or "").strip()
    local, at, domain = email.partition("@")
    if not at or not local or not domain or any(ch.isspace() for ch in email):
        raise ValueError("Email inválido")
    if len(email) > EMAIL_MAX_LENGTH:
        raise ValueError(f"El email no puede superar los {EMAIL_MAX_LENGTH} caracteres")
    return email


def validated_or_400(normalize, value: str) -> str:
    """Run a normalize_* helper and turn its ValueError into a 400 with a plain-text detail."""
    try:
        return normalize(value)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


class GoogleAuthBody(BaseModel):
    credential: str


class ProfileUpdateBody(BaseModel):
    username: str | None = None
    avatar: str | None = None


# Every token we sign carries a "purpose" claim so a token made for one use
# (e.g. a profile invite link) can never be accepted as another (a login session).
# Login tokens issued before this claim existed have no "purpose": treat them as login.
TOKEN_PURPOSE_LOGIN = "login"
TOKEN_PURPOSE_INVITE = "invite"
INVITE_EXPIRATION_DAYS = 7
TOKEN_PURPOSE_ROOM_INVITE = "room_invite"
ROOM_INVITE_EXPIRATION_HOURS = 2


def create_token(user_id: int, username: str, role: str = "user") -> str:
    payload = {
        "sub": user_id,
        "username": username,
        "role": role,
        "purpose": TOKEN_PURPOSE_LOGIN,
        "exp": datetime.now(timezone.utc) + timedelta(hours=JWT_EXPIRATION_HOURS),
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)


def decode_login_token(token: str) -> dict:
    """Decode a login (session) token. Raises jwt.InvalidTokenError (or a subclass) if invalid.

    Tokens signed for another purpose, such as invite links, are rejected.
    """
    payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
    if payload.get("purpose", TOKEN_PURPOSE_LOGIN) != TOKEN_PURPOSE_LOGIN:
        raise jwt.InvalidTokenError("not a login token")
    if "sub" not in payload or "username" not in payload:
        raise jwt.InvalidTokenError("missing claims")
    return {"id": payload["sub"], "username": payload["username"], "role": payload.get("role", "user")}


def create_invite_token(user_id: int) -> tuple[str, datetime]:
    """Sign a profile invite link for `user_id`. Returns (token, expires_at)."""
    expires_at = datetime.now(timezone.utc) + timedelta(days=INVITE_EXPIRATION_DAYS)
    payload = {"sub": user_id, "purpose": TOKEN_PURPOSE_INVITE, "exp": expires_at}
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM), expires_at


def decode_invite_token(token: str) -> tuple[int, datetime]:
    """Return (sharer_id, expires_at) of an invite token.

    Raises jwt.ExpiredSignatureError when it expired and jwt.InvalidTokenError when it was
    tampered with or is not an invite token (e.g. a login token).
    """
    payload = jwt.decode(
        token, JWT_SECRET, algorithms=[JWT_ALGORITHM], options={"require": ["exp", "sub", "purpose"]}
    )
    if payload["purpose"] != TOKEN_PURPOSE_INVITE or not isinstance(payload["sub"], int):
        raise jwt.InvalidTokenError("not an invite token")
    return payload["sub"], datetime.fromtimestamp(payload["exp"], tz=timezone.utc)


def create_room_invite_token(inviter_id: int, room_id: str, room_created_at: float) -> tuple[str, datetime]:
    """Sign a link to join one room. Returns (token, expires_at).

    `rc` pins the token to this room instance, so a later room that happens to
    reuse the id doesn't accept it.
    """
    expires_at = datetime.now(timezone.utc) + timedelta(hours=ROOM_INVITE_EXPIRATION_HOURS)
    payload = {
        "sub": inviter_id,
        "room": room_id,
        "rc": int(room_created_at),
        "purpose": TOKEN_PURPOSE_ROOM_INVITE,
        "exp": expires_at,
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM), expires_at


def decode_room_invite_token(token: str) -> dict:
    """Return {inviter_id, room_id, room_created_at} of a room invite token.

    Raises jwt.ExpiredSignatureError when it expired and jwt.InvalidTokenError when it was
    tampered with or is not a room invite token.
    """
    payload = jwt.decode(
        token, JWT_SECRET, algorithms=[JWT_ALGORITHM],
        options={"require": ["exp", "sub", "room", "rc", "purpose"]},
    )
    if (
        payload["purpose"] != TOKEN_PURPOSE_ROOM_INVITE
        or not isinstance(payload["sub"], int)
        or not isinstance(payload["room"], str)
        or not isinstance(payload["rc"], int)
    ):
        raise jwt.InvalidTokenError("not a room invite token")
    return {"inviter_id": payload["sub"], "room_id": payload["room"], "room_created_at": payload["rc"]}


def get_current_user(request: Request) -> dict:
    auth_header = request.headers.get("Authorization", "")
    if not auth_header.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Token no proporcionado")
    token = auth_header[7:]
    try:
        return decode_login_token(token)
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="Token expirado")
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=401, detail="Token inválido")


def require_admin(user: dict = Depends(get_current_user)) -> dict:
    # Read the role from the database, not from the JWT: a demoted admin keeps
    # role=admin in their token until it expires.
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT role FROM users WHERE id = %s", (user["id"],))
        row = cursor.fetchone()
    finally:
        cursor.close()
        conn.close()
    if not row or row["role"] != "admin":
        raise HTTPException(status_code=403, detail="Acceso denegado: se requiere rol de administrador")
    return {**user, "role": row["role"]}


def _username_taken(cursor, username: str) -> bool:
    cursor.execute("SELECT id FROM users WHERE username = %s", (username,))
    return cursor.fetchone() is not None


def _unique_username(cursor, base: str, fallback: str = "") -> str:
    """Return a free username derived from `base`, at most USERNAME_MAX_LENGTH chars.

    Empty names fall back to `fallback` (the local part of the email). If the name
    is taken, tries "base-2", "base-3", ... trimming the base so the suffix fits.
    """
    base = " ".join((base or "").split())
    if not base:
        base = (fallback or "").strip() or "usuario"
    base = base[:USERNAME_BASE_MAX_LENGTH].rstrip()

    if not _username_taken(cursor, base):
        return base

    for n in range(2, USERNAME_MAX_ATTEMPTS + 1):
        suffix = f"-{n}"
        candidate = base[: USERNAME_MAX_LENGTH - len(suffix)].rstrip() + suffix
        if not _username_taken(cursor, candidate):
            return candidate

    # Extremely unlikely: fall back to a random suffix.
    suffix = f"-{secrets.token_hex(3)}"
    return base[: USERNAME_MAX_LENGTH - len(suffix)].rstrip() + suffix


def _find_user(cursor, google_id: str, email: str) -> tuple[dict | None, bool]:
    """Find a user by google_id, then by email. Returns (user, found_by_google_id)."""
    cursor.execute(f"SELECT {USER_COLUMNS} FROM users WHERE google_id = %s", (google_id,))
    user = cursor.fetchone()
    if user:
        return user, True
    cursor.execute(f"SELECT {USER_COLUMNS} FROM users WHERE email = %s", (email,))
    return cursor.fetchone(), False


def _link_google_account(conn, cursor, user: dict, google_id: str) -> None:
    """Link a Google account to an existing user found by email.

    Never overwrite a different Google account already linked to that user:
    the conditional UPDATE also covers a concurrent link.
    """
    cursor.execute(
        "UPDATE users SET google_id = %s WHERE id = %s AND google_id IS NULL",
        (google_id, user["id"]),
    )
    linked = cursor.rowcount == 1
    conn.commit()
    if not linked:
        # A concurrent login of this same Google account may have linked it first.
        cursor.execute("SELECT google_id FROM users WHERE id = %s", (user["id"],))
        row = cursor.fetchone()
        if row and row["google_id"] == google_id:
            user["google_id"] = google_id
            return
        logger.warning("Refused to link a Google account to user_id=%s: another Google account is already linked", user["id"])
        raise HTTPException(
            status_code=409,
            detail="Ese email ya está vinculado a otra cuenta de Google. Entrá con esa cuenta.",
        )
    user["google_id"] = google_id
    logger.info("Linked Google account to existing user_id=%s", user["id"])


def _register_google_user(conn, cursor, name: str, email: str, google_id: str) -> dict:
    fallback = email.split("@")[0]
    # Same moderation as a username edit, but a blocked Google name falls back to the
    # email (or "usuario") instead of failing the login.
    if not check_text(fallback, "username")[0]:
        fallback = ""
    if not check_text(name, "username")[0]:
        name = ""
    username = _unique_username(cursor, name, fallback)
    cursor.execute(
        "INSERT INTO users (username, email, google_id) VALUES (%s, %s, %s)",
        (username, email, google_id),
    )
    conn.commit()
    user = {
        "id": cursor.lastrowid,
        "username": username,
        "email": email,
        "role": "user",
        "avatar": "default",
        "google_id": google_id,
    }
    logger.info("Registered new user_id=%s via Google", user["id"])
    if username != " ".join((name or "").split()):
        # Don't log the original Google name: only the public username we assigned.
        logger.info("Adjusted username for user_id=%s to %r (Google name taken, empty, too long or not allowed)", user["id"], username)
    return user


def _promote_if_listed_admin(conn, cursor, user: dict, google_email: str) -> None:
    """Promote the user to admin if their Google email is in ADMIN_EMAILS.

    Only called with verified emails. Removing an email from the list does not demote anyone.
    """
    if user["role"] == "admin":
        return
    if google_email.strip().lower() not in ADMIN_EMAILS:
        return
    cursor.execute("UPDATE users SET role = 'admin' WHERE id = %s", (user["id"],))
    conn.commit()
    logger.info("Promoted user_id=%s to admin (email listed in ADMIN_EMAILS)", user["id"])
    user["role"] = "admin"


@router.post("/google")
def google_auth(body: GoogleAuthBody):
    if not GOOGLE_CLIENT_ID:
        raise HTTPException(status_code=500, detail="GOOGLE_CLIENT_ID no configurado en el servidor")

    try:
        idinfo = id_token.verify_oauth2_token(
            body.credential, google_requests.Request(), GOOGLE_CLIENT_ID
        )
    except ValueError:
        # Don't log the exception message: it can include the token itself.
        logger.warning("Invalid Google token")
        raise HTTPException(status_code=401, detail="Token de Google inválido")
    except Exception as e:
        logger.error("Google token verification failed: %s", type(e).__name__)
        raise HTTPException(status_code=502, detail="Error al verificar el token con Google. Intentá de nuevo.")

    google_id = idinfo["sub"]
    email = idinfo.get("email", "")
    name = idinfo.get("name", email.split("@")[0])

    if not email:
        raise HTTPException(status_code=400, detail="No se pudo obtener el email de Google")
    if len(email) > EMAIL_MAX_LENGTH:
        raise HTTPException(
            status_code=400,
            detail=f"Tu email de Google supera los {EMAIL_MAX_LENGTH} caracteres y no se puede usar para entrar.",
        )

    # Unverified emails can't be trusted to identify (or link to) an account.
    if idinfo.get("email_verified") not in (True, "true"):
        logger.warning("Rejected Google login with an unverified email")
        raise HTTPException(
            status_code=403,
            detail="Tu cuenta de Google no tiene el email verificado. Verificalo en Google e intentá de nuevo.",
        )

    try:
        conn = get_connection()
    except Exception as e:
        logger.exception("Database connection failed during Google login")
        raise HTTPException(status_code=503, detail=f"Error de conexión a la base de datos: {e}")

    cursor = conn.cursor(dictionary=True)
    try:
        user, by_google_id = _find_user(cursor, google_id, email)

        if user and not by_google_id:
            # Link Google account to an existing user with the same email
            _link_google_account(conn, cursor, user, google_id)
        elif not user:
            try:
                user = _register_google_user(conn, cursor, name, email, google_id)
            except mysql_errors.IntegrityError:
                # Another request may have inserted the same user (same email or
                # google_id) or taken the same username at the same time.
                conn.rollback()
                user, by_google_id = _find_user(cursor, google_id, email)
                if user:
                    logger.info("Concurrent Google login: reusing user_id=%s", user["id"])
                    if not by_google_id:
                        _link_google_account(conn, cursor, user, google_id)
                else:
                    logger.info("Username collision while registering Google user, retrying once")
                    user = _register_google_user(conn, cursor, name, email, google_id)

        _promote_if_listed_admin(conn, cursor, user, email)

        token = create_token(user["id"], user["username"], user["role"])
        return {
            "token": token,
            "user": {
                "id": user["id"],
                "username": user["username"],
                "email": user["email"],
                "role": user["role"],
                "avatar": user.get("avatar", "default"),
            },
        }
    finally:
        cursor.close()
        conn.close()


@router.get("/me")
def me(user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT id, username, email, role, avatar, created_at FROM users WHERE id = %s", (user["id"],))
        row = cursor.fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Usuario no encontrado")
        return {"user": {"id": row["id"], "username": row["username"], "email": row["email"], "role": row["role"], "avatar": row.get("avatar", "default")}}
    finally:
        cursor.close()
        conn.close()


# Keep in sync with AVATARS in frontend/src/pages/Profile.jsx. Music-only: no animals.
VALID_AVATARS = [
    "default", "music", "headphones", "guitar", "piano", "drum",
    "microphone", "saxophone", "trumpet", "violin", "score", "radio", "accordion",
]


@router.put("/profile")
def update_profile(body: ProfileUpdateBody, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        updates = []
        values = []
        if body.username is not None:
            username = validated_or_400(normalize_username, body.username)
            ensure_clean(username, "username")
            cursor.execute("SELECT id FROM users WHERE username = %s AND id != %s", (username, user["id"]))
            if cursor.fetchone():
                raise HTTPException(status_code=409, detail="Ese nombre de usuario ya está en uso")
            updates.append("username = %s")
            values.append(username)
        if body.avatar is not None:
            if body.avatar not in VALID_AVATARS:
                raise HTTPException(status_code=400, detail="Avatar inválido")
            updates.append("avatar = %s")
            values.append(body.avatar)

        if not updates:
            raise HTTPException(status_code=400, detail="No se proporcionaron campos para actualizar")

        values.append(user["id"])
        cursor.execute(f"UPDATE users SET {', '.join(updates)} WHERE id = %s", values)
        conn.commit()

        cursor.execute("SELECT id, username, email, role, avatar FROM users WHERE id = %s", (user["id"],))
        row = cursor.fetchone()
        new_token = create_token(row["id"], row["username"], row["role"])
        return {
            "token": new_token,
            "user": {"id": row["id"], "username": row["username"], "email": row["email"], "role": row["role"], "avatar": row["avatar"]},
        }
    finally:
        cursor.close()
        conn.close()
