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
from fastapi import APIRouter, HTTPException, Depends, Query, Request, WebSocket, WebSocketDisconnect, UploadFile, File, Form, Response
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

# Game variants (#80). The creator picks one in the lobby (or the player in solo):
# "intro" only plays the first INTRO_SECONDS of the song, "artist" asks for the
# artist instead of the song, "decade" for the decade it came out, and in
# "sudden_death" (rooms only) the first miss knocks a player out. "hum_it" (rooms
# only, #79) is "Tarareala vos", see below.
VARIANT_NORMAL = "normal"
VARIANT_INTRO = "intro"
VARIANT_ARTIST = "artist"
VARIANT_DECADE = "decade"
VARIANT_SUDDEN_DEATH = "sudden_death"
VARIANT_HUM_IT = "hum_it"
SOLO_VARIANTS = (VARIANT_NORMAL, VARIANT_INTRO, VARIANT_ARTIST, VARIANT_DECADE)
ROOM_VARIANTS = SOLO_VARIANTS + (VARIANT_SUDDEN_DEATH, VARIANT_HUM_IT)
INTRO_SECONDS = 3         # audio heard per round in "intro"
INTRO_ROUND_SECONDS = 15  # time to press PARAR in "intro" (the rest is silence)
DECADES = (1970, 1980, 1990, 2000, 2010, 2020)
DECADE_PICK_TRIES = 6     # chart tracks tried to find one with a usable release year
# Tournament matches (#81, see tournaments.py): MATCH_ROUNDS songs; tied after them, extra
# songs until one player is ahead, up to MATCH_MAX_ROUNDS; still tied, a coin toss.
MATCH_ROUNDS = 5
MATCH_MAX_ROUNDS = 8
MATCH_FORFEIT_MESSAGE = "Tu rival abandonó el partido: lo ganaste vos"
MATCH_START_ERROR = "El partido empieza cuando estén los dos en la sala"
MATCH_DONE_ERROR = "Este partido ya se definió"
# A match's room left at the end of a round this long doesn't hold off its deadline.
MATCH_IDLE_SECONDS = 600


def _round_seconds(variant: str) -> int:
    return INTRO_ROUND_SECONDS if variant == VARIANT_INTRO else PREVIEW_SECONDS


def _listen_seconds(variant: str) -> int:
    return INTRO_SECONDS if variant == VARIANT_INTRO else PREVIEW_SECONDS


# A hum identifies a song, so it can't answer an artist or a decade
NO_HUM_VARIANTS = (VARIANT_ARTIST, VARIANT_DECADE)


def _hum_enabled(variant: str) -> bool:
    return recognition.is_configured() and variant not in NO_HUM_VARIANTS


# "Tarareala vos" (#79). Each round one player, the hummer (in join order, skipping the
# disconnected), is the only one who gets the song, with its preview to remember it.
# They have HUM_SECONDS per attempt to hum it; ACRCloud must recognize the round's song
# (_same_song), with HUM_ATTEMPTS attempts, or the turn passes and nobody scores. A
# recording ACRCloud couldn't analyze (too short, service error) isn't an attempt; a
# recognition quota reached (#90) passes the turn, since that hummer can't go on.
# Once validated, the rest have GUESS_SECONDS to type it (GUESS_TRIES picks each).
# Online, the server relays the hum (kept in memory for that round only, served by
# /rooms/{id}/hum-clip); in person everyone heard it live. The first right guess gives
# HUM_IT_GUESSER_POINTS to the guesser and HUM_IT_HUMMER_POINTS to the hummer.
# The hummer knows the song (and could tell it), so a right guess counts like a known
# song for achievements (no genre, no seconds); the validated hum counts for "Afinado".
HUM_SECONDS = 45
HUM_ATTEMPTS = 2
GUESS_SECONDS = 45
GUESS_TRIES = 2
HUM_IT_GUESSER_POINTS = 2
HUM_IT_HUMMER_POINTS = 1
HUM_IT_MIN_PLAYERS = 2
HUM_IT_FEW_PLAYERS = f"Para Tarareala vos hacen falta al menos {HUM_IT_MIN_PLAYERS} jugadores conectados"
HUM_IT_UNAVAILABLE = "El reconocimiento por tarareo no está disponible"
# Only a humming match validates the hum: a music match is the original recording
# played into the mic, which would farm "Afinado" and relay the song itself.
HUM_IT_ORIGINAL_MESSAGE = "Eso sonó a la grabación original: tarareala vos 🎤"
# What a relayed hum is served as; anything else goes out as plain bytes
HUM_CLIP_TYPES = ("audio/webm", "audio/ogg", "audio/mp4", "audio/x-m4a", "audio/aac", "audio/mpeg", "audio/wav")


def _clip_type(content_type: str | None) -> str:
    base = (content_type or "").split(";")[0].strip().lower()
    return base if base in HUM_CLIP_TYPES else "application/octet-stream"


def _decade_of(year: int | None) -> int | None:
    decade = year // 10 * 10 if isinstance(year, int) else None
    return decade if decade in DECADES else None


# App-level close code for rejections that retrying won't fix (the client must
# not reconnect). Error messages sent before it also carry "fatal": True.
WS_CLOSE_FATAL = 4000


def _cleanup_sessions():
    now = time.time()
    expired = [k for k, v in _sessions.items() if now - v["created_at"] > 300]
    for k in expired:
        _drop_intro_clip(_sessions.pop(k).get("intro_key"))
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


# Solo variants whose hits count for the weekly league: "decade" is one of six
# buttons, so it could be farmed without knowing the songs.
LEAGUE_SOLO_VARIANTS = (VARIANT_NORMAL, VARIANT_INTRO, VARIANT_ARTIST)


def _new_solo_run(variant: str = VARIANT_NORMAL) -> dict:
    return {
        "hits": 0, "league_hits": 0, "rounds": 0, "streak": 0, "best_streak": 0,
        "pending": None, "pending_post": False, "played": [], "variant": variant, "updated_at": time.time(),
    }


def _count_solo_round(run: dict, hit: bool):
    """`run["pending_post"]`: the round was a post's song (#58), known in advance, so its
    hit doesn't count for the weekly league (nor do hits in variants outside LEAGUE_SOLO_VARIANTS)."""
    run["rounds"] += 1
    if hit:
        run["hits"] += 1
        if not run.get("pending_post") and run.get("variant", VARIANT_NORMAL) in LEAGUE_SOLO_VARIANTS:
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
        "variant": run["variant"],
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
            "artist_id": t.get("artist", {}).get("id"),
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
        "artist_id": (data.get("artist") or {}).get("id"),
        "album": album.get("title", ""),
        "cover": album.get("cover_big", "") or album.get("cover_medium", ""),
        "preview_url": data["preview"],
        "year": _release_year(data.get("release_date")),
    }


# ── Variant answers: artist (#80) and decade ──

# Deezer artists seen in search results, like _track_cache
_artist_cache: dict[int, dict] = {}
# Release year of chart tracks (None: Deezer has no usable date), so a track is looked up once
DEEZER_NO_DATA = 800  # Deezer's error code for a track that doesn't exist
_year_cache: dict[int, int | None] = {}


def _release_year(release_date) -> int | None:
    """Year of a Deezer "YYYY-MM-DD" date; None if missing or "0000-00-00"."""
    if not isinstance(release_date, str) or not re.match(r"\d{4}", release_date):
        return None
    year = int(release_date[:4])
    return year if year > 0 else None


def _remember_artist(artist: dict):
    if len(_artist_cache) >= TRACK_CACHE_MAX:
        _artist_cache.clear()
    _artist_cache[artist["id"]] = {"id": artist["id"], "name": artist["name"]}


async def _search_artists(query: str) -> list[dict]:
    """Deezer artist search, at most SEARCH_LIMIT: [{id, name, picture}]."""
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get("https://api.deezer.com/search/artist", params={"q": query, "limit": SEARCH_LIMIT})
            resp.raise_for_status()
            data = resp.json()
    except Exception as e:
        logger.warning("Deezer artist search failed: %s", e)
        raise HTTPException(status_code=502, detail="No se pudo buscar artistas")
    results = []
    for a in (data.get("data", []) or [])[:SEARCH_LIMIT]:
        if not a.get("id") or not a.get("name"):
            continue
        item = {"id": a["id"], "name": a["name"], "picture": a.get("picture_small", "")}
        _remember_artist(item)
        results.append(item)
    return results


async def _lookup_artist(artist_id: int) -> dict | None:
    """{id, name} of a Deezer artist, or None if it can't be found."""
    cached = _artist_cache.get(artist_id)
    if cached:
        return cached
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(f"https://api.deezer.com/artist/{artist_id}")
            resp.raise_for_status()
            data = resp.json()
    except Exception as e:
        logger.warning("Deezer artist %s lookup failed: %s", artist_id, e)
        return None
    if not isinstance(data, dict) or data.get("error") or not data.get("id"):
        return None
    artist = {"id": data["id"], "name": data.get("name", "")}
    _remember_artist(artist)
    return artist


def _same_artist(song: dict, artist: dict) -> bool:
    if song.get("artist_id") and song["artist_id"] == artist.get("id"):
        return True
    return _artists_match(song.get("artist", ""), artist.get("name", ""))


async def _track_year(track_id: int) -> int | None:
    if track_id in _year_cache:
        return _year_cache[track_id]
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(f"https://api.deezer.com/track/{track_id}")
            resp.raise_for_status()
            data = resp.json()
    except Exception as e:
        # Not cached: it may work next time
        logger.warning("Deezer track %s release date lookup failed: %s", track_id, e)
        return None
    if not isinstance(data, dict):
        return None
    error = data.get("error")
    if error:
        # Deezer answers errors (quota exceeded, ...) with a 200: only "no data" means the
        # track really doesn't exist; anything else may work next time, so it isn't cached.
        if not (isinstance(error, dict) and error.get("code") == DEEZER_NO_DATA):
            logger.warning("Deezer track %s release date lookup failed: %s", track_id, error)
            return None
        year = None
    else:
        year = _release_year(data.get("release_date"))
    if len(_year_cache) >= TRACK_CACHE_MAX:
        _year_cache.clear()
    _year_cache[track_id] = year
    return year


async def _pick_dated(tracks: list[dict], played: list[int]) -> dict | None:
    """Like _pick_unplayed, but only a track whose release year falls in one of DECADES ("year" added)."""
    for _ in range(DECADE_PICK_TRIES):
        track = _pick_unplayed(tracks, played)
        if track.get("id") is None:
            continue
        year = await _track_year(track["id"])
        if _decade_of(year):
            return {**track, "year": year}
    return None


def _parse_answer(variant: str, data: dict) -> dict | None:
    """The answer the variant asks for, from a request/message: {"decade"}, {"artistId"} or {"trackId"}.

    None if it's missing or malformed.
    """
    def positive_int(value):
        return isinstance(value, int) and not isinstance(value, bool) and value > 0

    if variant == VARIANT_DECADE:
        decade = data.get("decade")
        return {"decade": decade} if positive_int(decade) and decade in DECADES else None
    if variant == VARIANT_ARTIST:
        artist_id = data.get("artistId")
        return {"artistId": artist_id} if positive_int(artist_id) else None
    track_id = data.get("trackId")
    return {"trackId": track_id} if isinstance(track_id, int) and not isinstance(track_id, bool) else None


async def _check_answer(variant: str, song: dict, answer: dict) -> tuple[bool, dict] | None:
    """(correct, what they answered) for a parsed answer; None if Deezer couldn't validate it."""
    if variant == VARIANT_DECADE:
        return _decade_of(song.get("year")) == answer["decade"], {"decade": answer["decade"]}
    if variant == VARIANT_ARTIST:
        artist = await _lookup_artist(answer["artistId"])
        if artist is None:
            return None
        return _same_artist(song, artist), {"artist": artist["name"]}
    guess = await _lookup_track(answer["trackId"])
    if guess is None:
        return None
    return _same_song(song, guess), _guess_info(guess)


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
    except recognition.AudioSilent:
        raise HTTPException(status_code=400, detail=recognition.SILENT_MESSAGE)
    except recognition.AudioTooShort:
        raise HTTPException(status_code=400, detail=recognition.TOO_SHORT_MESSAGE)
    except recognition.RecognitionLimitReached as e:
        raise HTTPException(status_code=429, detail=str(e))
    except recognition.RecognitionError:
        raise HTTPException(status_code=502, detail="No se pudo analizar el tarareo. Probá de nuevo o escribí el nombre")


# ── "Solo la intro" clips (#136) ──
# In "intro" the client must not get the Deezer preview before the song is revealed:
# it's the whole 30 s, and its URL can be opened by hand. It gets instead the path of
# /game/intro-clip with an opaque key, which serves only the first INTRO_CLIP_SECONDS
# (cut at an MP3 frame, without the ID3 tag). The key is random and kept here, not a
# signed token: a JWT's claims are readable, and a track id would give the song away.
# The reveal messages (solo answer/hum/reveal, rooms' round end) carry the full previewUrl.
# Each owner (a solo player, a room) has at most one live key: a new one replaces it, and
# it's dropped when the round ends, so a clip doesn't stay in memory past its round.
INTRO_CLIP_SECONDS = INTRO_SECONDS + 0.5  # margin, so the client's own cut at 3 s comes first
INTRO_CLIP_TTL = 600  # longer than any round
INTRO_CLIP_MAX_DOWNLOADS = 8  # previews downloaded at once, across all keys
MP3_MAX_BYTES_PER_SECOND = 40000  # 320 kbps, the highest MP3 bitrate
_intro_clips: dict[str, dict] = {}     # key -> {owner, preview_url, expires_at, data, lock}
_intro_clip_keys: dict[str, str] = {}  # owner -> its live key
_intro_downloads = asyncio.Semaphore(INTRO_CLIP_MAX_DOWNLOADS)


def _drop_intro_clip(key: str | None):
    clip = _intro_clips.pop(key, None) if key else None
    if clip and _intro_clip_keys.get(clip["owner"]) == key:
        del _intro_clip_keys[clip["owner"]]


def _intro_clip_key(owner: str, preview_url: str, reuse: bool = False) -> str:
    """`owner`'s key for this preview, replacing the one it had. `reuse` keeps it if it's for the same preview."""
    now = time.time()
    for key in [k for k, c in _intro_clips.items() if c["expires_at"] <= now]:
        _drop_intro_clip(key)
    old = _intro_clip_keys.get(owner)
    if reuse and old and _intro_clips[old]["preview_url"] == preview_url:
        return old
    _drop_intro_clip(old)
    key = secrets.token_urlsafe(24)
    _intro_clips[key] = {
        "owner": owner, "preview_url": preview_url, "expires_at": now + INTRO_CLIP_TTL,
        "data": None, "lock": asyncio.Lock(),
    }
    _intro_clip_keys[owner] = key
    return key


def _intro_clip_url(key: str) -> str:
    """The clip's path, relative to the API."""
    return f"/game/intro-clip?k={key}"


async def _download_intro(preview_url: str) -> bytes:
    """The first INTRO_CLIP_SECONDS of a preview. Stops downloading once it has enough bytes."""
    import daily  # here: daily imports this module

    buf = bytearray()
    need = None
    try:
        async with _intro_downloads, httpx.AsyncClient(timeout=10) as client:
            async with client.stream("GET", preview_url) as resp:
                resp.raise_for_status()
                async for chunk in resp.aiter_bytes():
                    buf += chunk
                    if need is None and len(buf) >= 10:
                        need = daily.id3_size(bytes(buf[:10])) + int(INTRO_CLIP_SECONDS * MP3_MAX_BYTES_PER_SECOND) + 8192
                    if (need is not None and len(buf) >= need) or len(buf) > daily.PREVIEW_MAX_BYTES:
                        break
    except Exception as e:
        logger.warning("intro clip download failed: %s", e)
        raise HTTPException(status_code=502, detail="No se pudo cargar el audio de la ronda")
    return daily.mp3_clip(daily.strip_id3(bytes(buf)), INTRO_CLIP_SECONDS)


def _audio_response(data: bytes, range_header: str | None) -> Response:
    """`data` as audio/mpeg, honoring a single byte range (Safari only plays media that supports them)."""
    headers = {"Cache-Control": "no-store", "Accept-Ranges": "bytes"}
    size = len(data)
    m = re.fullmatch(r"bytes=(\d*)-(\d*)", (range_header or "").strip())
    if not m or not (m[1] or m[2]):
        return Response(content=data, media_type="audio/mpeg", headers=headers)
    if m[1]:
        start, end = int(m[1]), min(int(m[2]), size - 1) if m[2] else size - 1
    else:
        start, end = max(size - int(m[2]), 0), size - 1
    if start > end:
        return Response(status_code=416, headers={**headers, "Content-Range": f"bytes */{size}"})
    headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    return Response(content=data[start:end + 1], status_code=206, media_type="audio/mpeg", headers=headers)


@router.get("/intro-clip")
async def intro_clip(request: Request, k: str = Query(..., max_length=64)):
    """The audible part of an "intro" round. No login: <audio> can't send it; the key is the secret."""
    clip = _intro_clips.get(k)
    if not clip or clip["expires_at"] <= time.time():
        raise HTTPException(status_code=404, detail="El audio de esta ronda ya no está disponible")
    async with clip["lock"]:
        if clip["data"] is None:
            clip["data"] = await _download_intro(clip["preview_url"])
    return _audio_response(clip["data"], request.headers.get("range"))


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
    variant: str = Query(VARIANT_NORMAL),
    user: dict = Depends(get_current_user),
):
    """Random song from one of the chosen genres (`genre_ids` can be repeated).

    No genres (or only 0) means all genres. `genre_id` is the old single-genre
    parameter, still accepted for older clients. `new_run` starts a new solo run
    (the previous one, if any, is saved); otherwise the song joins the current run.
    `post_id` plays the song of a post the user can see instead (#58).
    `variant` (#80) is one of SOLO_VARIANTS; a run keeps one, so switching it starts a new run.
    """
    if variant not in SOLO_VARIANTS:
        raise HTTPException(status_code=400, detail="Variante de juego inválida")
    _cleanup_sessions()
    current = _solo_runs.get(user["id"])
    if new_run or (current and current["variant"] != variant):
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
        if variant == VARIANT_DECADE and not _decade_of(track.get("year")):
            raise HTTPException(status_code=400, detail="No sabemos de qué década es esta canción. Probá con otra variante")
        run = _solo_runs.setdefault(user["id"], _new_solo_run(variant))
        _remember_played(run["played"], track.get("id"))
    else:
        chosen = [g for g in genre_ids if g] or ([genre_id] if genre_id else [])
        genre = random.choice(chosen) if chosen else 0
        tracks = await _fetch_chart_tracks(genre)
        if not tracks:
            raise HTTPException(status_code=503, detail="No hay canciones disponibles")
        run = _solo_runs.setdefault(user["id"], _new_solo_run(variant))
        if variant == VARIANT_DECADE:
            track = await _pick_dated(tracks, run["played"])
            if track is None:
                raise HTTPException(status_code=503, detail="No encontramos canciones con fecha de lanzamiento. Probá de nuevo")
        else:
            track = _pick_unplayed(tracks, run["played"])

    token = secrets.token_urlsafe(32)
    intro_key = _intro_clip_key(f"user:{user['id']}", track["preview_url"]) if variant == VARIANT_INTRO else None
    _sessions[token] = {
        "id": track.get("id"),
        "title": track["title"],
        "artist": track["artist"],
        "artist_id": track.get("artist_id"),
        "album": track["album"],
        "cover": track["cover"],
        "preview_url": track["preview_url"],
        "year": track.get("year"),
        "variant": variant,
        "intro_key": intro_key,
        "user_id": user["id"],
        "genre_id": genre,
        "created_at": time.time(),
    }
    _settle_pending_round(run)
    run["pending"] = token
    run["pending_post"] = post_id is not None

    return {
        "sessionToken": token,
        "previewUrl": _intro_clip_url(intro_key) if intro_key else track["preview_url"],
        "humEnabled": _hum_enabled(variant),
        "variant": variant,
        "listenSeconds": _listen_seconds(variant),
        "roundSeconds": _round_seconds(variant),
    }


@router.get("/search")
async def search_songs(
    q: str = Query("", max_length=SEARCH_MAX_QUERY),
    kind: str = Query("track"),
    user: dict = Depends(get_current_user),
):
    """Suggestions while typing an answer: [{id, title, artist, cover}], or [{id, name, picture}] for kind=artist."""
    query = q.strip()
    if len(query) < 2:
        return {"results": []}
    if kind == "artist":
        return {"results": await _search_artists(query)}
    return {"results": await _search_tracks(query)}


def _user_session(session_token: str, user: dict) -> dict:
    """The solo session, only if it belongs to `user`."""
    session = _sessions.get(session_token)
    if not session or session.get("user_id") != user["id"]:
        raise HTTPException(status_code=404, detail="Sesión de juego no encontrada o expirada")
    return session


def _end_session(session_token: str):
    """Close the session after an answer. Raises 404 if another request already did."""
    session = _sessions.pop(session_token, None)
    if session is None:
        raise HTTPException(status_code=404, detail="Sesión de juego no encontrada o expirada")
    _drop_intro_clip(session.get("intro_key"))


def _public_song(song: dict) -> dict:
    """What players see of a song once it's revealed."""
    info = {
        "title": song["title"],
        "artist": song["artist"],
        "album": song["album"],
        "cover": song["cover"],
    }
    if song.get("year"):
        info["year"] = song["year"]
    return info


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
    # The one the session's variant asks for: track (normal, intro), artist or decade
    trackId: int | None = None
    artistId: int | None = None
    decade: int | None = None


@router.post("/answer")
async def answer_song(body: AnswerBody, user: dict = Depends(get_current_user)):
    """Typed answer: the Deezer track (or artist, or decade, per the variant) the player picked."""
    answered_at = time.time()
    session = _user_session(body.sessionToken, user)
    variant = session.get("variant", VARIANT_NORMAL)
    answer = _parse_answer(variant, body.model_dump())
    if answer is None:
        raise HTTPException(status_code=400, detail="Respuesta inválida")
    verdict = await _check_answer(variant, session, answer)
    if verdict is None:
        # Not counted: the player can pick again
        raise HTTPException(status_code=502, detail="No se pudo validar la respuesta. Probá de nuevo")
    _end_session(body.sessionToken)
    correct, guess = verdict
    # Decades are 6 buttons: a guessable hit, counted like a known song.
    known = _known_round(user["id"], body.sessionToken) or variant == VARIANT_DECADE
    _resolve_solo_round(user["id"], body.sessionToken, correct)
    logger.info("solo answer user_id=%s variant=%s correct=%s", user["id"], variant, correct)
    unlocked = await _solo_hit(user["id"], session, "typed", answered_at, known) if correct else []
    return {
        "correct": correct, "song": _public_song(session), "previewUrl": session["preview_url"],
        "guess": guess, "achievements": unlocked,
    }


@router.post("/hum")
async def hum_song(
    sessionToken: str = Form(...),
    audio: UploadFile = File(...),
    user: dict = Depends(get_current_user),
):
    """Hummed answer: correct if ACRCloud recognizes the round's song in the recording."""
    answered_at = time.time()
    session = _user_session(sessionToken, user)
    if session.get("variant") in NO_HUM_VARIANTS:
        raise HTTPException(status_code=400, detail="En esta variante no se puede tararear")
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
        "song": _public_song(session),
        "previewUrl": session["preview_url"],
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
    return {"song": _public_song(session), "previewUrl": session["preview_url"]}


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
        self.eliminated = False    # Out of this game (sudden death): can't stop anymore
        self.grace_task: asyncio.Task | None = None


class RoomState:
    """Game room managing all connected players."""

    LOBBY = "LOBBY"
    PLAYING = "PLAYING"
    THINKING = "THINKING"
    HUMMING = "HUMMING"    # hum_it: the hummer is recording
    GUESSING = "GUESSING"  # hum_it: the hum was validated, the rest guess
    ROUND_END = "ROUND_END"
    GAME_OVER = "GAME_OVER"  # sudden death ended: only back to the lobby from here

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
        self.variant: str = VARIANT_NORMAL
        # Sudden death: who was knocked out, in order, and how many played the game
        self.eliminated_order: list[int] = []
        self.starting_players: int = 0
        self._think_timer: asyncio.Task | None = None
        self._play_timer: asyncio.Task | None = None
        # Bumped by every song load and by leaving the game (#33): a load that sees it
        # changed after an await was superseded, so it must not send its song.
        self._load_seq: int = 0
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
        # Tournament match (#81) this room is for: {tournamentId, matchId, done}, else None.
        self.match: dict | None = None
        self.round_ended_at: float = 0.0
        # "Tarareala vos" (#79): this round's hummer (and their seat in join order, to
        # rotate even if they leave), hum attempts left, when the phase ends, the
        # guessers' picks left and pending lookups, and the relayed hum.
        self.hummer_id: int | None = None
        self.hummer_name: str | None = None
        self.hummer_pos: int = 0
        self.hum_attempts_left: int = 0
        self.phase_deadline: float = 0.0
        self.guess_tries: dict[int, int] = {}
        self.guess_pending: set[int] = set()
        self.hum_clip: dict | None = None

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
            await _reject_ws(pc.ws, "La partida ya comenzó. Esperá a que vuelvan al lobby.", fatal=True)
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
        await self._hum_it_player_gone(user_id)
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
        Mid-match, the creator closing it forfeits (#81).
        """
        if self._match_on():
            rival = next((p for p in self.players.values() if p.user_id != self.creator_id), None)
            if rival:
                await self._end_match(rival, "forfeit")
                message = MATCH_FORFEIT_MESSAGE
        self._drop_intro_clip()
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
        # Leaving a sudden death game counts as being knocked out (for their place too)
        if self._sudden_death_on() and not pc.eliminated:
            self._eliminate(pc)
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
        await self._hum_it_player_gone(user_id)
        await self.broadcast_player_list()
        await self._end_if_last_standing()
        if self._match_on() and len(self.players) == 1:
            await self._end_match(next(iter(self.players.values())), "forfeit")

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
                "eliminated": pc.eliminated,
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
            "challenge": self.first_track_id is not None, **self._variant_info(),
            "match": self._match_info(),
        }
        now = time.time()
        if self.state in (self.PLAYING, self.THINKING) and self.current_song:
            msg["previewUrl"] = self._listen_url()
        elif self.state in (self.ROUND_END, self.GAME_OVER) and self.current_song:
            msg["previewUrl"] = self.current_song["preview_url"]
        if self.state == self.PLAYING and self.current_song:
            listened = self.listened_seconds
            if self.resumed_at is not None:
                listened += now - self.resumed_at
            msg["offset"] = min(listened, _round_seconds(self.variant))
        elif self.state == self.THINKING:
            stopper = self.players.get(self.stopper_id)
            msg["stopperId"] = self.stopper_id
            msg["stopperName"] = stopper.username if stopper else None
            msg["thinkRemaining"] = self._think_remaining()
            msg["thinkSeconds"] = THINK_SECONDS
            msg["checking"] = self.think_paused_remaining is not None
            msg["humEnabled"] = _hum_enabled(self.variant)
        elif self.state in (self.HUMMING, self.GUESSING):
            msg.update(self._hum_turn_info(pc))
        elif self.state in (self.ROUND_END, self.GAME_OVER) and self.last_round_msg:
            msg["round"] = self.last_round_msg
        return msg

    # ── Game flow ──

    async def set_mode(self, mode: str):
        """Creator picks in person / online. Only while in the lobby."""
        if self.state != self.LOBBY or mode not in ROOM_MODES or mode == self.mode or self.match:
            return
        self.mode = mode
        logger.info("room=%s mode=%s", self.room_id, mode)
        await self.broadcast({"type": "mode", "mode": mode})

    def _variant_info(self) -> dict:
        return {
            "variant": self.variant,
            "humAvailable": recognition.is_configured(),
            "listenSeconds": _listen_seconds(self.variant),
            "roundSeconds": _round_seconds(self.variant),
        }

    async def set_variant(self, variant: str):
        """Creator picks the game variant (#80). Only while in the lobby."""
        if self.state != self.LOBBY or variant not in ROOM_VARIANTS or variant == self.variant or self.match:
            return
        if variant == VARIANT_HUM_IT and not recognition.is_configured():
            await self._send_creator_error(HUM_IT_UNAVAILABLE)
            return
        self.variant = variant
        logger.info("room=%s variant=%s", self.room_id, variant)
        await self.broadcast({"type": "variant", **self._variant_info()})

    async def start_game(self, genre_ids: list[int]):
        if self.state != self.LOBBY:
            return
        if self.match and (self.match["done"] or self._connected_count() < 2):
            await self.broadcast({"type": "error", "message": MATCH_START_ERROR if not self.match["done"] else MATCH_DONE_ERROR})
            return
        if self.variant == VARIANT_HUM_IT and self._connected_count() < HUM_IT_MIN_PLAYERS:
            await self._send_creator_error(HUM_IT_FEW_PLAYERS)
            return
        self.selected_genres = genre_ids
        self.state = self.PLAYING
        self._clear_song()
        self.game_key = secrets.token_hex(16)
        self.rounds_played = 0
        self.eliminated_order = []
        self.starting_players = len(self.players)
        self.hummer_id = None
        self.hummer_pos = 0
        logger.info(
            "room=%s game started: players=%d genres=%s variant=%s",
            self.room_id, len(self.players), genre_ids or "all", self.variant,
        )
        # Reset scores for a new game
        for pc in self.players.values():
            pc.score = 0
            pc.can_stop = True
            pc.has_stopped = False
            pc.eliminated = False
        await self.broadcast_player_list()
        await self._load_and_send_song()

    async def _load_and_send_song(self):
        """Load a random song from selected genres (or the challenge's song) and broadcast to all players."""
        self._load_seq += 1
        seq = self._load_seq
        genre_id = random.choice(self.selected_genres) if self.selected_genres else 0
        first = None
        first_id = self.first_track_id
        if first_id is not None:
            first = await _fetch_track(first_id)
            if first is None:
                logger.warning("room=%s challenge track %s unavailable, playing a random one", self.room_id, first_id)
            elif self.variant == VARIANT_DECADE and not _decade_of(first.get("year")):
                logger.info("room=%s challenge track %s has no usable year, playing a random one", self.room_id, first_id)
                first = None
        if first is not None:
            tracks = [first]
        else:
            try:
                tracks = await _fetch_chart_tracks(genre_id)
            except HTTPException:
                tracks = []
        # back_to_lobby (and maybe a new start) may have run while waiting for Deezer
        if self.state != self.PLAYING or seq != self._load_seq:
            return
        # The challenge is used up only now, so a round dropped above keeps it for the next start
        if first_id is not None:
            self.first_track_id = None
        track = None
        if first is not None:
            track = first
            _remember_played(self.played_ids, track.get("id"))
        elif tracks and self.variant == VARIANT_DECADE:
            track = await _pick_dated(tracks, self.played_ids)
            if self.state != self.PLAYING or seq != self._load_seq:
                return
        elif tracks:
            track = _pick_unplayed(tracks, self.played_ids)
        if track is None:
            logger.error("room=%s no tracks available for genre %s", self.room_id, genre_id)
            # Take before LOBBY: _take_results records nothing in the lobby
            pending = self._take_results(list(self.players.values()))
            await self.broadcast({"type": "error", "message": "No hay canciones disponibles"})
            self.state = self.LOBBY
            await self._save_and_send_results(pending)
            return
        hummer = self._next_hummer() if self.variant == VARIANT_HUM_IT else None
        if self.variant == VARIANT_HUM_IT and hummer is None:
            logger.info("room=%s hum_it: not enough players connected, back to the lobby", self.room_id)
            await self.broadcast({"type": "error", "message": HUM_IT_FEW_PLAYERS})
            await self.back_to_lobby()
            return

        self.current_song = track
        self.current_genre = 0 if first is not None else genre_id
        self.current_is_challenge = first is not None
        self.stopper_id = None
        self.listened_seconds = 0.0
        if hummer is not None:
            self.resumed_at = None
            await self._start_hum_turn(hummer)
            return
        self.resumed_at = time.time()

        await self.broadcast({
            "type": "game_start",
            "previewUrl": self._listen_url(),
            **self._variant_info(),
        })
        # Left the game during the broadcast: its play timer would outlive the round
        if seq != self._load_seq:
            return

        # Start the play timer (backend safety net)
        self._cancel_play_timer()
        self._play_timer = asyncio.create_task(self._play_timeout(_round_seconds(self.variant)))

    async def _resume_playback(self, msg: dict):
        """Resume the song where it was paused and broadcast `msg` with the offset.

        The play timer only gets the remaining listening time, so a round never
        lasts more than its round seconds (PREVIEW_SECONDS, less in "intro") in total.
        """
        self.resumed_at = time.time()
        remaining = max(_round_seconds(self.variant) - self.listened_seconds, 0)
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
            "humEnabled": _hum_enabled(self.variant),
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

    async def player_answer(self, user_id: int, data: dict):
        """Typed answer: the Deezer track (or artist, or decade, per the variant) the stopper picked."""
        if self.variant == VARIANT_HUM_IT:
            await self._guess(user_id, data)
            return
        if not self._can_answer(user_id):
            return
        answer = _parse_answer(self.variant, data)
        if answer is None:
            return
        seconds = self._answer_seconds()
        song = self.current_song
        self.answer_pending = True
        try:
            verdict = await _check_answer(self.variant, song, answer)
        finally:
            # If the turn moved on, the flag now belongs to the next stopper
            if self._still_answering(user_id, song):
                self.answer_pending = False
        if not self._still_answering(user_id, song):
            return
        pc = self.players[user_id]
        if verdict is None:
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
        correct, guess = verdict
        if correct:
            await self._right_answer(pc, "typed", seconds)
        else:
            logger.info("room=%s user_id=%s answered wrong", self.room_id, user_id)
            await self._wrong_answer(user_id, "wrong", guess=guess)

    async def player_hum(self, user_id: int, content: bytes, audio: UploadFile) -> bool:
        """Hummed answer, from the REST endpoint. Returns whether it was right.

        The think clock pauses while ACRCloud analyzes the recording. If the
        service fails it isn't counted: the clock resumes so the stopper can
        type the answer (the HTTPException reaches the client).
        """
        if not self._can_answer(user_id):
            raise HTTPException(status_code=409, detail="No es tu turno para responder")
        if self.variant in NO_HUM_VARIANTS:
            raise HTTPException(status_code=400, detail="En esta variante no se puede tararear")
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
        # A challenge's song is known; decades are 6 buttons (guessable): neither counts for speed or genre.
        known = self.current_is_challenge or self.variant == VARIANT_DECADE
        self._check_achievements(pc, _hit(
            self.mode, method, (self.current_song or {}).get("id"),
            None if known else self.current_genre, None if known else seconds,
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

        They lose their PARAR for this round (in sudden death, for the whole game).
        If someone else can still stop, the song resumes where it was paused;
        otherwise the round is lost.
        """
        self._cancel_think_timer()
        self.think_paused_remaining = None
        pc = self.players.get(user_id)
        eliminated = False
        if pc:
            pc.can_stop = False
            pc.has_stopped = False
            username = pc.username
            if self._sudden_death_on() and not pc.eliminated:
                self._eliminate(pc)
                eliminated = True
        self.stopper_id = None
        extra = {"userId": user_id, "username": username, "reason": reason, "guess": guess, "eliminated": eliminated}

        if await self._end_if_last_standing(extra):
            return

        if any(p.can_stop for p in self.players.values()):
            self.state = self.PLAYING
            await self.broadcast_player_list()
            await self._resume_playback({"type": "answer_wrong", **extra})
            return

        self.state = self.ROUND_END
        await self.broadcast_player_list()
        await self._broadcast_round_end(self._round_lost_msg(**extra))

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
            pc.can_stop = not pc.eliminated
            pc.has_stopped = False
        await self.broadcast_player_list()
        await self._load_and_send_song()

    async def back_to_lobby(self):
        if self._match_on():
            return
        pending = self._take_results(list(self.players.values()))
        self._load_seq += 1
        self._cancel_think_timer()
        self._cancel_play_timer()
        self.state = self.LOBBY
        self._drop_intro_clip()
        self.current_song = None
        self.stopper_id = None
        self.listened_seconds = 0.0
        self.resumed_at = None
        self.answer_pending = False
        self.think_paused_remaining = None
        self.last_round_msg = None
        self.eliminated_order = []
        self.hum_clip = None
        for pc in self.players.values():
            pc.can_stop = True
            pc.has_stopped = False
            pc.eliminated = False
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

        # Detach this task first so ending a tournament match doesn't cancel it mid-save
        self._play_timer = None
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

    def _clip_owner(self) -> str:
        return f"room:{self.room_id}:{self.created_at}"

    def _listen_url(self) -> str:
        """What players play of the current song before it's revealed: in "intro" only its first seconds."""
        if self.variant != VARIANT_INTRO:
            return self.current_song["preview_url"]
        return _intro_clip_url(_intro_clip_key(self._clip_owner(), self.current_song["preview_url"], reuse=True))

    def _drop_intro_clip(self):
        _drop_intro_clip(_intro_clip_keys.get(self._clip_owner()))

    def _clear_song(self):
        """Forget the previous song so nothing can be stopped/answered while the next one loads."""
        self._drop_intro_clip()
        self.current_song = None
        self.answer_pending = False
        self.think_paused_remaining = None
        self.last_round_msg = None
        self.guess_tries = {}
        self.guess_pending = set()
        self.hum_clip = None

    def _song_info(self) -> dict:
        return _public_song(self.current_song) if self.current_song else {}

    async def _broadcast_round_end(self, msg: dict):
        self._drop_intro_clip()
        if self.variant in (VARIANT_HUM_IT, VARIANT_INTRO) and self.current_song:
            # Only the hummer had it, or everyone only had its intro: the full one for the reveal
            msg["previewUrl"] = self.current_song["preview_url"]
        self.last_round_msg = msg
        self.rounds_played += 1
        self.round_ended_at = time.time()
        decided = self._match_decision()
        if decided:
            await self._end_match(*decided, msg)
            return
        await self.broadcast(msg)

    # ── Tournament matches (#81) ──

    def _match_on(self) -> bool:
        """A tournament match's game is being played and isn't decided yet."""
        return (
            self.match is not None and not self.match["done"]
            and self.state in (self.PLAYING, self.THINKING, self.ROUND_END)
        )

    def _match_live(self) -> bool:
        """_match_on, unless the room was left at a round's end for MATCH_IDLE_SECONDS."""
        if not self._match_on():
            return False
        return self.state != self.ROUND_END or time.time() - self.round_ended_at < MATCH_IDLE_SECONDS

    def can_host(self, user_id: int) -> bool:
        """Who can start the game and move to the next song: the creator, or in a match either player."""
        return user_id == self.creator_id or (self.match is not None and user_id in self.players)

    def _match_info(self) -> dict | None:
        if not self.match:
            return None
        return {**self.match, "rounds": MATCH_ROUNDS, "maxRounds": MATCH_MAX_ROUNDS}

    def _match_decision(self) -> tuple[PlayerConnection, str] | None:
        """(winner, reason) once a match's game is over after a round, else None."""
        if not self._match_on() or self.rounds_played < MATCH_ROUNDS:
            return None
        ranked = sorted(self.players.values(), key=lambda p: -p.score)
        if len(ranked) == 1:
            return ranked[0], "forfeit"
        if ranked[0].score > ranked[1].score:
            return ranked[0], "played"
        if self.rounds_played >= MATCH_MAX_ROUNDS:
            return random.choice(ranked[:2]), "coin"
        return None

    async def _end_match(self, winner: PlayerConnection, reason: str, round_msg: dict | None = None):
        """End a tournament match's game: everyone's result is recorded and `winner` advances.

        `round_msg` is the round end it ended with (sent with matchOver); without one
        (a forfeit mid-round) a game_over is sent.
        """
        import tournaments

        self.match["done"] = True
        self._cancel_think_timer()
        self._cancel_play_timer()
        self.resumed_at = None
        self.stopper_id = None
        self.answer_pending = False
        self.think_paused_remaining = None
        self._drop_intro_clip()
        over = {"winnerId": winner.user_id, "winnerName": winner.username, "reason": reason}
        if round_msg is None:
            if self.state != self.ROUND_END:
                self.rounds_played += 1
            round_msg = {"type": "game_over", "song": self._song_info(), "scores": self._scores_list(), "match": True, **over}
            if self.current_song:
                round_msg["previewUrl"] = self.current_song["preview_url"]
        else:
            round_msg["matchOver"] = over
        self.state = self.GAME_OVER
        self.last_round_msg = round_msg
        pending = self._take_results(list(self.players.values()))
        logger.info("room=%s match=%s over: winner=%s (%s)", self.room_id, self.match["matchId"], winner.user_id, reason)
        await self.broadcast_player_list()
        await self.broadcast(round_msg)
        await self._save_and_send_results(pending)
        await tournaments.record_room_result_safely(self.match["matchId"], winner.user_id, reason)

    # ── "Tarareala vos" (#79) ──

    def _connected_count(self) -> int:
        return sum(1 for p in self.players.values() if p.connected)

    async def _send_creator_error(self, message: str):
        creator = self.players.get(self.creator_id)
        if not creator or not creator.connected:
            return
        try:
            await creator.ws.send_json({"type": "error", "message": message})
        except Exception:
            pass

    def _next_hummer(self) -> PlayerConnection | None:
        """The next connected player in join order after the last hummer, or None if
        fewer than HUM_IT_MIN_PLAYERS are connected (someone has to guess)."""
        if self._connected_count() < HUM_IT_MIN_PLAYERS:
            return None
        ids = list(self.players)
        if self.hummer_id is None:
            start = 0
        elif self.hummer_id in self.players:
            start = ids.index(self.hummer_id) + 1
        else:
            # They left: whoever took their seat in the order goes next
            start = self.hummer_pos
        for k in range(len(ids)):
            pc = self.players[ids[(start + k) % len(ids)]]
            if pc.connected:
                return pc
        return None

    def _phase_remaining(self) -> float:
        if self.think_paused_remaining is not None:
            return self.think_paused_remaining
        return max(self.phase_deadline - time.time(), 0)

    def _hum_turn_info(self, pc: PlayerConnection) -> dict:
        """What `pc` sees of the hum turn. Only the hummer gets the song."""
        info = {
            "hummerId": self.hummer_id,
            "hummerName": self.hummer_name,
            "remaining": self._phase_remaining(),
            "phaseSeconds": HUM_SECONDS if self.state == self.HUMMING else GUESS_SECONDS,
            "attemptsLeft": self.hum_attempts_left,
            "checking": self.state == self.HUMMING and self.answer_pending,
            "relay": self.hum_clip is not None,
            "clipId": self.hum_clip["id"] if self.hum_clip else None,
            "triesLeft": self.guess_tries.get(pc.user_id, 0),
        }
        if pc.user_id == self.hummer_id and self.current_song:
            info["song"] = _public_song(self.current_song)
            info["previewUrl"] = self.current_song["preview_url"]
        return info

    async def _send_each(self, build):
        """Send every connected player their own message, build(pc)."""
        for pc in list(self.players.values()):
            if not pc.connected:
                continue
            try:
                await pc.ws.send_json(build(pc))
            except Exception as e:
                logger.info("room=%s user_id=%s send failed: %s", self.room_id, pc.user_id, e)

    async def _start_hum_turn(self, hummer: PlayerConnection):
        seq = self._load_seq
        self.state = self.HUMMING
        self.hummer_id = hummer.user_id
        self.hummer_name = hummer.username
        self.hummer_pos = list(self.players).index(hummer.user_id)
        self.hum_attempts_left = HUM_ATTEMPTS
        self.phase_deadline = time.time() + HUM_SECONDS
        self.think_paused_remaining = None
        for pc in self.players.values():
            pc.can_stop = pc.user_id != hummer.user_id
        logger.info("room=%s hum_it turn: hummer user_id=%s", self.room_id, hummer.user_id)
        await self.broadcast_player_list()
        await self._send_each(lambda pc: {"type": "hum_turn", **self._variant_info(), **self._hum_turn_info(pc)})
        # Left the game during the broadcast (#33): its timer would outlive the turn
        if seq != self._load_seq:
            return
        self._cancel_play_timer()
        self._play_timer = asyncio.create_task(self._hum_timeout(HUM_SECONDS))

    def _still_humming(self, user_id: int, song: dict) -> bool:
        return self.state == self.HUMMING and self.hummer_id == user_id and self.current_song is song

    async def hummer_hum(self, user_id: int, content: bytes, audio: UploadFile) -> dict:
        """The hummer's recording, from the REST endpoint: {valid, attemptsLeft}.

        The clock pauses while ACRCloud analyzes it. A recording it couldn't analyze
        isn't an attempt (the HTTPException reaches the client and the clock resumes);
        a recognition quota reached passes the turn.
        """
        if self.state != self.HUMMING or self.hummer_id != user_id or self.answer_pending or self.current_song is None:
            raise HTTPException(status_code=409, detail="No es tu turno para tararear")
        song = self.current_song
        pc = self.players[user_id]
        self.answer_pending = True
        self.think_paused_remaining = self._phase_remaining()
        self._cancel_play_timer()
        await self.broadcast({"type": "hum_checking", "hummerId": user_id, "hummerName": pc.username})
        try:
            matches = await _identify_hum(content, audio, user_id)
        except HTTPException as e:
            if not self._still_humming(user_id, song):
                raise HTTPException(status_code=409, detail="La ronda ya cambió")
            self.answer_pending = False
            if e.status_code == 429:
                logger.info("room=%s hum_it user_id=%s recognition limit reached, turn passes", self.room_id, user_id)
                await self._end_hum_turn("hum_limit", message=e.detail)
                return {"valid": False, "attemptsLeft": 0}
            await self._resume_hum(self.think_paused_remaining)
            raise
        if not self._still_humming(user_id, song):
            raise HTTPException(status_code=409, detail="La ronda ya cambió")
        self.answer_pending = False
        self.think_paused_remaining = None
        hummed = [m for m in matches if m.get("score", 0) <= achievements.HUMMING_MAX_SCORE]
        if any(_same_song(song, m) for m in hummed):
            await self._hum_validated(pc, content, audio)
            return {"valid": True, "attemptsLeft": self.hum_attempts_left}
        original = any(_same_song(song, m) for m in matches)
        self.hum_attempts_left -= 1
        logger.info("room=%s hum_it user_id=%s hum not validated (%d matches, original=%s, %d attempts left)",
                    self.room_id, user_id, len(matches), original, self.hum_attempts_left)
        if self.hum_attempts_left <= 0:
            await self._end_hum_turn("hum_original" if original else "hum_failed",
                                     message=HUM_IT_ORIGINAL_MESSAGE if original else None)
            return {"valid": False, "attemptsLeft": 0}
        heard = None if original else _guess_info(matches[0]) if matches else None
        self.phase_deadline = time.time() + HUM_SECONDS
        self._play_timer = asyncio.create_task(self._hum_timeout(HUM_SECONDS))
        await self._send_each(lambda p: {
            "type": "hum_retry", "hummerId": user_id, "hummerName": pc.username,
            "attemptsLeft": self.hum_attempts_left, "remaining": HUM_SECONDS,
            # What ACRCloud heard is only for the hummer (it was a wrong song anyway)
            **({"heard": heard} if p.user_id == user_id else {}),
            **({"original": True, "message": HUM_IT_ORIGINAL_MESSAGE} if original and p.user_id == user_id else {}),
        })
        return {"valid": False, "attemptsLeft": self.hum_attempts_left}

    async def _resume_hum(self, remaining: float | None):
        remaining = remaining if remaining is not None else HUM_SECONDS
        self.think_paused_remaining = None
        self.phase_deadline = time.time() + remaining
        self._cancel_play_timer()
        self._play_timer = asyncio.create_task(self._hum_timeout(remaining))
        await self.broadcast({"type": "hum_resume", "remaining": remaining})

    async def _hum_validated(self, hummer: PlayerConnection, content: bytes, audio: UploadFile):
        self._check_achievements(hummer, _hit(self.mode, "hum", self.current_song.get("id"), None, None))
        if self.mode == MODE_ONLINE:
            self.hum_clip = {"id": secrets.token_urlsafe(8), "content": content, "type": _clip_type(audio.content_type)}
        self.state = self.GUESSING
        self.phase_deadline = time.time() + GUESS_SECONDS
        self.guess_tries = {uid: GUESS_TRIES for uid in self.players if uid != hummer.user_id}
        self.guess_pending = set()
        logger.info("room=%s hum_it user_id=%s hum validated, relay=%s", self.room_id, hummer.user_id, self.hum_clip is not None)
        await self._send_each(lambda pc: {"type": "hum_valid", **self._hum_turn_info(pc)})
        self._cancel_think_timer()
        self._think_timer = asyncio.create_task(self._guess_timeout(GUESS_SECONDS))

    def _guessers_left(self) -> bool:
        return any(self.guess_tries.get(uid, 0) > 0 for uid in self.players if uid != self.hummer_id)

    async def _guess(self, user_id: int, data: dict):
        """A guesser's typed answer. The first right one wins the round."""
        if (
            self.state != self.GUESSING or user_id == self.hummer_id or user_id not in self.players
            or self.guess_tries.get(user_id, 0) <= 0 or user_id in self.guess_pending
        ):
            return
        answer = _parse_answer(self.variant, data)
        if answer is None:
            return
        song = self.current_song
        self.guess_pending.add(user_id)
        try:
            verdict = await _check_answer(self.variant, song, answer)
        finally:
            if self.current_song is song:
                self.guess_pending.discard(user_id)
        if self.state != self.GUESSING or self.current_song is not song:
            return
        pc = self.players.get(user_id)
        if pc is None:
            return
        if verdict is not None and verdict[0]:
            await self._hum_it_won(pc)
            return
        if verdict is None:
            try:
                await pc.ws.send_json({"type": "error", "message": "No se pudo validar la respuesta. Probá de nuevo"})
            except Exception:
                pass
        else:
            self.guess_tries[user_id] -= 1
            pc.can_stop = self.guess_tries[user_id] > 0
            await self.broadcast({
                "type": "guess_wrong", "userId": user_id, "username": pc.username,
                "guess": verdict[1], "triesLeft": self.guess_tries[user_id],
            })
            await self.broadcast_player_list()
        if not self._guessers_left():
            await self._end_hum_turn("no_guesses")
        elif self._phase_remaining() <= 0 and not self.guess_pending:
            # The clock ran out during the lookup (and skipped the timeout for it)
            await self._end_hum_turn("guess_timeout")

    async def _hum_it_won(self, pc: PlayerConnection):
        self._cancel_think_timer()
        self._check_achievements(pc, _hit(self.mode, "typed", self.current_song.get("id"), None, None))
        pc.score += HUM_IT_GUESSER_POINTS
        hummer = self.players.get(self.hummer_id)
        if hummer:
            hummer.score += HUM_IT_HUMMER_POINTS
        self.state = self.ROUND_END
        logger.info("room=%s hum_it user_id=%s guessed the hum of user_id=%s", self.room_id, pc.user_id, self.hummer_id)
        await self._broadcast_round_end({
            "type": "round_won",
            "song": self._song_info(),
            "winnerId": pc.user_id,
            "winnerName": pc.username,
            "method": "typed",
            "points": HUM_IT_GUESSER_POINTS,
            "hummerId": self.hummer_id,
            "hummerName": self.hummer_name,
            "hummerPoints": HUM_IT_HUMMER_POINTS if hummer else 0,
            "scores": self._scores_list(),
        })

    async def _end_hum_turn(self, reason: str, message: str | None = None):
        """The round ends without points: the hum wasn't validated (`reason` hum_failed,
        hum_original, hum_timeout, hum_limit, hummer_left) or nobody guessed it (guess_timeout, no_guesses)."""
        self._cancel_play_timer()
        self._cancel_think_timer()
        self.think_paused_remaining = None
        self.state = self.ROUND_END
        logger.info("room=%s hum_it round lost: %s", self.room_id, reason)
        extra = {"reason": reason, "userId": self.hummer_id, "username": self.hummer_name, "hummerId": self.hummer_id,
                 "hummerName": self.hummer_name}
        if message:
            extra["message"] = message
        await self._broadcast_round_end(self._round_lost_msg(**extra))

    async def _hum_it_player_gone(self, user_id: int):
        """A player disconnected or left: the hummer's turn passes while humming; once
        guessing, the round ends if nobody is left to guess."""
        if self.variant != VARIANT_HUM_IT:
            return
        if self.state == self.HUMMING and self.hummer_id == user_id:
            await self._end_hum_turn("hummer_left")
        elif self.state == self.GUESSING and not self._guessers_left():
            await self._end_hum_turn("no_guesses")

    async def _hum_timeout(self, delay: float):
        try:
            await asyncio.sleep(delay)
        except asyncio.CancelledError:
            return
        self._play_timer = None
        if self.state != self.HUMMING or self.answer_pending:
            return
        await self._end_hum_turn("hum_timeout")

    async def _guess_timeout(self, delay: float):
        try:
            await asyncio.sleep(delay)
        except asyncio.CancelledError:
            return
        self._think_timer = None
        # A pick being looked up wins over the clock: _guess ends the round after it
        if self.state != self.GUESSING or self.guess_pending:
            return
        await self._end_hum_turn("guess_timeout")

    # ── Sudden death (#80) ──

    def _sudden_death_on(self) -> bool:
        return self.variant == VARIANT_SUDDEN_DEATH and self.state in (self.PLAYING, self.THINKING, self.ROUND_END)

    def _eliminate(self, pc: PlayerConnection):
        pc.eliminated = True
        pc.can_stop = False
        self.eliminated_order.append(pc.user_id)
        logger.info("room=%s user_id=%s knocked out (sudden death)", self.room_id, pc.user_id)

    async def _end_if_last_standing(self, extra: dict | None = None) -> bool:
        """End a sudden death game once one player is left standing (or none, if they played alone).

        The round's song is revealed with the winner (game_over) and everyone's
        result is recorded. `extra` describes the miss that ended it, if any.
        Returns whether the game ended.
        """
        if not self._sudden_death_on():
            return False
        alive = [p for p in self.players.values() if not p.eliminated]
        if len(alive) > (1 if self.starting_players > 1 else 0):
            return False
        self._cancel_think_timer()
        self._cancel_play_timer()
        self.resumed_at = None
        self.stopper_id = None
        self.answer_pending = False
        self.think_paused_remaining = None
        winner = alive[0] if alive else None
        msg = {
            "type": "game_over",
            "song": self._song_info(),
            "scores": self._scores_list(),
            "winnerId": winner.user_id if winner else None,
            "winnerName": winner.username if winner else None,
            **(extra or {}),
        }
        if self.state != self.ROUND_END:
            self.rounds_played += 1  # the round it ended in (a finished round was already counted)
        self.state = self.GAME_OVER
        self.last_round_msg = msg
        # GAME_OVER still counts as a game in progress for _take_results
        pending = self._take_results(list(self.players.values()))
        logger.info("room=%s sudden death over, winner=%s", self.room_id, winner.user_id if winner else None)
        await self.broadcast_player_list()
        await self.broadcast(msg)
        await self._save_and_send_results(pending)
        return True

    def _places(self) -> dict[int, int]:
        """user_id -> place.

        By score among the players in the room. In sudden death, among everyone
        who started: those still standing first (by score), then the knocked out
        (including those who left), the last one out first.
        """
        if self.variant != VARIANT_SUDDEN_DEATH:
            return game_results.competition_places({p.user_id: p.score for p in self.players.values()})
        standing = {p.user_id: p.score for p in self.players.values() if not p.eliminated}
        places = game_results.competition_places(standing)
        for i, uid in enumerate(reversed(self.eliminated_order)):
            places[uid] = len(standing) + i + 1
        return places

    def _result_players(self) -> int:
        """How many players a result is out of: in sudden death, everyone who started (#80)."""
        if self.variant == VARIANT_SUDDEN_DEATH:
            return max(self.starting_players, len(self.players))
        return len(self.players)

    # ── Results (#54) ──

    def _take_results(self, players: list[PlayerConnection], finished: bool = True) -> list[tuple[PlayerConnection, dict]]:
        """Result rows for `players` if a game with at least one finished round is on.

        The place is among everyone in the room right now (ties share it).
        `finished` means the game ends for everyone: later calls record nothing.
        Synchronous, so the snapshot can't change while the rows are saved.
        """
        if not self.game_key or self.state == self.LOBBY or not self.rounds_played or not players:
            return []
        places = self._places()
        rows = [
            (pc, {
                "user_id": pc.user_id,
                "mode": self.mode,
                "variant": self.variant,
                "game_key": self.game_key,
                "score": pc.score,
                "rounds": self.rounds_played,
                "place": places.get(pc.user_id, self._result_players()),
                "players": self._result_players(),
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
        places = self._places()
        return sorted(
            [
                {"id": pc.user_id, "username": pc.username, "score": pc.score, "eliminated": pc.eliminated}
                for pc in self.players.values()
            ],
            key=lambda x: places.get(x["id"], len(places) + 1),
        )

    def _reset(self):
        self._load_seq += 1
        self._cancel_think_timer()
        self._cancel_play_timer()
        self._drop_intro_clip()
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
        self.eliminated_order = []
        self.hummer_id = None
        self.guess_tries = {}
        self.guess_pending = set()
        self.hum_clip = None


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
        raise HTTPException(status_code=400, detail="Tenés que invitar al menos a un amigo")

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
    if current_room.match:
        raise HTTPException(status_code=400, detail="Los partidos de torneo son solo para sus dos jugadores")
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
    if current_room.variant == VARIANT_HUM_IT:
        # "Tarareala vos": only the hummer hums, the guessers type
        if current_room.hummer_id != user["id"] or current_room.state != RoomState.HUMMING:
            raise HTTPException(status_code=409, detail="No es tu turno para tararear")
        content = await _read_hum(audio)
        return await current_room.hummer_hum(user["id"], content, audio)
    if current_room.stopper_id != user["id"]:
        raise HTTPException(status_code=409, detail="No es tu turno para responder")
    content = await _read_hum(audio)
    correct = await current_room.player_hum(user["id"], content, audio)
    return {"correct": correct}


@router.get("/rooms/{room_id}/hum-clip")
def room_hum_clip(room_id: str, user: dict = Depends(get_current_user)):
    """This round's validated hum in "Tarareala vos" online, for the players in the room.
    It only exists until the next round."""
    current_room = rooms.get(room_id)
    clip = current_room.hum_clip if current_room and user["id"] in current_room.players else None
    if not clip:
        raise HTTPException(status_code=404, detail="El tarareo ya no está disponible")
    return Response(
        content=clip["content"], media_type=clip["type"],
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )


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
        await _reject_ws(ws, "No tenés acceso a esta sala", fatal=True)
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
                if not current_room.can_host(pc.user_id):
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

            elif msg_type == "set_variant":
                if pc.user_id != current_room.creator_id:
                    await ws.send_json({"type": "error", "message": "Solo el creador puede elegir la variante"})
                    continue
                variant = data.get("variant")
                if isinstance(variant, str):
                    await current_room.set_variant(variant)

            elif msg_type == "stop":
                await current_room.player_stop(pc.user_id)

            elif msg_type == "keep_listening":
                await current_room.player_keep_listening(pc.user_id)

            elif msg_type == "answer":
                await current_room.player_answer(pc.user_id, data)

            elif msg_type == "give_up":
                await current_room.player_give_up(pc.user_id)

            elif msg_type == "next_round":
                if not current_room.can_host(pc.user_id):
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
