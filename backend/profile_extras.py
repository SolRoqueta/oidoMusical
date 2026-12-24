"""Profile extras: bio, favorite genres/songs/artists and music profile links.

Songs and artists come from Deezer. We store only stable data (ids, names, cover and
picture URLs). Deezer preview URLs are signed and expire, so they are never stored:
GET /profile/tracks/{id}/preview resolves a fresh one when the user presses play.
"""

import json
import time
import asyncio
import logging
import unicodedata
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, HTTPException, Depends, Query
from pydantic import BaseModel

from auth import get_current_user
from database import get_connection
from moderation import ensure_clean

router = APIRouter(prefix="/profile", tags=["profile"])
logger = logging.getLogger("oido.profile")

DEEZER_API = "https://api.deezer.com"
DEEZER_TIMEOUT = 10
SEARCH_LIMIT = 10
SEARCH_QUERY_MAX_LENGTH = 100

BIO_MAX_LENGTH = 160
MAX_FAVORITES = 5
LINK_MAX_LENGTH = 255
SPOTIFY_HOST = "open.spotify.com"
YOUTUBE_MUSIC_HOST = "music.youtube.com"

GENRE_CACHE_TTL = 3600  # 1 hour
_genre_cache: dict = {"data": None, "fetched_at": 0}


class ProfileExtrasBody(BaseModel):
    """Each field is optional: None keeps the current value, "" or [] clears it."""
    bio: str | None = None
    genre_ids: list[int] | None = None
    song_ids: list[int] | None = None
    artist_ids: list[int] | None = None
    spotify_url: str | None = None
    youtube_music_url: str | None = None


# ── Deezer helpers ──

async def _deezer_get(client: httpx.AsyncClient, path: str, params: dict | None = None) -> dict:
    """GET a Deezer API path. Raises 502 on network/HTTP errors; returns the JSON body.

    Deezer answers "not found" with HTTP 200 and an {"error": {...}} body: callers check it.
    """
    try:
        resp = await client.get(f"{DEEZER_API}{path}", params=params)
        resp.raise_for_status()
        return resp.json()
    except Exception as e:
        logger.warning("Deezer request %s failed: %s", path, e)
        raise HTTPException(status_code=502, detail="No se pudo contactar a Deezer. Probá de nuevo en un rato.")


def _track_info(t: dict) -> dict:
    album = t.get("album") or {}
    return {
        "id": t["id"],
        "title": t.get("title", ""),
        "artist": (t.get("artist") or {}).get("name", ""),
        "cover": album.get("cover_medium", "") or album.get("cover", ""),
    }


def _artist_info(a: dict) -> dict:
    return {
        "id": a["id"],
        "name": a.get("name", ""),
        "picture": a.get("picture_medium", "") or a.get("picture", ""),
    }


async def _genre_names() -> dict[int, str]:
    """Deezer genre id -> name, same list as /game/genres (without "Todos", id 0)."""
    now = time.time()
    if _genre_cache["data"] and (now - _genre_cache["fetched_at"]) < GENRE_CACHE_TTL:
        return _genre_cache["data"]
    try:
        async with httpx.AsyncClient(timeout=DEEZER_TIMEOUT) as client:
            data = await _deezer_get(client, "/genre")
    except HTTPException:
        if _genre_cache["data"]:
            return _genre_cache["data"]
        raise
    genres = {g["id"]: g.get("name", "") for g in data.get("data", []) if g.get("id")}
    if genres:
        _genre_cache["data"] = genres
        _genre_cache["fetched_at"] = now
    return genres


async def _resolve(ids: list[int], stored: list[dict], path: str, to_info, not_found: str) -> list[dict]:
    """Return Deezer info for each id, reusing what is already stored and fetching the rest."""
    known = {item["id"]: item for item in stored}
    missing = [i for i in ids if i not in known]
    if missing:
        async with httpx.AsyncClient(timeout=DEEZER_TIMEOUT) as client:
            results = await asyncio.gather(*(_deezer_get(client, f"{path}/{i}") for i in missing))
        for i, data in zip(missing, results):
            if "error" in data or "id" not in data:
                raise HTTPException(status_code=400, detail=not_found)
            known[i] = to_info(data)
    return [known[i] for i in ids]


# ── Validation ──

def _dedupe(ids: list[int]) -> list[int]:
    return list(dict.fromkeys(ids))


def _check_count(ids: list[int], what: str) -> list[int]:
    ids = _dedupe(ids)
    if len(ids) > MAX_FAVORITES:
        raise HTTPException(status_code=400, detail=f"Podés elegir hasta {MAX_FAVORITES} {what}")
    return ids


def _normalize_bio(value: str) -> str | None:
    bio = value.strip()
    if len(bio) > BIO_MAX_LENGTH:
        raise HTTPException(status_code=400, detail=f"La bio no puede superar los {BIO_MAX_LENGTH} caracteres")
    if any(unicodedata.category(ch) == "Cc" and ch != "\n" for ch in bio):
        raise HTTPException(status_code=400, detail="La bio no puede contener caracteres de control")
    return bio or None


def _normalize_link(value: str, host: str, service: str) -> str | None:
    url = value.strip()
    if not url:
        return None
    error = f"El link de {service} tiene que empezar con https://{host}/"
    if len(url) > LINK_MAX_LENGTH:
        raise HTTPException(status_code=400, detail=f"El link de {service} no puede superar los {LINK_MAX_LENGTH} caracteres")
    if any(ch.isspace() for ch in url):
        raise HTTPException(status_code=400, detail=error)
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        raise HTTPException(status_code=400, detail=error)
    # Compare the whole netloc: rejects user@host, ports and look-alike hosts.
    if parts.scheme != "https" or parts.netloc.lower() != host or port is not None:
        raise HTTPException(status_code=400, detail=error)
    if parts.path.strip("/") == "":
        raise HTTPException(status_code=400, detail=f"El link de {service} tiene que apuntar a un perfil, no a la página principal")
    return url


# ── Storage ──

def _json_list(value) -> list:
    if not value:
        return []
    if isinstance(value, (bytes, bytearray)):
        value = value.decode("utf-8")
    if isinstance(value, str):
        value = json.loads(value)
    return value if isinstance(value, list) else []


def load_profile_extras(cursor, user_id: int) -> dict:
    """Profile extras of a user, with empty values when they never set any.

    `cursor` must be a dictionary cursor. Used by GET /profile/extras and the public profile.
    """
    cursor.execute(
        "SELECT bio, favorite_genres, favorite_songs, favorite_artists, spotify_url, youtube_music_url"
        " FROM user_profiles WHERE user_id = %s",
        (user_id,),
    )
    row = cursor.fetchone() or {}
    return {
        "bio": row.get("bio") or "",
        "favoriteGenres": _json_list(row.get("favorite_genres")),
        "favoriteSongs": _json_list(row.get("favorite_songs")),
        "favoriteArtists": _json_list(row.get("favorite_artists")),
        "spotifyUrl": row.get("spotify_url") or "",
        "youtubeMusicUrl": row.get("youtube_music_url") or "",
    }


def _read_extras(user_id: int) -> dict:
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        return load_profile_extras(cursor, user_id)
    finally:
        cursor.close()
        conn.close()


# ── Endpoints ──

@router.get("/extras")
def get_my_extras(user: dict = Depends(get_current_user)):
    return _read_extras(user["id"])


@router.put("/extras")
async def update_extras(body: ProfileExtrasBody, user: dict = Depends(get_current_user)):
    current = _read_extras(user["id"])
    bio = current["bio"] or None
    genres = current["favoriteGenres"]
    songs = current["favoriteSongs"]
    artists = current["favoriteArtists"]
    spotify_url = current["spotifyUrl"] or None
    youtube_music_url = current["youtubeMusicUrl"] or None

    # Validate everything cheap before calling Deezer.
    if body.bio is not None:
        bio = _normalize_bio(body.bio)
        await asyncio.to_thread(ensure_clean, bio, "bio")
    if body.spotify_url is not None:
        spotify_url = _normalize_link(body.spotify_url, SPOTIFY_HOST, "Spotify")
    if body.youtube_music_url is not None:
        youtube_music_url = _normalize_link(body.youtube_music_url, YOUTUBE_MUSIC_HOST, "YouTube Music")
    genre_ids = _check_count(body.genre_ids, "géneros") if body.genre_ids is not None else None
    song_ids = _check_count(body.song_ids, "canciones") if body.song_ids is not None else None
    artist_ids = _check_count(body.artist_ids, "artistas") if body.artist_ids is not None else None

    async def _keep(value):
        return value

    # The three Deezer lookups are independent: run them together.
    names, songs, artists = await asyncio.gather(
        _genre_names() if genre_ids else _keep({}),
        _resolve(song_ids, songs, "/track", _track_info, "No encontramos una de las canciones en Deezer")
        if song_ids is not None else _keep(songs),
        _resolve(artist_ids, artists, "/artist", _artist_info, "No encontramos uno de los artistas en Deezer")
        if artist_ids is not None else _keep(artists),
    )
    if genre_ids is not None:
        unknown = [g for g in genre_ids if g not in names]
        if unknown:
            raise HTTPException(status_code=400, detail="Elegiste un género que no existe")
        genres = [{"id": g, "name": names[g]} for g in genre_ids]

    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            """INSERT INTO user_profiles
                   (user_id, bio, favorite_genres, favorite_songs, favorite_artists, spotify_url, youtube_music_url)
               VALUES (%s, %s, %s, %s, %s, %s, %s)
               ON DUPLICATE KEY UPDATE
                   bio = VALUES(bio), favorite_genres = VALUES(favorite_genres),
                   favorite_songs = VALUES(favorite_songs), favorite_artists = VALUES(favorite_artists),
                   spotify_url = VALUES(spotify_url), youtube_music_url = VALUES(youtube_music_url)""",
            (
                user["id"], bio,
                json.dumps(genres, ensure_ascii=False),
                json.dumps(songs, ensure_ascii=False),
                json.dumps(artists, ensure_ascii=False),
                spotify_url, youtube_music_url,
            ),
        )
        conn.commit()
        return load_profile_extras(cursor, user["id"])
    finally:
        cursor.close()
        conn.close()


def _search_query(q: str) -> str:
    q = q.strip()
    if not q:
        raise HTTPException(status_code=400, detail="Escribí algo para buscar")
    return q[:SEARCH_QUERY_MAX_LENGTH]


@router.get("/search/tracks")
async def search_tracks(q: str = Query(""), user: dict = Depends(get_current_user)):
    async with httpx.AsyncClient(timeout=DEEZER_TIMEOUT) as client:
        data = await _deezer_get(client, "/search/track", {"q": _search_query(q), "limit": SEARCH_LIMIT})
    return {"results": [_track_info(t) for t in data.get("data", []) if t.get("id")]}


@router.get("/search/artists")
async def search_artists(q: str = Query(""), user: dict = Depends(get_current_user)):
    async with httpx.AsyncClient(timeout=DEEZER_TIMEOUT) as client:
        data = await _deezer_get(client, "/search/artist", {"q": _search_query(q), "limit": SEARCH_LIMIT})
    return {"results": [_artist_info(a) for a in data.get("data", []) if a.get("id")]}


@router.get("/tracks/{track_id}/preview")
async def track_preview(track_id: int, user: dict = Depends(get_current_user)):
    """Fresh preview URL for a Deezer track (they are signed and expire, so we don't store them)."""
    async with httpx.AsyncClient(timeout=DEEZER_TIMEOUT) as client:
        data = await _deezer_get(client, f"/track/{track_id}")
    if "error" in data:
        raise HTTPException(status_code=404, detail="No encontramos esa canción en Deezer")
    if not data.get("preview"):
        raise HTTPException(status_code=404, detail="Esta canción no tiene preview disponible")
    return {"previewUrl": data["preview"]}
