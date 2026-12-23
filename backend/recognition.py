"""Song recognition through ACRCloud.

Shared by POST /recognize and anything else that needs to identify a recording
(e.g. checking a hummed answer in the game).
"""
import os
import time
import hmac
import base64
import hashlib
import logging
from urllib.parse import quote_plus

import httpx

logger = logging.getLogger("oido.recognition")

ACR_ACCESS_KEY = os.getenv("ACR_ACCESS_KEY", "")
ACR_ACCESS_SECRET = os.getenv("ACR_ACCESS_SECRET", "")
ACR_HOST = os.getenv("ACR_HOST", "identify-us-west-2.acrcloud.com")

# ACRCloud returns every candidate, however weak. Music fingerprint scores go
# from 0 to 100 and humming scores from 0 to 1, so each has its own threshold.
ACR_MIN_MUSIC_SCORE = float(os.getenv("ACR_MIN_MUSIC_SCORE", "70"))
ACR_MIN_HUMMING_SCORE = float(os.getenv("ACR_MIN_HUMMING_SCORE", "0.5"))

# ACRCloud status codes that mean "nothing recognizable in this recording":
# 1001 no result, 2004 can't generate a fingerprint (silence / too short audio).
# Any other non-zero code is an account or service error.
NO_MATCH_CODES = {1001, 2004}


class RecognitionNotConfigured(Exception):
    """ACRCloud credentials are missing."""


class RecognitionError(Exception):
    """ACRCloud could not be reached, returned an unreadable response or an error status."""


def is_configured() -> bool:
    return bool(ACR_ACCESS_KEY and ACR_ACCESS_SECRET)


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


async def identify(content: bytes, filename: str, content_type: str) -> list[dict]:
    """Identify a recording and return the matches above the minimum score.

    Each song has title, artist, album, score, spotifyUrl and youtubeUrl.
    Returns an empty list when nothing (good enough) matches.
    Raises RecognitionNotConfigured or RecognitionError.
    """
    if not is_configured():
        raise RecognitionNotConfigured()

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
