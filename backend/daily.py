"""Desafío del día (#78): one song per day, the same for everyone.

The song of a day (Argentina time) is picked by the server from the Deezer chart
the first time someone asks for that day, and stored in daily_songs, so a chart
change later in the day can't change it. The pick is random (not derived from
the date, which anyone could reproduce from this public code and Deezer's public
chart), out of the chart without the songs of recent days.

The client never gets the title, artist or cover before finishing: it only gets
an MP3 clip served by this module, cut to the seconds unlocked so far (STEPS)
and stripped of its ID3 tag. Each wrong answer or skip unlocks the next step;
a right answer or MAX_ATTEMPTS misses end the day's game. Answers are typed
(Deezer search, like the game's /game/search) and checked here.

One game per user per day (daily_results, unique user/day), created when the
player first plays the clip or answers, and updated after every answer.

Limitation: the clip is real audio, so a recognition app could still identify
it from a few seconds; nothing in the app's responses gives the song away.
"""

import asyncio
import secrets
import logging
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from fastapi import APIRouter, HTTPException, Depends, Query, Response
from pydantic import BaseModel

from auth import get_current_user
from database import get_connection
from posts import FRIEND_IDS_SQL
import game
import achievements

router = APIRouter(prefix="/daily", tags=["daily"])
logger = logging.getLogger("oido.daily")

try:
    AR_TZ = ZoneInfo("America/Argentina/Buenos_Aires")
except ZoneInfoNotFoundError:
    # No tz database (e.g. Windows without tzdata). Argentina has no DST.
    AR_TZ = timezone(timedelta(hours=-3))

STEPS = (1, 2, 4, 8, 16)  # seconds unlocked before the 1st, 2nd, ... answer
MAX_ATTEMPTS = len(STEPS)
LAUNCH_DAY = date(2026, 12, 24)  # challenge #1
RECENT_DAYS = 60  # a song picked in this many previous days isn't picked again
RANKING_LIMIT = 50
STREAK_MAX_DAYS = 1000
PREVIEW_MAX_BYTES = 3 * 1024 * 1024
DEEZER_TIMEOUT = 10

MARK_WRONG, MARK_SKIP, MARK_RIGHT = "x", "s", "o"
SQUARES = {MARK_WRONG: "🟥", MARK_SKIP: "⬛", MARK_RIGHT: "🟩"}


def today_ar(now: datetime | None = None) -> date:
    return (now or datetime.now(timezone.utc)).astimezone(AR_TZ).date()


def challenge_number(day: date) -> int:
    return (day - LAUNCH_DAY).days + 1


def pick_track(tracks: list[dict], recent_ids: set[int]) -> dict:
    """A random track of `tracks`, avoiding `recent_ids` unless that leaves none."""
    playable = [t for t in tracks if t.get("id")]
    pool = [t for t in playable if t["id"] not in recent_ids] or playable
    return secrets.choice(pool)


def unlocked_seconds(attempts: int) -> int:
    return STEPS[min(attempts, MAX_ATTEMPTS - 1)]


def share_text(number: int, marks: str, solved: bool, seconds: int | None) -> str:
    squares = "".join(SQUARES.get(m, "") for m in marks)
    return f"🎵 Oído Musical #{number} — {squares} ({f'{seconds}s' if solved else 'no la saqué'})"


def streak_from_days(days: list[date], today: date) -> int:
    """Consecutive days played up to today. Not having played today yet doesn't break it."""
    played = set(days)
    day = today if today in played else today - timedelta(days=1)
    streak = 0
    while day in played:
        streak += 1
        day -= timedelta(days=1)
    return streak


# ── MP3 clips ──

_BITRATES_V1 = (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320)
_BITRATES_V2 = (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)
_SAMPLE_RATES = (44100, 48000, 32000)
_FALLBACK_BYTES_PER_SECOND = 16000  # 128 kbps, what Deezer previews use


def id3_size(data: bytes) -> int:
    """Bytes taken by the leading ID3v2 tag of an MP3 (0 if none); needs its first 10 bytes."""
    if len(data) < 10 or data[:3] != b"ID3":
        return 0
    size = 0
    for b in data[6:10]:
        size = (size << 7) | (b & 0x7F)
    return size + 10 + (10 if data[5] & 0x10 else 0)


def strip_id3(data: bytes) -> bytes:
    """MP3 without its leading ID3v2 tag (it can carry the title and artist)."""
    return data[id3_size(data):]


def _frame(data: bytes, i: int) -> tuple[int, float] | None:
    """(length in bytes, duration in seconds) of the MPEG Layer III frame at `i`, None if there is none."""
    if i + 4 > len(data) or data[i] != 0xFF or data[i + 1] & 0xE0 != 0xE0:
        return None
    version = (data[i + 1] >> 3) & 3  # 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    layer = (data[i + 1] >> 1) & 3
    bitrate_index = data[i + 2] >> 4
    rate_index = (data[i + 2] >> 2) & 3
    if version == 1 or layer != 1 or bitrate_index in (0, 15) or rate_index == 3:
        return None
    mpeg1 = version == 3
    bitrate = (_BITRATES_V1 if mpeg1 else _BITRATES_V2)[bitrate_index] * 1000
    rate = _SAMPLE_RATES[rate_index] >> (0 if mpeg1 else 1 if version == 2 else 2)
    padding = (data[i + 2] >> 1) & 1
    length = (144 if mpeg1 else 72) * bitrate // rate + padding
    return length, (1152 if mpeg1 else 576) / rate


def mp3_clip(data: bytes, seconds: float) -> bytes:
    """The first `seconds` of an MP3 (ID3-free), cut at a frame boundary.

    Drops a leading Xing/Info frame: it states the full length, which would make
    the browser think the clip is longer.
    """
    start = next((i for i in range(min(len(data), 4096)) if _frame(data, i)), None)
    if start is None:
        return data[: int(seconds * _FALLBACK_BYTES_PER_SECOND)]
    first = _frame(data, start)
    if b"Xing" in data[start:start + first[0]] or b"Info" in data[start:start + first[0]]:
        start += first[0]
    i, total = start, 0.0
    while total < seconds:
        frame = _frame(data, i)
        if frame is None:
            break
        i += frame[0]
        total += frame[1]
    if i == start:
        return data[start:start + int(seconds * _FALLBACK_BYTES_PER_SECOND)]
    return data[start:i]


_audio_cache: dict = {"day": None, "data": None}


async def _preview_audio(day: date, track_id: int) -> bytes:
    """The day's full preview, ID3-free (downloaded once per day and process)."""
    if _audio_cache["day"] == day:
        return _audio_cache["data"]
    track = await game._fetch_track(track_id)
    if track is None:
        raise HTTPException(status_code=502, detail="No se pudo cargar el audio del desafío")
    try:
        async with httpx.AsyncClient(timeout=DEEZER_TIMEOUT) as client:
            resp = await client.get(track["preview_url"])
            resp.raise_for_status()
    except Exception as e:
        logger.warning("daily preview download failed: %s", e)
        raise HTTPException(status_code=502, detail="No se pudo cargar el audio del desafío")
    if len(resp.content) > PREVIEW_MAX_BYTES:
        raise HTTPException(status_code=502, detail="No se pudo cargar el audio del desafío")
    data = strip_id3(resp.content)
    _audio_cache.update(day=day, data=data)
    return data


# ── Database ──

def _fetch_song(day: date) -> dict | None:
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT * FROM daily_songs WHERE day = %s", (day,))
        return cursor.fetchone()
    finally:
        cursor.close()
        conn.close()


def _recent_track_ids(day: date) -> set[int]:
    conn = get_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            "SELECT track_id FROM daily_songs WHERE day < %s AND day >= %s",
            (day, day - timedelta(days=RECENT_DAYS)),
        )
        return {row[0] for row in cursor.fetchall()}
    finally:
        cursor.close()
        conn.close()


def _store_song(day: date, track: dict) -> dict:
    """Store the day's track unless another request already did; returns the stored one,
    so concurrent first requests of the day all end up with the same song."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "INSERT IGNORE INTO daily_songs (day, track_id, title, artist, album, cover) VALUES (%s, %s, %s, %s, %s, %s)",
            (day, track["id"], track["title"], track["artist"], track.get("album") or "", track.get("cover") or ""),
        )
        conn.commit()
        cursor.execute("SELECT * FROM daily_songs WHERE day = %s", (day,))
        return cursor.fetchone()
    finally:
        cursor.close()
        conn.close()


async def daily_song(day: date) -> dict:
    song = await asyncio.to_thread(_fetch_song, day)
    if song:
        return song
    tracks = await game._fetch_chart_tracks(0)
    if not tracks:
        raise HTTPException(status_code=503, detail="No hay canciones disponibles para el desafío")
    recent = await asyncio.to_thread(_recent_track_ids, day)
    song = await asyncio.to_thread(_store_song, day, pick_track(tracks, recent))
    logger.info("daily song for %s stored (track_id=%s)", day, song["track_id"])
    return song


def _fetch_result(user_id: int, day: date, start: bool = False) -> dict | None:
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        if start:
            cursor.execute("INSERT IGNORE INTO daily_results (user_id, day) VALUES (%s, %s)", (user_id, day))
            conn.commit()
        cursor.execute("SELECT * FROM daily_results WHERE user_id = %s AND day = %s", (user_id, day))
        return cursor.fetchone()
    finally:
        cursor.close()
        conn.close()


def next_result(row: dict, mark: str) -> dict:
    """The result after one more answer (`mark`), or 409 if the day's game is over."""
    if row["finished"]:
        raise HTTPException(status_code=409, detail="Ya jugaste el desafío de hoy. ¡Volvé mañana!")
    attempts = row["attempts"] + 1
    solved = mark == MARK_RIGHT
    finished = solved or attempts >= MAX_ATTEMPTS
    return {
        "attempts": attempts,
        "marks": row["marks"] + mark,
        "solved": int(solved),
        "finished": int(finished),
        "seconds_used": unlocked_seconds(row["attempts"]) if finished else None,
    }


def _record_answer(user_id: int, day: date, mark: str) -> dict:
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("INSERT IGNORE INTO daily_results (user_id, day) VALUES (%s, %s)", (user_id, day))
        cursor.execute("SELECT * FROM daily_results WHERE user_id = %s AND day = %s", (user_id, day))
        row = cursor.fetchone()
        new = next_result(row, mark)
        # Only if no other answer got in first (same attempts count).
        cursor.execute(
            "UPDATE daily_results SET attempts = %s, marks = %s, solved = %s, finished = %s, seconds_used = %s,"
            " finished_at = IF(%s, CURRENT_TIMESTAMP, NULL) WHERE id = %s AND attempts = %s AND finished = 0",
            (new["attempts"], new["marks"], new["solved"], new["finished"], new["seconds_used"],
             new["finished"], row["id"], row["attempts"]),
        )
        if cursor.rowcount != 1:
            conn.rollback()
            raise HTTPException(status_code=409, detail="Ya llegó otra respuesta. Recargá la página")
        conn.commit()
        return {**row, **new}
    finally:
        cursor.close()
        conn.close()


def daily_streak(cursor, user_id: int) -> int:
    """Consecutive days the user played the challenge. `cursor` must be a dictionary cursor."""
    today = today_ar()
    cursor.execute(
        "SELECT day FROM daily_results WHERE user_id = %s AND day <= %s ORDER BY day DESC LIMIT %s",
        (user_id, today, STREAK_MAX_DAYS),
    )
    return streak_from_days([row["day"] for row in cursor.fetchall()], today)


def _streak(user_id: int) -> int:
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        return daily_streak(cursor, user_id)
    finally:
        cursor.close()
        conn.close()


def _ranking(user_id: int, day: date) -> list[dict]:
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "SELECT r.user_id, r.solved, r.seconds_used, r.attempts, r.marks, u.username, u.avatar"
            " FROM daily_results r JOIN users u ON u.id = r.user_id"
            f" WHERE r.day = %s AND r.finished = 1 AND (r.user_id = %s OR r.user_id IN ({FRIEND_IDS_SQL}))"
            " ORDER BY r.solved DESC, r.seconds_used ASC, r.finished_at ASC, r.id ASC LIMIT %s",
            (day, user_id, user_id, user_id, user_id, RANKING_LIMIT),
        )
        return [
            {
                "user": {"id": r["user_id"], "username": r["username"], "avatar": r["avatar"] or "default"},
                "solved": bool(r["solved"]),
                "secondsUsed": r["seconds_used"],
                "attempts": r["attempts"],
                "marks": r["marks"],
                "isMe": r["user_id"] == user_id,
            }
            for r in cursor.fetchall()
        ]
    finally:
        cursor.close()
        conn.close()


def song_info(song: dict) -> dict:
    return {"title": song["title"], "artist": song["artist"], "album": song["album"], "cover": song["cover"]}


def daily_state(day: date, song: dict, row: dict | None) -> dict:
    """What the client may know: the answer only once the player finished."""
    attempts = row["attempts"] if row else 0
    finished = bool(row and row["finished"])
    state = {
        "day": day.isoformat(),
        "number": challenge_number(day),
        "steps": list(STEPS),
        "attempts": attempts,
        "marks": row["marks"] if row else "",
        "unlockedSeconds": None if finished else unlocked_seconds(attempts),
        "finished": finished,
        "solved": bool(row and row["solved"]),
        "secondsUsed": row["seconds_used"] if row else None,
        "resultId": row["id"] if finished else None,
        "posted": bool(row and row["posted"]),
    }
    if finished:
        state["song"] = song_info(song)
        state["share"] = share_text(state["number"], state["marks"], state["solved"], state["secondsUsed"])
    return state


# ── Feed posts (type "daily", see posts.py) ──

def daily_post_payload(cursor, user_id: int, result_id: int | None) -> dict:
    """Payload of a "daily" post: the user's own finished result of today or yesterday,
    marked as posted (in the post's transaction). No song: attach_daily_songs adds it
    per viewer."""
    if result_id is None:
        raise HTTPException(status_code=400, detail="Falta el resultado del desafío")
    cursor.execute(
        "UPDATE daily_results SET posted = 1 WHERE id = %s AND user_id = %s AND finished = 1 AND posted = 0"
        " AND day >= %s",
        (result_id, user_id, today_ar() - timedelta(days=1)),
    )
    if cursor.rowcount != 1:
        raise HTTPException(status_code=400, detail="Ese resultado no se puede publicar (ya lo publicaste o es viejo)")
    cursor.execute("SELECT * FROM daily_results WHERE id = %s", (result_id,))
    row = cursor.fetchone()
    return {
        "resultId": row["id"],
        "day": row["day"].isoformat(),
        "number": challenge_number(row["day"]),
        "solved": bool(row["solved"]),
        "secondsUsed": row["seconds_used"],
        "attempts": row["attempts"],
        "marks": row["marks"],
    }


def attach_daily_songs(cursor, posts: list[dict], viewer_id: int) -> list[dict]:
    """Add the song to "daily" posts the viewer may see it in: they already played
    that day, or the day is over. `cursor` must be a dictionary cursor."""
    daily = [p for p in posts if p["type"] == "daily" and p["payload"].get("day")]
    if not daily:
        return posts
    days = sorted({p["payload"]["day"] for p in daily})
    placeholders = ",".join(["%s"] * len(days))
    cursor.execute(f"SELECT * FROM daily_songs WHERE day IN ({placeholders})", days)
    songs = {row["day"].isoformat(): row for row in cursor.fetchall()}
    cursor.execute(
        f"SELECT day FROM daily_results WHERE user_id = %s AND finished = 1 AND day IN ({placeholders})",
        [viewer_id, *days],
    )
    played = {row["day"].isoformat() for row in cursor.fetchall()}
    today = today_ar().isoformat()
    for post in daily:
        day = post["payload"]["day"]
        if day in songs and (day < today or day in played):
            post["payload"]["song"] = song_info(songs[day])
    return posts


# ── Endpoints ──

class DayBody(BaseModel):
    day: str


class GuessBody(DayBody):
    trackId: int


def _current_day(requested: str) -> date:
    """Today, if that's the day the client is playing (the song changes at midnight)."""
    day = today_ar()
    if requested != day.isoformat():
        raise HTTPException(status_code=409, detail="Empezó un nuevo desafío. Recargá la página")
    return day


@router.get("/today")
async def get_today(user: dict = Depends(get_current_user)):
    day = today_ar()
    song = await daily_song(day)
    row = await asyncio.to_thread(_fetch_result, user["id"], day)
    return daily_state(day, song, row)


@router.get("/audio")
async def get_audio(day: str = Query(...), user: dict = Depends(get_current_user)):
    """The clip unlocked so far (the whole preview once the player finished). Starts the day's game.

    `day` is the challenge the client is showing: after midnight it gets 409 instead
    of the new day's clip (which would also start the new day's game).
    """
    day = _current_day(day)
    song = await daily_song(day)
    row = await asyncio.to_thread(_fetch_result, user["id"], day, True)
    data = await _preview_audio(day, song["track_id"])
    if not row["finished"]:
        data = mp3_clip(data, unlocked_seconds(row["attempts"]))
    return Response(content=data, media_type="audio/mpeg", headers={"Cache-Control": "no-store"})


@router.post("/guess")
async def guess(body: GuessBody, user: dict = Depends(get_current_user)):
    day = _current_day(body.day)
    song = await daily_song(day)
    picked = await game._lookup_track(body.trackId)
    if picked is None:
        raise HTTPException(status_code=502, detail="No se pudo validar la respuesta. Probá de nuevo")
    correct = game._same_song({"id": song["track_id"], "title": song["title"], "artist": song["artist"]}, picked)
    row = await asyncio.to_thread(_record_answer, user["id"], day, MARK_RIGHT if correct else MARK_WRONG)
    logger.info("daily guess user_id=%s attempt=%d correct=%s", user["id"], row["attempts"], correct)
    unlocked = await achievements.check_safely(user["id"]) if row["finished"] else []
    return {**daily_state(day, song, row), "correct": correct, "guess": game._guess_info(picked), "achievements": unlocked}


@router.post("/skip")
async def skip(body: DayBody, user: dict = Depends(get_current_user)):
    day = _current_day(body.day)
    song = await daily_song(day)
    row = await asyncio.to_thread(_record_answer, user["id"], day, MARK_SKIP)
    unlocked = await achievements.check_safely(user["id"]) if row["finished"] else []
    return {**daily_state(day, song, row), "achievements": unlocked}


@router.get("/ranking")
async def get_ranking(user: dict = Depends(get_current_user)):
    """Today's finished games of the user and their friends: solved first, fewest seconds, earliest."""
    return {"ranking": await asyncio.to_thread(_ranking, user["id"], today_ar())}


@router.get("/streak")
async def get_streak(user: dict = Depends(get_current_user)):
    return {"streak": await asyncio.to_thread(_streak, user["id"])}
