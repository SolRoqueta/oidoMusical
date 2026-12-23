"""App-wide top songs hummed today, for the home page.

Counts distinct users per song (title + artist) among the best match of each
recognition (search_log.match_rank = 0), since local midnight.
"""

import time
import asyncio
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends

from auth import get_current_user
from database import get_connection
from posts import deezer_lookup

router = APIRouter(prefix="/songs", tags=["songs"])

TOP_LIMIT = 10
# "Today" is the Argentine day (UTC-3, no daylight saving time), whatever the DB time zone.
DAY_TIMEZONE = timezone(timedelta(hours=-3))
COVER_CACHE_TTL = 6 * 3600
# Songs Deezer doesn't know: re-checked sooner, in case the catalog adds them.
NO_COVER_CACHE_TTL = 3600
_cover_cache: dict[tuple[str, str], tuple[float, dict]] = {}


def _seconds_since_midnight() -> int:
    now = datetime.now(DAY_TIMEZONE)
    return now.hour * 3600 + now.minute * 60 + now.second


async def _cover(title: str, artist: str) -> dict:
    key = (title, artist)
    cached = _cover_cache.get(key)
    if cached and time.time() - cached[0] < (COVER_CACHE_TTL if cached[1] else NO_COVER_CACHE_TTL):
        return cached[1]
    match = await deezer_lookup(title, artist)
    if match is None:  # don't cache failures: Deezer may be back on the next request
        return {}
    _cover_cache[key] = (time.time(), match)
    return match


@router.get("/top-today")
async def top_today(user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        # NOW() - elapsed seconds keeps the comparison in the DB session time zone,
        # the same one TIMESTAMP values are read in.
        cursor.execute(
            "SELECT title, artist, COUNT(DISTINCT user_id) AS users,"
            " MAX(spotify_url) AS spotify_url, MAX(youtube_url) AS youtube_url"
            " FROM search_log"
            " WHERE match_rank = 0 AND created_at >= NOW() - INTERVAL %s SECOND"
            " GROUP BY title, artist ORDER BY users DESC, MAX(created_at) DESC LIMIT %s",
            (_seconds_since_midnight(), TOP_LIMIT),
        )
        rows = cursor.fetchall()
    finally:
        cursor.close()
        conn.close()

    covers = await asyncio.gather(*(_cover(r["title"], r["artist"]) for r in rows))
    return [
        {
            "title": r["title"],
            "artist": r["artist"],
            "users": r["users"],
            "spotifyUrl": r["spotify_url"] or "",
            "youtubeUrl": r["youtube_url"] or "",
            "cover": c.get("cover", ""),
        }
        for r, c in zip(rows, covers)
    ]
