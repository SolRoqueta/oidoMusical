"""Profile game stats (#49, #8), aggregated from what the server already records.

- solo: from game_results rows of mode 'solo' (one per finished run): games played,
  songs guessed (score), rounds played, accuracy (guessed / rounds, as a whole
  percentage; None with no rounds) and the best streak of right answers in a row.
- room: from game_results rows of the room modes (online and in person): games
  played (one per game_key, so a player who left and came back counts once) and
  games won, with the same definition as the champion achievement
  (achievements.ROOM_WIN_SQL).
- hums: right answers given by humming (game_hits.method = 'hum').
- topGenres: the TOP_GENRES genres with most right answers (game_hits), only rounds
  of a genre the player picked have one.
  Its name is None when game_hits.genre is NULL (the genre names weren't cached
  when the round was played); the profile shows a fallback.
- daily: Desafío del día games finished and solved (daily_results).

game_hits only exists since #84, so hums and genres count from then on.
Every logged-in user can see anyone's stats, like the rest of the public profile.
"""

import asyncio

from fastapi import APIRouter, Depends, HTTPException

from achievements import CHAMPION_MIN_ROUNDS, ROOM_WIN_SQL
from auth import get_current_user
from database import get_connection
from game_results import MODE_SOLO

router = APIRouter(prefix="/stats", tags=["stats"])

TOP_GENRES = 3


def _int(value) -> int:
    return int(value or 0)


def load_profile_stats(cursor, user_id: int) -> dict:
    """A user's game stats. `cursor` must be a dictionary cursor."""
    cursor.execute(
        "SELECT"
        " COALESCE(SUM(mode = %s), 0) AS solo_games,"
        " COALESCE(SUM(CASE WHEN mode = %s THEN score END), 0) AS solo_hits,"
        " COALESCE(SUM(CASE WHEN mode = %s THEN rounds END), 0) AS solo_rounds,"
        " MAX(CASE WHEN mode = %s THEN best_streak END) AS best_streak,"
        " COUNT(DISTINCT CASE WHEN mode <> %s THEN COALESCE(game_key, CONCAT('#', id)) END) AS room_games"
        " FROM game_results WHERE user_id = %s",
        (MODE_SOLO, MODE_SOLO, MODE_SOLO, MODE_SOLO, MODE_SOLO, user_id),
    )
    results = cursor.fetchone()
    cursor.execute(
        "SELECT"
        f" (SELECT COUNT(DISTINCT r.game_key) FROM game_results r WHERE r.user_id = %s AND {ROOM_WIN_SQL}) AS wins,"
        " (SELECT COUNT(*) FROM game_hits WHERE user_id = %s AND method = 'hum') AS hums,"
        " (SELECT COUNT(*) FROM daily_results WHERE user_id = %s AND finished = 1) AS daily_played,"
        " (SELECT COUNT(*) FROM daily_results WHERE user_id = %s AND finished = 1 AND solved = 1) AS daily_solved",
        (user_id, CHAMPION_MIN_ROUNDS, user_id, user_id, user_id),
    )
    counts = cursor.fetchone()
    cursor.execute(
        "SELECT genre_id, MAX(genre) AS name, COUNT(*) AS hits FROM game_hits"
        " WHERE user_id = %s AND genre_id IS NOT NULL GROUP BY genre_id ORDER BY hits DESC, name, genre_id LIMIT %s",
        (user_id, TOP_GENRES),
    )
    genres = [{"id": r["genre_id"], "name": r["name"], "hits": _int(r["hits"])} for r in cursor.fetchall()]

    hits, rounds = _int(results["solo_hits"]), _int(results["solo_rounds"])
    return {
        "solo": {
            "games": _int(results["solo_games"]),
            "hits": hits,
            "rounds": rounds,
            "accuracy": round(hits * 100 / rounds) if rounds else None,
            "bestStreak": _int(results["best_streak"]),
        },
        "room": {"games": _int(results["room_games"]), "wins": _int(counts["wins"])},
        "hums": _int(counts["hums"]),
        "topGenres": genres,
        "daily": {"played": _int(counts["daily_played"]), "solved": _int(counts["daily_solved"])},
    }


def _stats(user_id: int) -> dict:
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT id FROM users WHERE id = %s", (user_id,))
        if not cursor.fetchone():
            raise HTTPException(status_code=404, detail="Usuario no encontrado")
        return load_profile_stats(cursor, user_id)
    finally:
        cursor.close()
        conn.close()


@router.get("/users/{user_id}")
async def get_stats(user_id: int, user: dict = Depends(get_current_user)):
    """A profile's game stats (see the module docstring). Any logged-in user can see them."""
    return await asyncio.to_thread(_stats, user_id)
