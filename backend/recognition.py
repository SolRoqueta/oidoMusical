"""Song recognition through ACRCloud.

Shared by POST /recognize and anything else that needs to identify a recording
(e.g. checking a hummed answer in the game).
"""
import os
import time
import asyncio
import hmac
import base64
import hashlib
import logging
from datetime import datetime, timedelta, timezone
from urllib.parse import quote_plus

import httpx

from database import get_connection

logger = logging.getLogger("oido.recognition")

ACR_ACCESS_KEY = os.getenv("ACR_ACCESS_KEY", "")
ACR_ACCESS_SECRET = os.getenv("ACR_ACCESS_SECRET", "")
ACR_HOST = os.getenv("ACR_HOST", "identify-us-west-2.acrcloud.com")

# ACRCloud returns every candidate, however weak. Music fingerprint scores go
# from 0 to 100 and humming scores from 0 to 1, so each has its own threshold.
ACR_MIN_MUSIC_SCORE = float(os.getenv("ACR_MIN_MUSIC_SCORE", "70"))
ACR_MIN_HUMMING_SCORE = float(os.getenv("ACR_MIN_HUMMING_SCORE", "0.5"))

# ACRCloud status codes that mean "nothing recognizable in this recording":
# 1001 no result. Any other non-zero code is an account or service error.
NO_MATCH_CODES = {1001}
# 2004: it can't generate a fingerprint, i.e. the recording is silent (or nearly).
# That isn't a wrong hum, so callers don't count it as an attempt (#137). It still
# counts toward the limits: the request did reach ACRCloud, and giving it back would
# let anyone send silence without limit. The client checks the level before sending.
SILENT_CODES = {2004}
# 3003: the plan's request quota is used up; 3015: too many requests per second.
QUOTA_CODES = {3003, 3015}

# The free ACRCloud plan has about 100 recognitions, shared by /recognize and the
# hummed answers in games. Limits are per Argentine calendar hour/day; 0 disables one.
USER_HOURLY_LIMIT = int(os.getenv("RECOGNITION_USER_HOURLY_LIMIT", "10"))
USER_DAILY_LIMIT = int(os.getenv("RECOGNITION_USER_DAILY_LIMIT", "30"))
DAILY_LIMIT = int(os.getenv("RECOGNITION_DAILY_LIMIT", "90"))
# Smaller recordings are too short (or silent) for ACRCloud to recognize anything,
# so they are rejected without spending a recognition.
MIN_AUDIO_BYTES = int(os.getenv("RECOGNITION_MIN_AUDIO_BYTES", "6000"))

# Same "day" as the top songs (top_songs.py): Argentina, UTC-3, no daylight saving time.
DAY_TIMEZONE = timezone(timedelta(hours=-3))

RESTING_MESSAGE = "El reconocedor está descansando, probá más tarde 🎧"
TOO_SHORT_MESSAGE = "La grabación es muy corta o está en silencio. Tarareá unos segundos más cerca del micrófono 🎤"
SILENT_MESSAGE = "No se escuchó nada, probá de nuevo más cerca del micrófono 🎤"


class RecognitionNotConfigured(Exception):
    """ACRCloud credentials are missing."""


class RecognitionError(Exception):
    """ACRCloud could not be reached, returned an unreadable response or an error status."""


class RecognitionLimitReached(Exception):
    """A usage limit (the user's, the app's or ACRCloud's) was reached. str() is the message for the user."""


class AudioTooShort(Exception):
    """The recording is too small to be worth sending to ACRCloud."""


class AudioSilent(AudioTooShort):
    """ACRCloud heard nothing in the recording (silence): not a wrong answer."""


def is_configured() -> bool:
    return bool(ACR_ACCESS_KEY and ACR_ACCESS_SECRET)


def _today_and_hour() -> tuple:
    now = datetime.now(DAY_TIMEZONE)
    return now.date(), now.hour


def _release(user_id: int, day, hour: int):
    conn = get_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            "UPDATE recognition_usage SET count = count - 1"
            " WHERE day = %s AND user_id = %s AND hour = %s AND count > 0",
            (day, user_id, hour),
        )
        conn.commit()
    finally:
        cursor.close()
        conn.close()


def _reserve(user_id: int) -> tuple:
    """Count one recognition for the user before calling ACRCloud.

    Returns (day, hour, None) or, when a limit is reached, (day, hour, message)
    with the reservation already undone. Incrementing first and checking after
    keeps concurrent requests from going over a limit together.
    """
    day, hour = _today_and_hour()
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "INSERT INTO recognition_usage (day, user_id, hour, count) VALUES (%s, %s, %s, 1)"
            " ON DUPLICATE KEY UPDATE count = count + 1",
            (day, user_id, hour),
        )
        conn.commit()
        cursor.execute(
            "SELECT COALESCE(SUM(count), 0) AS total,"
            " COALESCE(SUM(CASE WHEN user_id = %s THEN count ELSE 0 END), 0) AS user_day,"
            " COALESCE(SUM(CASE WHEN user_id = %s AND hour = %s THEN count ELSE 0 END), 0) AS user_hour"
            " FROM recognition_usage WHERE day = %s",
            (user_id, user_id, hour, day),
        )
        usage = cursor.fetchone()
    finally:
        cursor.close()
        conn.close()

    message = None
    if DAILY_LIMIT and usage["total"] > DAILY_LIMIT:
        message = RESTING_MESSAGE
    elif USER_DAILY_LIMIT and usage["user_day"] > USER_DAILY_LIMIT:
        message = f"Ya usaste tus {USER_DAILY_LIMIT} reconocimientos de hoy. Mañana podés seguir tarareando 🎶"
    elif USER_HOURLY_LIMIT and usage["user_hour"] > USER_HOURLY_LIMIT:
        message = f"Ya usaste tus {USER_HOURLY_LIMIT} reconocimientos de esta hora. Probá de nuevo en un rato 🎶"
    if message:
        logger.info("Recognition limit reached: user_id=%s usage=%s", user_id, usage)
        _release(user_id, day, hour)
    return day, hour, message


def usage_today(top: int = 10) -> dict:
    """Today's recognitions (whole app and the users who used the most) and the limits, for the admin panel."""
    day, _ = _today_and_hour()
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "SELECT r.user_id, u.username, SUM(r.count) AS count FROM recognition_usage r"
            " LEFT JOIN users u ON u.id = r.user_id"
            " WHERE r.day = %s GROUP BY r.user_id, u.username HAVING SUM(r.count) > 0"
            " ORDER BY count DESC",
            (day,),
        )
        rows = cursor.fetchall()
    finally:
        cursor.close()
        conn.close()
    return {
        "day": day.isoformat(),
        "total": sum(int(r["count"]) for r in rows),
        "dailyLimit": DAILY_LIMIT,
        "userHourlyLimit": USER_HOURLY_LIMIT,
        "userDailyLimit": USER_DAILY_LIMIT,
        "topUsers": [
            {"id": r["user_id"], "username": r["username"], "count": int(r["count"])}
            for r in rows[:top]
        ],
    }


def build_signature(method, uri, access_key, data_type, signature_version, timestamp, access_secret):
    string_to_sign = f"{method}\n{uri}\n{access_key}\n{data_type}\n{signature_version}\n{timestamp}"
    sign = base64.b64encode(
        hmac.HMAC(
            access_secret.encode("ascii"),
            string_to_sign.encode("ascii"),
            digestmod=hashlib.sha1,
        ).digest()
    ).decode("ascii")
    return sign


def _parse_track(track: dict) -> dict:
    title = track.get("title", "Desconocido")
    artist = ", ".join(a.get("name", "") for a in track.get("artists", []))
    album = track.get("album", {}).get("name", "")
    score = track.get("score", 0)

    external = track.get("external_metadata", {})

    spotify_id = None
    spotify_data = external.get("spotify", {})
    if spotify_data:
        spotify_id = spotify_data.get("track", {}).get("id")

    youtube_vid = None
    youtube_data = external.get("youtube", {})
    if youtube_data:
        youtube_vid = youtube_data.get("vid")

    search_query = quote_plus(f"{title} {artist}")
    spotify_url = f"https://open.spotify.com/track/{spotify_id}" if spotify_id else f"https://open.spotify.com/search/{search_query}"
    youtube_url = f"https://www.youtube.com/watch?v={youtube_vid}" if youtube_vid else f"https://www.youtube.com/results?search_query={search_query}"

    return {
        "title": title,
        "artist": artist,
        "album": album,
        "score": score,
        "spotifyUrl": spotify_url,
        "youtubeUrl": youtube_url,
    }


def _score(track: dict) -> float:
    try:
        return float(track.get("score", 0))
    except (TypeError, ValueError):
        return 0.0


async def identify(content: bytes, filename: str, content_type: str, user_id: int) -> list[dict]:
    """Identify a recording and return the matches above the minimum score.

    Each song has title, artist, album, score, spotifyUrl and youtubeUrl.
    Returns an empty list when nothing (good enough) matches.
    Every call that reaches ACRCloud counts toward the user's and the app's limits.
    Raises RecognitionNotConfigured, AudioTooShort (AudioSilent when ACRCloud heard
    nothing), RecognitionLimitReached or RecognitionError.
    """
    if not is_configured():
        raise RecognitionNotConfigured()
    if len(content) < MIN_AUDIO_BYTES:
        raise AudioTooShort()

    try:
        day, hour, limit_message = await asyncio.to_thread(_reserve, user_id)
    except Exception as e:
        logger.exception("Could not check the recognition limits")
        raise RecognitionError("no se pudo verificar el límite de uso") from e
    if limit_message:
        raise RecognitionLimitReached(limit_message)

    timestamp = str(int(time.time()))
    signature = build_signature(
        "POST", "/v1/identify", ACR_ACCESS_KEY, "audio", "1", timestamp, ACR_ACCESS_SECRET
    )

    data = {
        "access_key": ACR_ACCESS_KEY,
        "data_type": "audio",
        "signature_version": "1",
        "signature": signature,
        "sample_bytes": str(len(content)),
        "timestamp": timestamp,
    }

    files = {"sample": (filename or "audio", content, content_type)}

    try:
        async with httpx.AsyncClient(timeout=15) as client:
            response = await client.post(
                f"https://{ACR_HOST}/v1/identify",
                data=data,
                files=files,
            )
        result = response.json()
    except Exception as e:
        logger.exception("ACRCloud request failed")
        raise RecognitionError(str(e)) from e

    status = result.get("status", {})
    code = status.get("code")
    if code in NO_MATCH_CODES:
        logger.info("ACRCloud returned no match: code=%s msg=%s", code, status.get("msg"))
        return []
    if code in SILENT_CODES:
        logger.info("ACRCloud heard silence: code=%s msg=%s", code, status.get("msg"))
        raise AudioSilent()
    if code in QUOTA_CODES:
        logger.error("ACRCloud quota exceeded: code=%s msg=%s", code, status.get("msg"))
        try:
            await asyncio.to_thread(_release, user_id, day, hour)
        except Exception:
            logger.exception("Could not undo the recognition count")
        raise RecognitionLimitReached(RESTING_MESSAGE)
    if code != 0:
        # Account/service problems (invalid key, quota, signature...) are not a
        # "no match": surface them so callers don't treat a real song as wrong.
        logger.error("ACRCloud error: code=%s msg=%s", code, status.get("msg"))
        raise RecognitionError(status.get("msg") or f"respuesta inesperada (code={code})")

    metadata = result.get("metadata", {})
    music_list = metadata.get("music", [])
    if music_list:
        min_score = ACR_MIN_MUSIC_SCORE
    else:
        music_list = metadata.get("humming", [])
        min_score = ACR_MIN_HUMMING_SCORE
    music_list = music_list or []

    kept = [t for t in music_list if _score(t) >= min_score]
    if len(kept) < len(music_list):
        logger.info(
            "ACRCloud: discarded %d of %d match(es) below min score %s (scores=%s)",
            len(music_list) - len(kept), len(music_list), min_score,
            [t.get("score") for t in music_list],
        )

    return [_parse_track(t) for t in kept]
