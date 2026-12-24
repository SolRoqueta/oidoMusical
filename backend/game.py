import os
import re
import time
import random
import unicodedata
import secrets
import asyncio
import logging

import httpx
import jwt
from fastapi import APIRouter, HTTPException, Depends, Query, WebSocket, WebSocketDisconnect, UploadFile, File, Form
from pydantic import BaseModel
from dotenv import load_dotenv

from auth import get_current_user, decode_login_token, create_room_invite_token, decode_room_invite_token
from database import get_connection
import game_results
import recognition
import achievements
from posts import can_view_post, parse_json_object
from notifications import notify
from social import send_pending_request, friend_offer_status

load_dotenv()

router = APIRouter(prefix="/game", tags=["game"])
logger = logging.getLogger("oido.game")

# In-memory session store
_sessions: dict[str, dict] = {}

# Deezer chart cache (per genre_id)
_chart_cache: dict[int, dict] = {}
CHART_CACHE_TTL = 600  # 10 minutes

# Deezer genre cache
_genre_cache: dict = {"data": None, "fetched_at": 0}
GENRE_CACHE_TTL = 3600  # 1 hour

# Multiplayer round timing
PREVIEW_SECONDS = 30  # Max listening time per round (Deezer previews are 30s)
THINK_SECONDS = 30    # Time the stopper has to type or hum the answer
RECONNECT_GRACE_SECONDS = 30  # How long a player who drops mid-game (or the creator, anytime) keeps their seat
ROOM_CLOSED_MESSAGE = "El creador cerró la sala"
# Seats for players who came through an invite link (#83); friends the creator invited are not capped.
MAX_ROOM_PLAYERS = 10
ROOM_FULL_MESSAGE = f"La sala está llena (máximo {MAX_ROOM_PLAYERS} jugadores)."

# Game modes the creator picks in the lobby: in person the song only plays on
# the creator's device, online it plays on everyone's.
MODE_IN_PERSON = "in_person"
MODE_ONLINE = "online"
ROOM_MODES = (MODE_IN_PERSON, MODE_ONLINE)

# App-level close code for rejections that retrying won't fix (the client must
# not reconnect). Error messages sent before it also carry "fatal": True.
WS_CLOSE_FATAL = 4000


def _cleanup_sessions():
    now = time.time()
    expired = [k for k, v in _sessions.items() if now - v["created_at"] > 300]
    for k in expired:
        del _sessions[k]
    stale = [uid for uid, run in _solo_runs.items() if now - run["updated_at"] > SOLO_RUN_TTL]
    for uid in stale:
        del _solo_runs[uid]


# ── Solo runs (#54) ──
#
# What a player did since they started playing solo, counted here as each round
# ends (the answers are validated by the server), so the result they can publish
# is real. Saved to game_results when they finish. In memory, like the sessions.

_solo_runs: dict[int, dict] = {}
SOLO_RUN_TTL = 6 * 3600  # an abandoned run is forgotten after this long


def _new_solo_run() -> dict:
    return {
        "hits": 0, "league_hits": 0, "rounds": 0, "streak": 0, "best_streak": 0,
        "pending": None, "pending_post": False, "played": [], "updated_at": time.time(),
    }


def _count_solo_round(run: dict, hit: bool):
    """`run["pending_post"]`: the round was a post's song (#58), known in advance, so its
    hit doesn't count for the weekly league."""
    run["rounds"] += 1
    if hit:
        run["hits"] += 1
        if not run.get("pending_post"):
            run["league_hits"] += 1
        run["streak"] += 1
        run["best_streak"] = max(run["best_streak"], run["streak"])
    else:
        run["streak"] = 0
    run["updated_at"] = time.time()


def _settle_pending_round(run: dict):
    """A round the player never answered or revealed counts as missed (so skipping bad rounds doesn't help)."""
    token = run["pending"]
    if token:
        _sessions.pop(token, None)
        run["pending"] = None
        _count_solo_round(run, False)


def _resolve_solo_round(user_id: int, session_token: str, hit: bool):
    run = _solo_runs.get(user_id)
    if run and run["pending"] == session_token:
        run["pending"] = None
        _count_solo_round(run, hit)


async def _finish_solo_run(user_id: int) -> dict | None:
    """Save the player's solo run and forget it. None if they played no round."""
    run = _solo_runs.pop(user_id, None)
    if not run:
        return None
    _settle_pending_round(run)
    if not run["rounds"]:
        return None
    row = {
        "user_id": user_id,
        "mode": game_results.MODE_SOLO,
        "score": run["hits"],
        "rounds": run["rounds"],
        "players": 1,
        "best_streak": run["best_streak"],
        "league_score": run.get("league_hits", 0),
    }
    try:
        (result_id,) = await asyncio.to_thread(game_results.save_results, [row])
    except Exception:
        # Keep the run so a retry can still save it (unless a new one started meanwhile)
        _solo_runs.setdefault(user_id, run)
        raise
    logger.info("solo run saved user_id=%s hits=%d rounds=%d", user_id, run["hits"], run["rounds"])
    return game_results.result_info(row, result_id)


async def _fetch_genres() -> list[dict]:
    now = time.time()
    if _genre_cache["data"] and (now - _genre_cache["fetched_at"]) < GENRE_CACHE_TTL:
        return _genre_cache["data"]

    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get("https://api.deezer.com/genre")
            resp.raise_for_status()
            data = resp.json()
    except Exception as e:
        if _genre_cache["data"]:
            logger.warning("Deezer genres request failed, using cache: %s", e)
            return _genre_cache["data"]
        logger.exception("Deezer genres request failed and there is no cache")
        raise HTTPException(status_code=502, detail=f"Error al obtener géneros de Deezer: {str(e)}")

    genres = []
    for g in data.get("data", []):
        if g.get("id") == 0:
            continue
        genres.append({
            "id": g["id"],
            "name": g.get("name", ""),
            "picture": g.get("picture_medium", "") or g.get("picture", ""),
        })

    if genres:
        _genre_cache["data"] = genres
        _genre_cache["fetched_at"] = now

    return genres


def _genre_name(genre_id: int | None) -> str | None:
    """Name of a Deezer genre from the cached list (None if unknown)."""
    for genre in _genre_cache["data"] or []:
        if genre["id"] == genre_id:
            return genre["name"][:50]
    return None


def _hit(mode: str, method: str, track_id: int | None, genre_id: int | None, seconds: float | None) -> dict:
    """A right answer for achievements.check(). A song whose answer the player can know
    beforehand (a post's song, a challenge) passes no genre and no seconds, so it only
    counts for the streak and the hums."""
    return {
        "mode": mode, "method": method, "track_id": track_id, "genre_id": genre_id or None,
        "genre": _genre_name(genre_id) if genre_id else None,
        "seconds": round(seconds, 1) if seconds is not None else None,
    }


async def _fetch_chart_tracks(genre_id: int = 0) -> list[dict]:
    now = time.time()
    cached = _chart_cache.get(genre_id)
    if cached and cached["data"] and (now - cached["fetched_at"]) < CHART_CACHE_TTL:
        return cached["data"]

    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(f"https://api.deezer.com/chart/{genre_id}/tracks?limit=50")
            resp.raise_for_status()
            data = resp.json()
    except Exception as e:
        if cached and cached["data"]:
            logger.warning("Deezer chart %s request failed, using cache: %s", genre_id, e)
            return cached["data"]
        logger.exception("Deezer chart %s request failed and there is no cache", genre_id)
        raise HTTPException(status_code=502, detail=f"Error al obtener canciones de Deezer: {str(e)}")

    tracks = []
    for t in data.get("data", []):
        preview = t.get("preview")
        if not preview:
            continue
        tracks.append({
            "id": t.get("id"),
            "title": t.get("title", ""),
            "artist": t.get("artist", {}).get("name", ""),
            "album": t.get("album", {}).get("title", ""),
            "cover": t.get("album", {}).get("cover_big", "") or t.get("album", {}).get("cover_medium", ""),
            "preview_url": preview,
        })

    if tracks:
        _chart_cache[genre_id] = {"data": tracks, "fetched_at": now}

    return tracks


PLAYED_MAX = 200  # ids remembered per solo run or room, oldest forgotten first


def _remember_played(played: list[int], track_id: int | None):
    if track_id is None:
        return
    played.append(track_id)
    del played[:-PLAYED_MAX]


def _pick_unplayed(tracks: list[dict], played: list[int]) -> dict:
    """A random track that hasn't sounded yet in this run or room (#100), remembered in `played`.

    Once the whole chart has sounded it starts over, but never with the song just played.
    """
    seen = set(played)
    candidates = [t for t in tracks if t.get("id") not in seen]
    if not candidates:
        last = played[-1] if played else None
        pool_ids = {t.get("id") for t in tracks}
        played[:] = [i for i in played if i not in pool_ids or i == last]
        candidates = [t for t in tracks if t.get("id") != last] or tracks
    track = random.choice(candidates)
    _remember_played(played, track.get("id"))
    return track


# ── Answers: typed (Deezer search) or hummed (ACRCloud) ──
#
# The client never gets the right answer. A typed answer is a Deezer track id
# the player picked from the search suggestions; a hummed answer is a recording
# the server sends to ACRCloud. Either way the server looks up the title and
# artist itself and compares them with the round's song.

SEARCH_LIMIT = 8
SEARCH_MAX_QUERY = 100
HUM_MAX_BYTES = 5 * 1024 * 1024  # 5 MB, same as /recognize

# Deezer tracks seen in search results, so validating a pick doesn't need
# another request. Cleared when it grows too big.
_track_cache: dict[int, dict] = {}
TRACK_CACHE_MAX = 5000

_PAREN_RE = re.compile(r"\s*[\(\[][^\)\]]*[\)\]]")
_DASH_SUFFIX_RE = re.compile(r"\s+-\s+.*$")
# Not "with": outside parentheses it's usually part of the title ("Dancing with
# Myself"); "(with X)" is already removed by _PAREN_RE.
_FEAT_RE = re.compile(r"\s+(feat\.?|ft\.?|featuring)\s+.*$", re.IGNORECASE)
_ARTIST_SPLIT_RE = re.compile(r"\s*(?:,|&|/|;|\bfeat\.?|\bft\.?|\bfeaturing\b|\bx\b)\s*", re.IGNORECASE)
_NON_ALNUM_RE = re.compile(r"[\W_]+")
_LATIN_MAX = 0x024F  # Latin letters end here; marks on other scripts are kept


def _normalize(text: str) -> str:
    """Lowercase, no Latin accents, only letters and digits (any script) separated by single spaces."""
    text = unicodedata.normalize("NFKD", text or "")
    kept = []
    for c in text:
        # Drop accents on Latin letters only: on kana, Cyrillic, etc. the mark
        # changes the letter (が is not か).
        if unicodedata.combining(c) and kept and ord(kept[-1]) <= _LATIN_MAX:
            continue
        kept.append(c)
    text = unicodedata.normalize("NFC", "".join(kept)).casefold()
    return _NON_ALNUM_RE.sub(" ", text).strip()


def _base_title(title: str) -> str:
    """Title without version notes such as "(Remastered 2011)", "[Live]", " - Radio Edit" or "feat. X"."""
    base = _FEAT_RE.sub("", _DASH_SUFFIX_RE.sub("", _PAREN_RE.sub("", title or "")))
    # Titles with no letters or digits at all ("!!!") compare as written
    return _normalize(base) or _normalize(title) or (title or "").strip().casefold()


def _artists_match(a: str, b: str) -> bool:
    """True if the two artist strings share an artist ("Queen" vs "Queen, David Bowie")."""
    na, nb = _normalize(a), _normalize(b)
    if not na or not nb:
        return False
    if na == nb:
        return True
    names_a = {_normalize(x) for x in _ARTIST_SPLIT_RE.split(a or "")} - {""}
    names_b = {_normalize(x) for x in _ARTIST_SPLIT_RE.split(b or "")} - {""}
    return bool(names_a & names_b)


def _same_song(song: dict, guess: dict) -> bool:
    """Whether `guess` ({id?, title, artist}) is the round's `song`.

    Same Deezer id, or same title (ignoring versions like "Remastered" or
    "Live") by a shared artist, so another edition of the song also counts.
    """
    if song.get("id") and guess.get("id") and song["id"] == guess["id"]:
        return True
    return _base_title(song.get("title", "")) == _base_title(guess.get("title", "")) and _artists_match(
        song.get("artist", ""), guess.get("artist", "")
    )


def _remember_track(track: dict):
    if len(_track_cache) >= TRACK_CACHE_MAX:
        _track_cache.clear()
    _track_cache[track["id"]] = {"id": track["id"], "title": track["title"], "artist": track["artist"]}


def _guess_info(guess: dict | None) -> dict | None:
    if not guess:
        return None
    return {"title": guess.get("title", ""), "artist": guess.get("artist", "")}


async def _search_tracks(query: str) -> list[dict]:
    """Deezer search (it tolerates typos). One result per song, at most SEARCH_LIMIT."""
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get("https://api.deezer.com/search", params={"q": query, "limit": 25})
            resp.raise_for_status()
            data = resp.json()
    except Exception as e:
        logger.warning("Deezer search failed: %s", e)
        raise HTTPException(status_code=502, detail="No se pudo buscar canciones")

    results: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for t in data.get("data", []) or []:
        if not t.get("id"):
            continue
        item = {
            "id": t["id"],
            "title": t.get("title", ""),
            "artist": (t.get("artist") or {}).get("name", ""),
            "cover": (t.get("album") or {}).get("cover_small", ""),
        }
        key = (_base_title(item["title"]), _normalize(item["artist"]))
        if key in seen:
            continue
        seen.add(key)
        _remember_track(item)
        results.append(item)
        if len(results) >= SEARCH_LIMIT:
            break
    return results


async def _lookup_track(track_id: int) -> dict | None:
    """Title and artist of a Deezer track, or None if it can't be found."""
    cached = _track_cache.get(track_id)
    if cached:
        return cached
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(f"https://api.deezer.com/track/{track_id}")
            resp.raise_for_status()
            data = resp.json()
    except Exception as e:
        logger.warning("Deezer track %s lookup failed: %s", track_id, e)
        return None
    if not isinstance(data, dict) or data.get("error") or not data.get("id"):
        return None
    track = {"id": data["id"], "title": data.get("title", ""), "artist": (data.get("artist") or {}).get("name", "")}
    _remember_track(track)
    return track


async def _fetch_track(track_id: int) -> dict | None:
    """A Deezer track in the chart-track shape, with a fresh preview URL. None if it can't be played."""
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(f"https://api.deezer.com/track/{track_id}")
            resp.raise_for_status()
            data = resp.json()
    except Exception as e:
        logger.warning("Deezer track %s request failed: %s", track_id, e)
        return None
    if not isinstance(data, dict) or data.get("error") or not data.get("id") or not data.get("preview"):
        return None
    album = data.get("album") or {}
    return {
        "id": data["id"],
        "title": data.get("title", ""),
        "artist": (data.get("artist") or {}).get("name", ""),
        "album": album.get("title", ""),
        "cover": album.get("cover_big", "") or album.get("cover_medium", ""),
        "preview_url": data["preview"],
    }


def _post_song(user_id: int, post_id: int) -> tuple[int, int]:
    """(Deezer id, author id) of a song post the user can see, to play it (#58).

    404 if the post doesn't exist or they can't see it (can_view_post), 400 if it
    isn't a song or Deezer had no match for it.
    """
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        post = can_view_post(cursor, user_id, post_id)
        if not post:
            raise HTTPException(status_code=404, detail="Publicación no encontrada")
        cursor.execute("SELECT payload FROM posts WHERE id = %s", (post_id,))
        row = cursor.fetchone()
    finally:
        cursor.close()
        conn.close()
    deezer_id = parse_json_object(row["payload"]).get("deezerId") if row and post["type"] == "song" else None
    if not isinstance(deezer_id, int) or isinstance(deezer_id, bool) or deezer_id <= 0:
        raise HTTPException(status_code=400, detail="Esta canción no se puede jugar")
    return deezer_id, post["user_id"]


async def _read_hum(audio: UploadFile) -> bytes:
    content = await audio.read(HUM_MAX_BYTES + 1)
    if len(content) > HUM_MAX_BYTES:
        raise HTTPException(status_code=413, detail="La grabación es demasiado grande (máximo 5 MB)")
    if not content:
        raise HTTPException(status_code=400, detail="La grabación está vacía")
    if len(content) < recognition.MIN_AUDIO_BYTES:
        raise HTTPException(status_code=400, detail=recognition.TOO_SHORT_MESSAGE)
    return content


async def _identify_hum(content: bytes, audio: UploadFile, user_id: int) -> list[dict]:
    """ACRCloud matches for a hummed answer. Service problems raise HTTPException (not counted as an answer)."""
    try:
        return await recognition.identify(
            content, audio.filename or "audio", audio.content_type or "application/octet-stream", user_id,
        )
    except recognition.RecognitionNotConfigured:
        raise HTTPException(status_code=503, detail="El reconocimiento por tarareo no está disponible")
    except recognition.AudioTooShort:
        raise HTTPException(status_code=400, detail=recognition.TOO_SHORT_MESSAGE)
    except recognition.RecognitionLimitReached as e:
        raise HTTPException(status_code=429, detail=str(e))
    except recognition.RecognitionError:
        raise HTTPException(status_code=502, detail="No se pudo analizar el tarareo. Probá de nuevo o escribí el nombre")


# ── Existing REST endpoints (kept for single-player backwards compat) ──

@router.get("/genres")
async def get_genres(user: dict = Depends(get_current_user)):
    genres = await _fetch_genres()
    return {"genres": genres}


MAX_GENRES = 30  # Deezer has ~25 genres; caps the query list


@router.get("/song")
async def get_song(
    genre_ids: list[int] = Query([], max_length=MAX_GENRES),
    genre_id: int = Query(0),
    new_run: bool = Query(False),
    post_id: int | None = Query(None),
    user: dict = Depends(get_current_user),
):
    """Random song from one of the chosen genres (`genre_ids` can be repeated).

    No genres (or only 0) means all genres. `genre_id` is the old single-genre
    parameter, still accepted for older clients. `new_run` starts a new solo run
    (the previous one, if any, is saved); otherwise the song joins the current run.
    `post_id` plays the song of a post the user can see instead (#58).
    """
    _cleanup_sessions()
    if new_run:
        try:
            await _finish_solo_run(user["id"])
        except Exception:
            # Losing an unfinished run must not stop the new one
            logger.exception("could not save the previous solo run of user_id=%s", user["id"])
            _solo_runs.pop(user["id"], None)

    genre = 0
    if post_id is not None:
        deezer_id, _ = await asyncio.to_thread(_post_song, user["id"], post_id)
        track = await _fetch_track(deezer_id)
        if track is None:
            raise HTTPException(status_code=502, detail="No se pudo cargar la canción de la publicación")
        run = _solo_runs.setdefault(user["id"], _new_solo_run())
        _remember_played(run["played"], track.get("id"))
    else:
        chosen = [g for g in genre_ids if g] or ([genre_id] if genre_id else [])
        genre = random.choice(chosen) if chosen else 0
        tracks = await _fetch_chart_tracks(genre)
        if not tracks:
            raise HTTPException(status_code=503, detail="No hay canciones disponibles")
        run = _solo_runs.setdefault(user["id"], _new_solo_run())
        track = _pick_unplayed(tracks, run["played"])

    token = secrets.token_urlsafe(32)
    _sessions[token] = {
        "id": track.get("id"),
        "title": track["title"],
        "artist": track["artist"],
        "album": track["album"],
        "cover": track["cover"],
        "preview_url": track["preview_url"],
        "user_id": user["id"],
        "genre_id": genre,
        "created_at": time.time(),
    }
    _settle_pending_round(run)
    run["pending"] = token
    run["pending_post"] = post_id is not None

    return {
        "sessionToken": token,
        "previewUrl": track["preview_url"],
        "humEnabled": recognition.is_configured(),
    }


@router.get("/search")
async def search_songs(q: str = Query("", max_length=SEARCH_MAX_QUERY), user: dict = Depends(get_current_user)):
    """Suggestions while typing an answer: [{id, title, artist, cover}]."""
    query = q.strip()
    if len(query) < 2:
        return {"results": []}
    return {"results": await _search_tracks(query)}


def _user_session(session_token: str, user: dict) -> dict:
    """The solo session, only if it belongs to `user`."""
    session = _sessions.get(session_token)
    if not session or session.get("user_id") != user["id"]:
        raise HTTPException(status_code=404, detail="Sesion de juego no encontrada o expirada")
    return session


def _end_session(session_token: str):
    """Close the session after an answer. Raises 404 if another request already did."""
    if _sessions.pop(session_token, None) is None:
        raise HTTPException(status_code=404, detail="Sesion de juego no encontrada o expirada")


def _session_song(session: dict) -> dict:
    return {
        "title": session["title"],
        "artist": session["artist"],
        "album": session["album"],
        "cover": session["cover"],
    }


def _known_round(user_id: int, session_token: str) -> bool:
    """The round is a post's song (run["pending_post"]), whose answer the player knows.
    Call it before _resolve_solo_round; a round that isn't the run's pending one counts as known."""
    run = _solo_runs.get(user_id)
    return not run or run["pending"] != session_token or bool(run.get("pending_post"))


async def _solo_hit(user_id: int, session: dict, method: str, answered_at: float, known: bool) -> list[dict]:
    """Record a right solo answer; returns the achievements it unlocked. The seconds
    go from the song being handed out to the answer arriving (loading time included)."""
    if known:
        hit = _hit(game_results.MODE_SOLO, method, session.get("id"), None, None)
    else:
        seconds = answered_at - session["created_at"]
        hit = _hit(game_results.MODE_SOLO, method, session.get("id"), session.get("genre_id"), seconds)
    return await achievements.check_safely(user_id, hit)


class AnswerBody(BaseModel):
    sessionToken: str
    trackId: int


@router.post("/answer")
async def answer_song(body: AnswerBody, user: dict = Depends(get_current_user)):
    """Typed answer: the Deezer track the player picked from the suggestions."""
    answered_at = time.time()
    session = _user_session(body.sessionToken, user)
    guess = await _lookup_track(body.trackId)
    if guess is None:
        # Not counted: the player can pick again
        raise HTTPException(status_code=502, detail="No se pudo validar la respuesta. Probá de nuevo")
    _end_session(body.sessionToken)
    correct = _same_song(session, guess)
    known = _known_round(user["id"], body.sessionToken)
    _resolve_solo_round(user["id"], body.sessionToken, correct)
    logger.info("solo answer user_id=%s correct=%s", user["id"], correct)
    unlocked = await _solo_hit(user["id"], session, "typed", answered_at, known) if correct else []
    return {"correct": correct, "song": _session_song(session), "guess": _guess_info(guess), "achievements": unlocked}


@router.post("/hum")
async def hum_song(
    sessionToken: str = Form(...),
    audio: UploadFile = File(...),
    user: dict = Depends(get_current_user),
):
    """Hummed answer: correct if ACRCloud recognizes the round's song in the recording."""
    answered_at = time.time()
    session = _user_session(sessionToken, user)
    content = await _read_hum(audio)
    matches = await _identify_hum(content, audio, user["id"])
    _end_session(sessionToken)
    correct = any(_same_song(session, m) for m in matches)
    known = _known_round(user["id"], sessionToken)
    _resolve_solo_round(user["id"], sessionToken, correct)
    logger.info("solo hum user_id=%s matches=%d correct=%s", user["id"], len(matches), correct)
    unlocked = await _solo_hit(user["id"], session, "hum", answered_at, known) if correct else []
    return {
        "correct": correct,
        "song": _session_song(session),
        "heard": _guess_info(matches[0]) if matches and not correct else None,
        "achievements": unlocked,
    }


@router.post("/reveal")
async def reveal_song(
    sessionToken: str = Query(...),
    user: dict = Depends(get_current_user),
):
    session = _user_session(sessionToken, user)
    _end_session(sessionToken)
    _resolve_solo_round(user["id"], sessionToken, False)
    return {"song": _session_song(session)}


@router.post("/solo/finish")
async def finish_solo(user: dict = Depends(get_current_user)):
    """End the solo run: saves it and returns {result} to offer publishing it (null if
    no round was played), and {achievements} it unlocked."""
    result = await _finish_solo_run(user["id"])
    unlocked = await achievements.check_safely(user["id"]) if result else []
    return {"result": result, "achievements": unlocked}


# ── Multiplayer WebSocket ──

def _authenticate_ws(token: str) -> dict | None:
    """Authenticate a WebSocket connection using a JWT token."""
    try:
        return decode_login_token(token)
    except jwt.InvalidTokenError:
        return None


class PlayerConnection:
    def __init__(self, ws: WebSocket, user_id: int, username: str, role: str):
        self.ws = ws
        self.user_id = user_id
        self.username = username
        self.role = role
        self.score = 0
        self.can_stop = True      # Can press PARAR this round
        self.has_stopped = False   # Currently in THINKING (pressed PARAR)
        self.connected = True      # False while waiting for a reconnect mid-game
        self.grace_task: asyncio.Task | None = None


class RoomState:
    """Game room managing all connected players."""

    LOBBY = "LOBBY"
    PLAYING = "PLAYING"
    THINKING = "THINKING"
    ROUND_END = "ROUND_END"

    def __init__(
        self, room_id: str, creator_id: int, creator_username: str, invited_ids: set[int],
        first_track_id: int | None = None,
    ):
        self.room_id = room_id
        self.creator_id = creator_id
        self.creator_username = creator_username
        self.invited_ids = invited_ids
        # Users who got access through an invite link (#83), the ones MAX_ROOM_PLAYERS applies to.
        self.link_ids: set[int] = set()
        self.created_at = time.time()
        self.state: str = self.LOBBY
        self.players: dict[int, PlayerConnection] = {}
        self.current_song: dict | None = None
        self.stopper_id: int | None = None
        self.selected_genres: list[int] = []
        # Genre the current song was picked from (0: all genres or a challenge's song),
        # and whether it's a challenge's song (its answer is known, see _hit).
        self.current_genre: int = 0
        self.current_is_challenge: bool = False
        self.mode: str = MODE_ONLINE
        self._think_timer: asyncio.Task | None = None
        self._play_timer: asyncio.Task | None = None
        # Listening time already consumed this round, and when playback last resumed
        # (None while paused). Used so the round never exceeds PREVIEW_SECONDS.
        self.listened_seconds: float = 0.0
        self.resumed_at: float | None = None
        # True while the stopper's answer is being checked (Deezer lookup or
        # ACRCloud), so a second answer can't race it.
        self.answer_pending: bool = False
        # Think time left while the clock is paused to analyze a hum, else None.
        self.think_paused_remaining: float | None = None
        # When the current stopper pressed PARAR, and the last round_won/round_lost
        # message. Both are only used to sync a player who reconnects.
        self.think_started_at: float | None = None
        self.last_round_msg: dict | None = None
        # The game being played (from start until back to the lobby or the room
        # closes): groups its results in game_results, and its finished rounds.
        # None in the lobby or once the results were recorded.
        self.game_key: str | None = None
        self.rounds_played: int = 0
        # Deezer id of a post's song to play as the first round (a challenge, #58).
        # Used once, by the first song of the first game.
        self.first_track_id: int | None = first_track_id
        # Deezer ids already played in this room, so a song doesn't repeat (#100)
        self.played_ids: list[int] = []

    # ── Player management ──

    async def add_player(self, pc: PlayerConnection) -> PlayerConnection | None:
        """Register a connection. Returns the player now in the room, or None if rejected.

        A user who is already in the room (reconnecting mid-game, or a second
        tab) takes over their seat in any state and keeps their score. New
        users can only join in the lobby.
        """
        existing = self.players.get(pc.user_id)
        if existing:
            was_disconnected = not existing.connected
            old_ws = existing.ws
            existing.ws = pc.ws
            existing.connected = True
            if existing.grace_task and not existing.grace_task.done():
                existing.grace_task.cancel()
            existing.grace_task = None
            if old_ws is not pc.ws:
                # Another tab of the same user: close it for good so the two don't fight.
                await _reject_ws(old_ws, "Abriste la sala en otra pestaña", fatal=True)
            logger.info("room=%s user_id=%s reconnected (state=%s)", self.room_id, pc.user_id, self.state)
            await existing.ws.send_json(self._state_msg(existing))
            if was_disconnected:
                await self._notify_others("reconnected", existing)
            await self.broadcast_player_list()
            return existing

        if self.state != self.LOBBY:
            await _reject_ws(pc.ws, "La partida ya comenzó. Espera a que vuelvan al lobby.", fatal=True)
            return None
        if pc.user_id in self.link_ids and len(self.players) >= MAX_ROOM_PLAYERS:
            await _reject_ws(pc.ws, ROOM_FULL_MESSAGE, fatal=True)
            return None
        self.players[pc.user_id] = pc
        logger.info("room=%s user_id=%s joined (%d players)", self.room_id, pc.user_id, len(self.players))
        await pc.ws.send_json(self._state_msg(pc))
        await self._notify_others("joined", pc)
        await self.broadcast_player_list()
        return pc

    async def remove_player(self, user_id: int, ws: WebSocket):
        """Handle a dropped connection.

        In the lobby a player leaves right away. Mid-game, and the creator in
        any state, they stay in the room as disconnected (keeping their score)
        for RECONNECT_GRACE_SECONDS, so a reload doesn't kick them or close the room.
        """
        pc = self.players.get(user_id)
        # Only act if the WebSocket matches (avoids removing a newer reconnection)
        if not pc or pc.ws is not ws or not pc.connected:
            return

        if self.state == self.LOBBY and user_id != self.creator_id:
            await self._drop_player(user_id)
            return

        pc.connected = False
        pc.grace_task = asyncio.create_task(self._grace_timeout(user_id))
        logger.info("room=%s user_id=%s disconnected, waiting %ds for reconnect", self.room_id, user_id, RECONNECT_GRACE_SECONDS)
        await self._notify_others("disconnected", pc)
        # If the stopper disconnected during THINKING, it counts as a wrong answer
        if self.state == self.THINKING and self.stopper_id == user_id:
            await self._wrong_answer(user_id, "disconnect", username=pc.username)
        if self.players:
            await self.broadcast_player_list()

    async def _grace_timeout(self, user_id: int):
        try:
            await asyncio.sleep(RECONNECT_GRACE_SECONDS)
        except asyncio.CancelledError:
            return
        pc = self.players.get(user_id)
        if not pc or pc.connected:
            return
        pc.grace_task = None  # don't cancel ourselves while dropping
        logger.info("room=%s user_id=%s did not reconnect in time", self.room_id, user_id)
        if user_id == self.creator_id:
            await self.close()
            return
        await self._drop_player(user_id, "timeout")

    async def player_leave(self, user_id: int):
        """Explicit leave (the player left the room screen): no grace period.

        If the creator leaves, the room closes for everyone.
        """
        if user_id not in self.players:
            return
        if user_id == self.creator_id:
            await self.close()
            return
        await self._drop_player(user_id)

    async def close(self, message: str = ROOM_CLOSED_MESSAGE):
        """Close the room: notify everyone, disconnect them and forget the room.

        Mid-game, everyone's result is recorded first and sent to them (game_result).
        """
        pending = self._take_results(list(self.players.values()))
        await self._save_and_send_results(pending)
        sockets = [pc.ws for pc in self.players.values() if pc.connected]
        await self.broadcast({"type": "room_closed", "message": message})
        self._reset()
        rooms.pop(self.room_id, None)
        logger.info("room=%s closed", self.room_id)
        # Close in the background: each close waits for the client's handshake.
        for ws in sockets:
            task = asyncio.create_task(_close_quietly(ws, WS_CLOSE_FATAL))
            _background_tasks.add(task)
            task.add_done_callback(_background_tasks.discard)

    async def _drop_player(self, user_id: int, event: str = "left"):
        """Remove a player from the room for good.

        `event` is what the others are told: "left", or "timeout" when a
        disconnected player didn't come back within the grace period.
        Mid-game their result is recorded (and sent to them if still connected).
        """
        pc = self.players.get(user_id)
        if not pc:
            return
        pending = self._take_results([pc], finished=False)
        self.players.pop(user_id, None)
        if pc.grace_task and not pc.grace_task.done():
            pc.grace_task.cancel()
        logger.info("room=%s user_id=%s left (%d players)", self.room_id, user_id, len(self.players))
        await self._save_and_send_results(pending)
        await self._notify_others(event, pc)

        # If the stopper left during THINKING, it counts as a wrong answer
        if self.state == self.THINKING and self.stopper_id == user_id:
            await self._wrong_answer(user_id, "disconnect", username=pc.username)
        # If no players left, clean up
        if not self.players:
            self._reset()
            rooms.pop(self.room_id, None)
            logger.info("room=%s removed (no players left)", self.room_id)
            return
        await self.broadcast_player_list()

    # ── Broadcast helpers ──

    async def broadcast(self, msg: dict, exclude: int | None = None):
        # Copy: players can change while awaiting a send.
        for pc in list(self.players.values()):
            if not pc.connected or pc.user_id == exclude:
                continue
            try:
                await pc.ws.send_json(msg)
            except Exception as e:
                # The socket's own handler will notice the disconnect and call
                # remove_player, which keeps the seat during the grace period.
                logger.info("room=%s user_id=%s send failed: %s", self.room_id, pc.user_id, e)

    def _players_data(self) -> list[dict]:
        return [
            {
                "id": pc.user_id,
                "username": pc.username,
                "isCreator": pc.user_id == self.creator_id,
                "score": pc.score,
                "canStop": pc.can_stop,
                "connected": pc.connected,
            }
            for pc in self.players.values()
        ]

    async def broadcast_player_list(self):
        await self.broadcast({"type": "players", "players": self._players_data()})

    async def _notify_others(self, event: str, pc: PlayerConnection):
        """Tell everyone else that `pc` joined, left, disconnected, came back or timed out.

        Clients show it as a temporary notification; the player list itself
        still comes from the `players` broadcast.
        """
        await self.broadcast({
            "type": "player_event",
            "event": event,
            "userId": pc.user_id,
            "username": pc.username,
        }, exclude=pc.user_id)

    def _state_msg(self, pc: PlayerConnection) -> dict:
        """Full snapshot sent on (re)join, so the client can render the current phase."""
        msg = {
            "type": "state", "state": self.state, "players": self._players_data(), "mode": self.mode,
            "challenge": self.first_track_id is not None,
        }
        now = time.time()
        if self.state in (self.PLAYING, self.THINKING, self.ROUND_END) and self.current_song:
            msg["previewUrl"] = self.current_song["preview_url"]
        if self.state == self.PLAYING and self.current_song:
            listened = self.listened_seconds
            if self.resumed_at is not None:
                listened += now - self.resumed_at
            msg["offset"] = min(listened, PREVIEW_SECONDS)
        elif self.state == self.THINKING:
            stopper = self.players.get(self.stopper_id)
            msg["stopperId"] = self.stopper_id
            msg["stopperName"] = stopper.username if stopper else None
            msg["thinkRemaining"] = self._think_remaining()
            msg["thinkSeconds"] = THINK_SECONDS
            msg["checking"] = self.think_paused_remaining is not None
            msg["humEnabled"] = recognition.is_configured()
        elif self.state == self.ROUND_END and self.last_round_msg:
            msg["round"] = self.last_round_msg
        return msg

    # ── Game flow ──

    async def set_mode(self, mode: str):
        """Creator picks in person / online. Only while in the lobby."""
        if self.state != self.LOBBY or mode not in ROOM_MODES or mode == self.mode:
            return
        self.mode = mode
        logger.info("room=%s mode=%s", self.room_id, mode)
        await self.broadcast({"type": "mode", "mode": mode})

    async def start_game(self, genre_ids: list[int]):
        if self.state != self.LOBBY:
            return
        self.selected_genres = genre_ids
        self.state = self.PLAYING
        self._clear_song()
        self.game_key = secrets.token_hex(16)
        self.rounds_played = 0
        logger.info("room=%s game started: players=%d genres=%s", self.room_id, len(self.players), genre_ids or "all")
        # Reset scores for a new game
        for pc in self.players.values():
            pc.score = 0
            pc.can_stop = True
            pc.has_stopped = False
        await self._load_and_send_song()

    async def _load_and_send_song(self):
        """Load a random song from selected genres (or the challenge's song) and broadcast to all players."""
        genre_id = random.choice(self.selected_genres) if self.selected_genres else 0
        first = None
        first_id = self.first_track_id
        if first_id is not None:
            first = await _fetch_track(first_id)
            if first is None:
                logger.warning("room=%s challenge track %s unavailable, playing a random one", self.room_id, first_id)
        if first is not None:
            tracks = [first]
        else:
            try:
                tracks = await _fetch_chart_tracks(genre_id)
            except HTTPException:
                tracks = []
        # back_to_lobby may have run while waiting for Deezer
        if self.state != self.PLAYING:
            return
        # The challenge is used up only now, so a round dropped above keeps it for the next start
        if first_id is not None:
            self.first_track_id = None
        if not tracks:
            logger.error("room=%s no tracks available for genre %s", self.room_id, genre_id)
            # Take before LOBBY: _take_results records nothing in the lobby
            pending = self._take_results(list(self.players.values()))
            await self.broadcast({"type": "error", "message": "No hay canciones disponibles"})
            self.state = self.LOBBY
            await self._save_and_send_results(pending)
            return

        if first is not None:
            track = first
            _remember_played(self.played_ids, track.get("id"))
        else:
            track = _pick_unplayed(tracks, self.played_ids)
        self.current_song = track
        self.current_genre = 0 if first is not None else genre_id
        self.current_is_challenge = first is not None
        self.stopper_id = None
        self.listened_seconds = 0.0
        self.resumed_at = time.time()

        await self.broadcast({
            "type": "game_start",
            "previewUrl": track["preview_url"],
        })

        # Start the play timer (backend safety net)
        self._cancel_play_timer()
        self._play_timer = asyncio.create_task(self._play_timeout(PREVIEW_SECONDS))

    async def _resume_playback(self, msg: dict):
        """Resume the song where it was paused and broadcast `msg` with the offset.

        The play timer only gets the remaining listening time, so a round never
        lasts more than PREVIEW_SECONDS of audio in total.
        """
        self.resumed_at = time.time()
        remaining = max(PREVIEW_SECONDS - self.listened_seconds, 0)
        self._cancel_play_timer()
        if remaining <= 0:
            self.resumed_at = None
            self.state = self.ROUND_END
            await self._broadcast_round_end(self._round_lost_msg())
            return

        msg["offset"] = self.listened_seconds
        await self.broadcast(msg)
        self._play_timer = asyncio.create_task(self._play_timeout(remaining))

    async def player_stop(self, user_id: int):
        # current_song is None while the next song is still loading
        if self.state != self.PLAYING or self.current_song is None:
            return
        pc = self.players.get(user_id)
        if not pc or not pc.can_stop:
            return

        self._cancel_play_timer()
        if self.resumed_at is not None:
            self.listened_seconds += time.time() - self.resumed_at
            self.resumed_at = None
        self.state = self.THINKING
        self.stopper_id = user_id
        self.think_started_at = time.time()
        pc.has_stopped = True

        self.answer_pending = False
        self.think_paused_remaining = None

        # Notify everyone that someone stopped; the stopper types or hums the answer
        await self.broadcast({
            "type": "player_stopped",
            "userId": user_id,
            "username": pc.username,
            "thinkSeconds": THINK_SECONDS,
            "humEnabled": recognition.is_configured(),
        })

        # Start the think timer
        self._cancel_think_timer()
        self._think_timer = asyncio.create_task(self._think_timeout(THINK_SECONDS))

    def _can_answer(self, user_id: int) -> bool:
        return (
            self.state == self.THINKING
            and self.stopper_id == user_id
            and self.current_song is not None
            and not self.answer_pending
            and user_id in self.players
        )

    def _still_answering(self, user_id: int, song: dict) -> bool:
        """After awaiting a check: the same stopper is still answering the same song."""
        return self.state == self.THINKING and self.stopper_id == user_id and self.current_song is song

    def _answer_seconds(self) -> float:
        """Seconds since the song started: what was listened plus the think time used."""
        return self.listened_seconds + THINK_SECONDS - self._think_remaining()

    def _think_remaining(self) -> float:
        if self.think_paused_remaining is not None:
            return self.think_paused_remaining
        started = self.think_started_at or time.time()
        return max(THINK_SECONDS - (time.time() - started), 0)

    async def player_answer(self, user_id: int, track_id: int):
        """Typed answer: the Deezer track the stopper picked from the suggestions."""
        if not self._can_answer(user_id):
            return
        seconds = self._answer_seconds()
        song = self.current_song
        self.answer_pending = True
        try:
            guess = await _lookup_track(track_id)
        finally:
            # If the turn moved on, the flag now belongs to the next stopper
            if self._still_answering(user_id, song):
                self.answer_pending = False
        if not self._still_answering(user_id, song):
            return
        pc = self.players[user_id]
        if guess is None:
            if self._think_remaining() <= 0:
                # The clock ran out during the lookup (and skipped the timeout for it)
                await self._wrong_answer(user_id, "timeout")
                return
            # Not counted: the stopper can pick again while there's time left
            try:
                await pc.ws.send_json({"type": "error", "message": "No se pudo validar la respuesta. Probá de nuevo"})
            except Exception:
                pass
            return
        if _same_song(song, guess):
            await self._right_answer(pc, "typed", seconds)
        else:
            logger.info("room=%s user_id=%s answered wrong", self.room_id, user_id)
            await self._wrong_answer(user_id, "wrong", guess=_guess_info(guess))

    async def player_hum(self, user_id: int, content: bytes, audio: UploadFile) -> bool:
        """Hummed answer, from the REST endpoint. Returns whether it was right.

        The think clock pauses while ACRCloud analyzes the recording. If the
        service fails it isn't counted: the clock resumes so the stopper can
        type the answer (the HTTPException reaches the client).
        """
        if not self._can_answer(user_id):
            raise HTTPException(status_code=409, detail="No es tu turno para responder")
        seconds = self._answer_seconds()
        song = self.current_song
        pc = self.players[user_id]
        self.answer_pending = True
        self.think_paused_remaining = self._think_remaining()
        self._cancel_think_timer()
        await self.broadcast({"type": "answer_checking", "userId": user_id, "username": pc.username})
        try:
            matches = await _identify_hum(content, audio, user_id)
        except HTTPException:
            if self._still_answering(user_id, song):
                await self._resume_think()
            raise
        finally:
            # If the turn moved on, the flag now belongs to the next stopper
            if self._still_answering(user_id, song):
                self.answer_pending = False
        if not self._still_answering(user_id, song):
            raise HTTPException(status_code=409, detail="La ronda ya cambió")
        self.think_paused_remaining = None
        if any(_same_song(song, m) for m in matches):
            await self._right_answer(pc, "hum", seconds)
            return True
        logger.info("room=%s user_id=%s hummed wrong (%d matches)", self.room_id, user_id, len(matches))
        await self._wrong_answer(user_id, "hum", guess=_guess_info(matches[0]) if matches else None)
        return False

    async def _resume_think(self):
        """Restart the think clock after a hum couldn't be analyzed."""
        remaining = self.think_paused_remaining if self.think_paused_remaining is not None else THINK_SECONDS
        self.think_paused_remaining = None
        self.think_started_at = time.time() - (THINK_SECONDS - remaining)
        self._cancel_think_timer()
        self._think_timer = asyncio.create_task(self._think_timeout(remaining))
        await self.broadcast({"type": "answer_resume", "thinkRemaining": remaining})

    async def _right_answer(self, pc: PlayerConnection, method: str, seconds: float):
        known = self.current_is_challenge
        self._check_achievements(pc, _hit(
            self.mode, method, (self.current_song or {}).get("id"), self.current_genre, None if known else seconds,
        ))
        self._cancel_think_timer()
        pc.score += 1
        pc.has_stopped = False
        self.stopper_id = None
        self.think_paused_remaining = None
        self.state = self.ROUND_END
        logger.info("room=%s user_id=%s answered right by %s (score=%d)", self.room_id, pc.user_id, method, pc.score)
        await self._broadcast_round_end({
            "type": "round_won",
            "song": self._song_info(),
            "winnerId": pc.user_id,
            "winnerName": pc.username,
            "method": method,
            "scores": self._scores_list(),
        })

    async def _wrong_answer(self, user_id: int, reason: str, username: str | None = None, guess: dict | None = None):
        """The stopper failed (wrong song, hum not recognized, timeout, gave up or disconnected).

        `guess` is the song they answered (or ACRCloud heard), shown to everyone.

        They lose their PARAR for this round. If someone else can still stop,
        the song resumes where it was paused; otherwise the round is lost.
        """
        self._cancel_think_timer()
        self.think_paused_remaining = None
        pc = self.players.get(user_id)
        if pc:
            pc.can_stop = False
            pc.has_stopped = False
            username = pc.username
        self.stopper_id = None

        if any(p.can_stop for p in self.players.values()):
            self.state = self.PLAYING
            await self.broadcast_player_list()
            await self._resume_playback({
                "type": "answer_wrong",
                "userId": user_id,
                "username": username,
                "reason": reason,
                "guess": guess,
            })
            return

        self.state = self.ROUND_END
        await self._broadcast_round_end(self._round_lost_msg(userId=user_id, username=username, reason=reason, guess=guess))

    async def player_keep_listening(self, user_id: int):
        if self.state != self.THINKING or self.stopper_id != user_id:
            return
        pc = self.players.get(user_id)
        if not pc:
            return

        self._cancel_think_timer()
        pc.can_stop = False
        pc.has_stopped = False
        self.stopper_id = None
        self.think_paused_remaining = None
        self.state = self.PLAYING

        await self.broadcast_player_list()
        await self._resume_playback({
            "type": "keep_listening",
            "userId": user_id,
            "username": pc.username,
        })

    async def player_give_up(self, user_id: int):
        if self.state != self.THINKING or self.stopper_id != user_id:
            return
        await self._wrong_answer(user_id, "give_up")

    async def next_round(self):
        if self.state != self.ROUND_END:
            return
        self.state = self.PLAYING
        self._clear_song()
        for pc in self.players.values():
            pc.can_stop = True
            pc.has_stopped = False
        await self.broadcast_player_list()
        await self._load_and_send_song()

    async def back_to_lobby(self):
        pending = self._take_results(list(self.players.values()))
        self._cancel_think_timer()
        self._cancel_play_timer()
        self.state = self.LOBBY
        self.current_song = None
        self.stopper_id = None
        self.listened_seconds = 0.0
        self.resumed_at = None
        self.answer_pending = False
        self.think_paused_remaining = None
        self.last_round_msg = None
        for pc in self.players.values():
            pc.can_stop = True
            pc.has_stopped = False
        await self.broadcast({"type": "back_to_lobby"})
        await self._save_and_send_results(pending)
        # In the lobby there is no grace period: whoever is still waiting to
        # reconnect leaves now, so they don't show up or join the next game.
        for uid in [pc.user_id for pc in self.players.values() if not pc.connected]:
            pc = self.players.get(uid)
            # Re-check: they may have reconnected while a previous drop awaited.
            if pc and not pc.connected:
                await self._drop_player(uid)
        await self.broadcast_player_list()

    # ── Timers ──

    async def _think_timeout(self, delay: float):
        """Thinking timer. If it expires without an answer, it counts as wrong."""
        try:
            await asyncio.sleep(delay)
        except asyncio.CancelledError:
            return

        # Detach this task first so _wrong_answer doesn't cancel it mid-broadcast
        self._think_timer = None
        # A typed answer being looked up wins over the clock (the lookup is quick)
        if self.state != self.THINKING or self.stopper_id is None or self.answer_pending:
            return
        await self._wrong_answer(self.stopper_id, "timeout")

    async def _play_timeout(self, delay: float):
        """Play timer. If nobody stops before `delay` seconds, reveal the song."""
        try:
            await asyncio.sleep(delay)
        except asyncio.CancelledError:
            return

        if self.state != self.PLAYING:
            return

        self.resumed_at = None
        self.state = self.ROUND_END
        await self._broadcast_round_end(self._round_lost_msg())

    def _cancel_think_timer(self):
        if self._think_timer and not self._think_timer.done():
            self._think_timer.cancel()
        self._think_timer = None

    def _cancel_play_timer(self):
        if self._play_timer and not self._play_timer.done():
            self._play_timer.cancel()
        self._play_timer = None

    # ── Helpers ──

    def _clear_song(self):
        """Forget the previous song so nothing can be stopped/answered while the next one loads."""
        self.current_song = None
        self.answer_pending = False
        self.think_paused_remaining = None
        self.last_round_msg = None

    def _song_info(self) -> dict:
        if not self.current_song:
            return {}
        return {
            "title": self.current_song["title"],
            "artist": self.current_song["artist"],
            "album": self.current_song["album"],
            "cover": self.current_song["cover"],
        }

    async def _broadcast_round_end(self, msg: dict):
        self.last_round_msg = msg
        self.rounds_played += 1
        await self.broadcast(msg)

    # ── Results (#54) ──

    def _take_results(self, players: list[PlayerConnection], finished: bool = True) -> list[tuple[PlayerConnection, dict]]:
        """Result rows for `players` if a game with at least one finished round is on.

        The place is among everyone in the room right now (ties share it).
        `finished` means the game ends for everyone: later calls record nothing.
        Synchronous, so the snapshot can't change while the rows are saved.
        """
        if not self.game_key or self.state == self.LOBBY or not self.rounds_played or not players:
            return []
        places = game_results.competition_places({p.user_id: p.score for p in self.players.values()})
        rows = [
            (pc, {
                "user_id": pc.user_id,
                "mode": self.mode,
                "game_key": self.game_key,
                "score": pc.score,
                "rounds": self.rounds_played,
                "place": places.get(pc.user_id, len(self.players)),
                "players": len(self.players),
            })
            for pc in players
        ]
        if finished:
            self.game_key = None
        return rows

    async def _save_and_send_results(self, pending: list[tuple[PlayerConnection, dict]]):
        """Save the rows and send each connected player their own result."""
        if not pending:
            return
        try:
            ids = await asyncio.to_thread(game_results.save_results, [row for _, row in pending])
        except Exception:
            logger.exception("room=%s could not save game results", self.room_id)
            return
        logger.info("room=%s saved %d game results", self.room_id, len(ids))
        for (pc, row), result_id in zip(pending, ids):
            self._check_achievements(pc)
            if not pc.connected:
                continue
            try:
                await pc.ws.send_json({"type": "game_result", "result": game_results.result_info(row, result_id)})
            except Exception as e:
                logger.info("room=%s user_id=%s result send failed: %s", self.room_id, pc.user_id, e)

    def _check_achievements(self, pc: PlayerConnection, hit: dict | None = None):
        """achievements.check() in the background (the game doesn't wait for it); what it
        unlocks is sent to the player if they're still connected."""
        async def run():
            unlocked = await achievements.check_safely(pc.user_id, hit)
            if not unlocked or not pc.connected:
                return
            try:
                await pc.ws.send_json({"type": "achievements", "achievements": unlocked})
            except Exception as e:
                logger.info("room=%s user_id=%s achievements send failed: %s", self.room_id, pc.user_id, e)

        task = asyncio.create_task(run())
        _background_tasks.add(task)
        task.add_done_callback(_background_tasks.discard)

    def _round_lost_msg(self, **extra) -> dict:
        return {
            "type": "round_lost",
            "song": self._song_info(),
            "scores": self._scores_list(),
            **extra,
        }

    def _scores_list(self) -> list[dict]:
        return sorted(
            [{"id": pc.user_id, "username": pc.username, "score": pc.score} for pc in self.players.values()],
            key=lambda x: x["score"],
            reverse=True,
        )

    def _reset(self):
        self._cancel_think_timer()
        self._cancel_play_timer()
        for pc in self.players.values():
            if pc.grace_task and not pc.grace_task.done():
                pc.grace_task.cancel()
        self.state = self.LOBBY
        self.players.clear()
        self.current_song = None
        self.stopper_id = None
        self.listened_seconds = 0.0
        self.resumed_at = None
        self.answer_pending = False
        self.think_paused_remaining = None
        self.selected_genres = []
        self.current_genre = 0
        self.current_is_challenge = False
        self.game_key = None
        self.rounds_played = 0
        self.played_ids = []


# Multi-room store
rooms: dict[str, RoomState] = {}
# Strong references to fire-and-forget tasks (asyncio only keeps weak ones)
_background_tasks: set[asyncio.Task] = set()


def _cleanup_rooms():
    """Remove stale empty rooms older than 30 minutes."""
    now = time.time()
    expired = [rid for rid, r in rooms.items() if not r.players and now - r.created_at > 1800]
    for rid in expired:
        del rooms[rid]


# ── REST endpoints for room management ──

class CreateRoomBody(BaseModel):
    invited_ids: list[int]
    # Challenge (#58): play this song post's song as the first round. Its author must be invited.
    post_id: int | None = None


@router.post("/rooms")
def create_room(body: CreateRoomBody, user: dict = Depends(get_current_user)):
    _cleanup_rooms()

    if not body.invited_ids:
        raise HTTPException(status_code=400, detail="Debes invitar al menos un amigo")

    first_track_id = None
    if body.post_id is not None:
        first_track_id, author_id = _post_song(user["id"], body.post_id)
        if author_id == user["id"]:
            raise HTTPException(status_code=400, detail="No podés retarte con tu propia publicación")
        if author_id not in body.invited_ids:
            raise HTTPException(status_code=400, detail="Tenés que invitar al autor de la publicación")

    room_id = secrets.token_urlsafe(6)
    while room_id in rooms:
        room_id = secrets.token_urlsafe(6)

    # Validate all invited_ids are accepted friends
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        placeholders = ",".join(["%s"] * len(body.invited_ids))
        cursor.execute(
            f"""SELECT CASE WHEN sender_id = %s THEN receiver_id ELSE sender_id END AS friend_id
                FROM friendships
                WHERE status = 'accepted'
                  AND ((sender_id = %s AND receiver_id IN ({placeholders}))
                    OR (receiver_id = %s AND sender_id IN ({placeholders})))""",
            [user["id"], user["id"]] + body.invited_ids + [user["id"]] + body.invited_ids,
        )
        valid_friend_ids = {row["friend_id"] for row in cursor.fetchall()}
        invalid = set(body.invited_ids) - valid_friend_ids
        if invalid:
            raise HTTPException(status_code=400, detail="Algunos usuarios no son tus amigos")
        for friend_id in set(body.invited_ids):
            # Only the post's author learns which song: the other invitees may not see the post.
            if first_track_id is not None and friend_id == author_id:
                notify(cursor, friend_id, "song_challenge", {"roomId": room_id, "postId": body.post_id, "actorId": user["id"]})
            else:
                notify(cursor, friend_id, "room_invite", {"roomId": room_id, "actorId": user["id"]})
        conn.commit()
    finally:
        cursor.close()
        conn.close()

    invited_set = set(body.invited_ids)
    new_room = RoomState(room_id, user["id"], user["username"], invited_set, first_track_id)
    rooms[room_id] = new_room
    logger.info(
        "room=%s created by user_id=%s, invited=%s, challenge_post=%s",
        room_id, user["id"], sorted(invited_set), body.post_id,
    )

    return {"roomId": room_id, "invitedCount": len(invited_set)}


@router.get("/rooms")
def get_my_rooms(user: dict = Depends(get_current_user)):
    _cleanup_rooms()
    result = []
    for r in rooms.values():
        if r.creator_id == user["id"] or user["id"] in r.invited_ids:
            result.append({
                "roomId": r.room_id,
                "creatorUsername": r.creator_username,
                "creatorId": r.creator_id,
                "playerCount": len(r.players),
                "state": r.state,
                "createdAt": r.created_at,
            })
    return result


@router.delete("/rooms/{room_id}")
async def close_room(room_id: str, user: dict = Depends(get_current_user)):
    current_room = rooms.get(room_id)
    if not current_room:
        raise HTTPException(status_code=404, detail="Sala no encontrada")
    if current_room.creator_id != user["id"]:
        raise HTTPException(status_code=403, detail="Solo el creador puede cerrar la sala")

    # Notify and disconnect all players
    logger.info("room=%s closed by creator user_id=%s", room_id, user["id"])
    await current_room.close()
    return {"message": "Sala cerrada"}


# ── Room invite links (#83) ──
#
# Anyone in a room can share a signed link (/room-invite/<token>, valid
# ROOM_INVITE_EXPIRATION_HOURS hours and only while that room exists). Opening it
# grants access to that room alone, as if the creator had invited the user. The
# seat cap is checked here as an early answer and again when the WebSocket takes the seat.

ROOM_INVITE_INVALID = "El link de la sala no es válido. Pedile a quien te invitó que te comparta uno nuevo."
ROOM_INVITE_EXPIRED = "El link de la sala venció. Pedile a quien te invitó que te comparta uno nuevo."
ROOM_INVITE_CLOSED = "La sala ya se cerró. Pedile a quien te invitó que arme una nueva."
ROOM_INVITE_STARTED = "La partida ya comenzó. Esperá a que vuelvan al lobby y abrí el link de nuevo."


def _has_room_access(room: RoomState, user_id: int) -> bool:
    return user_id == room.creator_id or user_id in room.invited_ids


def _decode_room_invite(token: str) -> dict:
    try:
        return decode_room_invite_token(token)
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=410, detail=ROOM_INVITE_EXPIRED)
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=400, detail=ROOM_INVITE_INVALID)


def _resolve_room_invite(token: str) -> tuple[RoomState, int]:
    """The room a valid invite token opens, and who shared it. Raises HTTPException otherwise."""
    claims = _decode_room_invite(token)
    room = rooms.get(claims["room_id"])
    if not room or int(room.created_at) != claims["room_created_at"]:
        raise HTTPException(status_code=410, detail=ROOM_INVITE_CLOSED)
    if not _has_room_access(room, claims["inviter_id"]):
        raise HTTPException(status_code=400, detail=ROOM_INVITE_INVALID)
    return room, claims["inviter_id"]


def _join_via_invite(room: RoomState, user_id: int):
    """Grant `user_id` access to the room, or raise why they can't join now."""
    if user_id in room.players:
        return  # Already seated (e.g. reconnecting mid-game)
    if room.state != RoomState.LOBBY:
        raise HTTPException(status_code=409, detail=ROOM_INVITE_STARTED)
    if _has_room_access(room, user_id) and user_id not in room.link_ids:
        return
    if len(room.players) >= MAX_ROOM_PLAYERS:
        raise HTTPException(status_code=409, detail=ROOM_FULL_MESSAGE)
    room.invited_ids.add(user_id)
    room.link_ids.add(user_id)


@router.post("/rooms/{room_id}/invite-link")
def create_room_invite(room_id: str, user: dict = Depends(get_current_user)):
    current_room = rooms.get(room_id)
    if not current_room:
        raise HTTPException(status_code=404, detail="Sala no encontrada")
    if not _has_room_access(current_room, user["id"]):
        raise HTTPException(status_code=403, detail="No tienes acceso a esta sala")
    token, expires_at = create_room_invite_token(user["id"], room_id, current_room.created_at)
    return {"token": token, "path": f"/room-invite/{token}", "expiresAt": expires_at.isoformat()}


@router.post("/room-invite/{token}/join")
def join_room_invite(token: str, user: dict = Depends(get_current_user)):
    room, inviter_id = _resolve_room_invite(token)
    _join_via_invite(room, user["id"])
    logger.info("room=%s user_id=%s joined via link from user_id=%s", room.room_id, user["id"], inviter_id)

    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT id, username, avatar FROM users WHERE id = %s", (inviter_id,))
        inviter = cursor.fetchone()
        friend_status = friend_offer_status(cursor, user["id"], inviter_id) if inviter else None
    finally:
        cursor.close()
        conn.close()
    return {
        "roomId": room.room_id,
        "inviter": {
            "id": inviter_id,
            "username": inviter["username"] if inviter else None,
            "avatar": (inviter.get("avatar") if inviter else None) or "default",
        },
        "friendStatus": friend_status,
    }


@router.post("/room-invite/{token}/request")
def request_from_room_invite(token: str, user: dict = Depends(get_current_user)):
    """Pending friend request to whoever shared the link (never auto-accepted)."""
    inviter_id = _decode_room_invite(token)["inviter_id"]
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        status = friend_offer_status(cursor, user["id"], inviter_id)
        if status in (None, "self"):
            raise HTTPException(status_code=400, detail="No podés mandarle una solicitud de amistad desde este link")
        return send_pending_request(conn, cursor, user["id"], inviter_id)
    finally:
        cursor.close()
        conn.close()


@router.post("/rooms/{room_id}/hum")
async def room_hum(room_id: str, audio: UploadFile = File(...), user: dict = Depends(get_current_user)):
    """Hummed answer of the player who pressed PARAR. The outcome is broadcast over the WebSocket."""
    current_room = rooms.get(room_id)
    if not current_room:
        raise HTTPException(status_code=404, detail="Sala no encontrada")
    if current_room.stopper_id != user["id"]:
        raise HTTPException(status_code=409, detail="No es tu turno para responder")
    content = await _read_hum(audio)
    correct = await current_room.player_hum(user["id"], content, audio)
    return {"correct": correct}


# ── WebSocket endpoint (per room) ──

async def _close_quietly(ws: WebSocket, code: int):
    try:
        await ws.close(code=code)
    except Exception:
        pass


async def _reject_ws(ws: WebSocket, message: str, fatal: bool = False):
    """Send an error and close. The client may already be gone, so ignore send failures.

    fatal=True marks rejections that retrying won't fix, so the client stops reconnecting.
    """
    try:
        msg = {"type": "error", "message": message}
        if fatal:
            msg["fatal"] = True
        await ws.send_json(msg)
        await ws.close(code=WS_CLOSE_FATAL if fatal else 1000)
    except Exception:
        pass


@router.websocket("/ws/{room_id}")
async def game_ws(ws: WebSocket, room_id: str):
    await ws.accept()

    # Authenticate: the first message must be {"type": "auth", "token": ...}.
    # The token is not accepted in the URL because uvicorn logs full URLs.
    token = None
    try:
        first_msg = await asyncio.wait_for(ws.receive_json(), timeout=5)
        if isinstance(first_msg, dict):
            token = first_msg.get("token")
    except Exception:
        pass
    if not token or not isinstance(token, str):
        await _reject_ws(ws, "Token no proporcionado")
        return

    user = _authenticate_ws(token)
    if not user:
        await _reject_ws(ws, "Token inválido o expirado", fatal=True)
        return

    # Find the room
    current_room = rooms.get(room_id)
    if not current_room:
        await _reject_ws(ws, "Sala no encontrada", fatal=True)
        return

    # Validate user is creator or invited
    if user["id"] != current_room.creator_id and user["id"] not in current_room.invited_ids:
        await _reject_ws(ws, "No tienes acceso a esta sala", fatal=True)
        return

    pc = PlayerConnection(ws, user["id"], user["username"], user["role"])

    try:
        # The client may disconnect right away (fast reload, StrictMode), so the
        # initial sends live inside the try too. add_player sends the state sync.
        joined = await current_room.add_player(pc)
        if not joined:
            return
        pc = joined

        while True:
            data = await ws.receive_json()
            msg_type = data.get("type")

            if msg_type == "start":
                if pc.user_id != current_room.creator_id:
                    await ws.send_json({"type": "error", "message": "Solo el creador puede iniciar la partida"})
                    continue
                genres = data.get("genres")
                genres = [g for g in genres if isinstance(g, int) and g > 0][:MAX_GENRES] if isinstance(genres, list) else []
                await current_room.start_game(genres)

            elif msg_type == "set_mode":
                if pc.user_id != current_room.creator_id:
                    await ws.send_json({"type": "error", "message": "Solo el creador puede elegir el tipo de partida"})
                    continue
                mode = data.get("mode")
                if isinstance(mode, str):
                    await current_room.set_mode(mode)

            elif msg_type == "stop":
                await current_room.player_stop(pc.user_id)

            elif msg_type == "keep_listening":
                await current_room.player_keep_listening(pc.user_id)

            elif msg_type == "answer":
                track_id = data.get("trackId")
                if isinstance(track_id, int) and not isinstance(track_id, bool):
                    await current_room.player_answer(pc.user_id, track_id)

            elif msg_type == "give_up":
                await current_room.player_give_up(pc.user_id)

            elif msg_type == "next_round":
                if pc.user_id != current_room.creator_id:
                    await ws.send_json({"type": "error", "message": "Solo el creador puede avanzar de ronda"})
                    continue
                await current_room.next_round()

            elif msg_type == "leave":
                await current_room.player_leave(pc.user_id)
                break

            elif msg_type == "back_to_lobby":
                if pc.user_id != current_room.creator_id:
                    await ws.send_json({"type": "error", "message": "Solo el creador puede volver al lobby"})
                    continue
                await current_room.back_to_lobby()

    except WebSocketDisconnect:
        logger.debug("room=%s user_id=%s websocket disconnected", room_id, pc.user_id)
    except Exception:
        logger.exception("room=%s user_id=%s websocket error", room_id, pc.user_id)
    finally:
        # No-op unless this socket is the one registered for the player
        await current_room.remove_player(pc.user_id, ws)
