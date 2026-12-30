"""Achievements (#84): music badges computed by the server from what it recorded.

Each one is unlocked once per user (user_achievements, unique user/code), which
also stores the notification-worthy moment. Codes and where their data comes from:
- streak_7 / streak_30 / streak_100 🔥: consecutive days (Argentina time) with any
  game played: a solo run or room game (game_results), a right answer (game_hits)
  or the Desafío del día (daily_results). Not having played today doesn't break it.
- fast_ear ⚡: FAST_HITS different songs answered right within FAST_SECONDS of the
  song starting, as measured by the server (game_hits.seconds): solo, from the song
  being handed out to the answer arriving; in a room, the seconds listened plus the
  think time used. Songs whose answer was known (a post's song, a challenge) have no
  seconds.
- genre_<id> 🎸: GENRE_HITS different songs of one Deezer genre answered right. Only
  rounds of a genre the player picked have one (game_hits.genre_id): "all genres",
  post songs and challenges don't.
  Different songs (game_hits.track_id), so replaying a song whose answer is already
  known doesn't add up.
- tuned 🎤: TUNED_HUMS hums recognized: right hummed answers in games plus
  /recognize searches whose best match was a humming match (ACRCloud humming scores
  go from 0 to 1, music ones from 0 to 100 with a minimum of 70).
- champion 🏆: won a room game: 1st place (ties included) among 2+ players, with at
  least one point, in a game of CHAMPION_MIN_ROUNDS+ rounds, and still there when it
  ended (a player who leaves while ahead gets a result with fewer rounds); or won a
  tournament (#81, tournaments.champion_id, also the profile's 🏆 count) having won at
  least one of its matches by playing it (not only by forfeits, deadlines or coin tosses).

game_hits only exists since #84, so fast_ear, genre_* and the game part of tuned
count from then on; the rest also count what was played before.

check() runs after the events that can unlock something (a right answer, the end of
a solo run or room game, finishing the daily challenge, a humming recognition) and
when a profile is opened, so data that predates an achievement still unlocks it.
"""

import asyncio
import logging
from datetime import date, timedelta

from fastapi import APIRouter, HTTPException, Depends

from auth import get_current_user
from database import get_connection
from notifications import notify

router = APIRouter(prefix="/achievements", tags=["achievements"])
logger = logging.getLogger("oido.achievements")

STREAK_LEVELS = (7, 30, 100)
FAST_SECONDS = 5
FAST_HITS = 10
GENRE_HITS = 50
TUNED_HUMS = 10
CHAMPION_MIN_ROUNDS = 3
HUMMING_MAX_SCORE = 1
STREAK_MAX_DAYS = 1000
# Argentina is UTC-3 all year (no daylight saving time).
AR_OFFSET_SECONDS = -3 * 3600
EPOCH = date(1970, 1, 1)


def describe(code: str, label: str | None = None) -> dict:
    """{code, icon, title, description} of an achievement code. `label` is a genre's name."""
    if code.startswith("streak_"):
        days = code.removeprefix("streak_")
        return {"code": code, "icon": "🔥", "title": f"Racha de {days} días", "description": f"{days} días seguidos jugando"}
    if code == "fast_ear":
        return {"code": code, "icon": "⚡", "title": "Oído rápido",
                "description": f"{FAST_HITS} aciertos en menos de {FAST_SECONDS} segundos"}
    if code.startswith("genre_"):
        genre = label or "un género"
        return {"code": code, "icon": "🎸", "title": f"Experto en {genre}", "description": f"{GENRE_HITS} aciertos en {genre}"}
    if code == "tuned":
        return {"code": code, "icon": "🎤", "title": "Afinado", "description": f"{TUNED_HUMS} tarareos reconocidos"}
    if code == "champion":
        return {"code": code, "icon": "🏆", "title": "Campeón", "description": "Ganar una partida multijugador o un torneo"}
    return {"code": code, "icon": "🎵", "title": "Logro", "description": ""}


def streak_from_day_numbers(day_numbers, daily_days: list[date], today: date) -> int:
    """Play streak from days since the epoch (game tables) plus daily challenge dates."""
    from daily import streak_from_days

    days = [EPOCH + timedelta(days=int(n)) for n in day_numbers if n is not None]
    return streak_from_days(days + list(daily_days), today)


def play_streak(cursor, user_id: int) -> int:
    """Consecutive days the user played anything. `cursor` must be a dictionary cursor."""
    # Imported here: daily imports game, which imports this module.
    from daily import today_ar

    # UNIX_TIMESTAMP reads a TIMESTAMP as an instant whatever the session time zone is.
    day_sql = f"FLOOR((UNIX_TIMESTAMP(created_at) + {AR_OFFSET_SECONDS}) / 86400)"
    cursor.execute(
        f"SELECT DISTINCT {day_sql} AS d FROM game_results WHERE user_id = %s AND created_at >= NOW() - INTERVAL %s DAY"
        f" UNION SELECT DISTINCT {day_sql} AS d FROM game_hits WHERE user_id = %s AND created_at >= NOW() - INTERVAL %s DAY",
        (user_id, STREAK_MAX_DAYS, user_id, STREAK_MAX_DAYS),
    )
    numbers = [row["d"] for row in cursor.fetchall()]
    today = today_ar()
    cursor.execute(
        "SELECT day FROM daily_results WHERE user_id = %s AND day <= %s AND day >= %s",
        (user_id, today, today - timedelta(days=STREAK_MAX_DAYS)),
    )
    return streak_from_day_numbers(numbers, [row["day"] for row in cursor.fetchall()], today)


# A won room game (see champion above), as a condition on a game_results row aliased `r`
# with one parameter, CHAMPION_MIN_ROUNDS. Also what the profile stats count as a win.
ROOM_WIN_SQL = (
    "r.mode <> 'solo' AND r.place = 1 AND r.players >= 2 AND r.score > 0 AND r.rounds >= %s"
    " AND r.game_key IS NOT NULL"
    " AND r.rounds = (SELECT MAX(g.rounds) FROM game_results g WHERE g.game_key = r.game_key)"
)


def load_stats(cursor, user_id: int) -> dict:
    """What the achievements are computed from. `cursor` must be a dictionary cursor."""
    cursor.execute(
        "SELECT"
        " (SELECT COUNT(DISTINCT track_id) FROM game_hits WHERE user_id = %s AND seconds < %s) AS fast,"
        " (SELECT COUNT(*) FROM game_hits WHERE user_id = %s AND method = 'hum') AS game_hums,"
        " (SELECT COUNT(*) FROM search_log WHERE user_id = %s AND match_rank = 0 AND score <= %s) AS search_hums,"
        f" (SELECT COUNT(*) FROM game_results r WHERE r.user_id = %s AND {ROOM_WIN_SQL}) AS wins,"
        " (SELECT COUNT(*) FROM tournaments t WHERE t.champion_id = %s AND t.status = 'finished'"
        "  AND EXISTS (SELECT 1 FROM tournament_matches m WHERE m.tournament_id = t.id"
        "  AND m.winner_id = t.champion_id AND m.reason = 'played')) AS tournaments",
        (user_id, FAST_SECONDS, user_id, user_id, HUMMING_MAX_SCORE, user_id, CHAMPION_MIN_ROUNDS, user_id),
    )
    counts = cursor.fetchone()
    cursor.execute(
        "SELECT genre_id, MAX(genre) AS name, COUNT(DISTINCT track_id) AS n FROM game_hits"
        " WHERE user_id = %s AND genre_id IS NOT NULL GROUP BY genre_id",
        (user_id,),
    )
    genres = [{"id": r["genre_id"], "name": r["name"], "hits": r["n"]} for r in cursor.fetchall()]
    return {
        "streak": play_streak(cursor, user_id),
        "fast": int(counts["fast"] or 0),
        "hums": int(counts["game_hums"] or 0) + int(counts["search_hums"] or 0),
        "wins": int(counts["wins"] or 0),
        "tournaments": int(counts["tournaments"] or 0),
        "genres": genres,
    }


def earned(stats: dict) -> list[tuple[str, str | None]]:
    """(code, label) of every achievement the stats qualify for."""
    codes = [(f"streak_{n}", None) for n in STREAK_LEVELS if stats["streak"] >= n]
    if stats["fast"] >= FAST_HITS:
        codes.append(("fast_ear", None))
    codes += [(f"genre_{g['id']}", g["name"]) for g in stats["genres"] if g["hits"] >= GENRE_HITS]
    if stats["hums"] >= TUNED_HUMS:
        codes.append(("tuned", None))
    if stats["wins"] >= 1 or stats["tournaments"] >= 1:
        codes.append(("champion", None))
    return codes


def _info(row: dict) -> dict:
    """API shape of an unlocked achievement row."""
    return {
        **describe(row["code"], row.get("label")),
        "id": row["id"],
        "unlocked": True,
        "unlockedAt": row["unlocked_at"].isoformat() if row.get("unlocked_at") else None,
        "posted": bool(row.get("posted")),
    }


def unlock_due(cursor, user_id: int, stats: dict) -> list[dict]:
    """Insert the achievements the stats qualify for and the user doesn't have, with
    their notification; the caller commits. Returns the newly unlocked ones.

    INSERT IGNORE on the unique user/code: two checks at once unlock (and notify) once.
    """
    cursor.execute("SELECT code FROM user_achievements WHERE user_id = %s", (user_id,))
    have = {row["code"] for row in cursor.fetchall()}
    unlocked = []
    for code, label in earned(stats):
        if code in have:
            continue
        cursor.execute(
            "INSERT IGNORE INTO user_achievements (user_id, code, label) VALUES (%s, %s, %s)",
            (user_id, code, label),
        )
        if cursor.rowcount != 1:
            continue
        achievement_id = cursor.lastrowid
        notify(cursor, user_id, "achievement", {"achievementId": achievement_id, "code": code, "label": label})
        unlocked.append(_info({"id": achievement_id, "code": code, "label": label, "unlocked_at": None, "posted": 0}))
    return unlocked


def check(user_id: int, hit: dict | None = None) -> list[dict]:
    """Record `hit` (a right answer: {mode, method, track_id, genre_id?, genre?, seconds?}) if
    given, then unlock what's due. Blocking: see check_safely."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        if hit:
            cursor.execute(
                "INSERT INTO game_hits (user_id, mode, method, track_id, genre_id, genre, seconds)"
                " VALUES (%s, %s, %s, %s, %s, %s, %s)",
                (user_id, hit["mode"], hit["method"], hit.get("track_id"), hit.get("genre_id"), hit.get("genre"),
                 hit.get("seconds")),
            )
            conn.commit()
        unlocked = unlock_due(cursor, user_id, load_stats(cursor, user_id))
        conn.commit()
        if unlocked:
            logger.info("user_id=%s unlocked %s", user_id, [a["code"] for a in unlocked])
        return unlocked
    finally:
        cursor.close()
        conn.close()


async def check_safely(user_id: int, hit: dict | None = None) -> list[dict]:
    """check() off the event loop. A failure is logged and unlocks nothing: it must
    never break the game, the daily challenge or a recognition."""
    try:
        return await asyncio.to_thread(check, user_id, hit)
    except Exception:
        logger.exception("achievements check failed for user_id=%s", user_id)
        return []


def progress_list(stats: dict, rows: list[dict]) -> list[dict]:
    """Every achievement for a profile: unlocked ones (from `rows`) and the locked
    ones with their progress {current, goal}."""
    unlocked = {row["code"]: _info(row) for row in rows}
    items = []

    def add(code: str, current: int, goal: int, label: str | None = None):
        item = unlocked.pop(code, None) or {**describe(code, label), "unlocked": False}
        item["progress"] = {"current": min(current, goal), "goal": goal}
        items.append(item)

    for n in STREAK_LEVELS:
        add(f"streak_{n}", stats["streak"], n)
    add("fast_ear", stats["fast"], FAST_HITS)
    add("tuned", stats["hums"], TUNED_HUMS)
    add("champion", stats["wins"] + stats["tournaments"], 1)
    for g in sorted(stats["genres"], key=lambda g: -g["hits"]):
        if f"genre_{g['id']}" in unlocked:
            add(f"genre_{g['id']}", g["hits"], GENRE_HITS, g["name"])
    # The genre closest to the goal stands for the locked ones.
    pending = [g for g in stats["genres"] if g["hits"] < GENRE_HITS]
    best = max(pending, key=lambda g: g["hits"], default=None)
    if best:
        add(f"genre_{best['id']}", best["hits"], GENRE_HITS, best["name"])
    elif not any(i["code"].startswith("genre_") for i in items):
        add("genre_any", 0, GENRE_HITS)
    # Unlocked ones the stats no longer reach (e.g. a streak that ended) stay unlocked.
    for item in unlocked.values():
        item["progress"] = None
        items.append(item)
    return items


def achievement_post_payload(cursor, user_id: int, achievement_id: int | None) -> dict:
    """Payload of a "badge" post: the user's own unlocked achievement, marked as posted
    (in the post's transaction, so it's published at most once)."""
    if achievement_id is None:
        raise HTTPException(status_code=400, detail="Falta el logro")
    cursor.execute(
        "UPDATE user_achievements SET posted = 1 WHERE id = %s AND user_id = %s AND posted = 0",
        (achievement_id, user_id),
    )
    if cursor.rowcount != 1:
        raise HTTPException(status_code=400, detail="Ese logro no se puede publicar (ya lo publicaste)")
    cursor.execute("SELECT code, label FROM user_achievements WHERE id = %s", (achievement_id,))
    row = cursor.fetchone()
    return {"achievementId": achievement_id, **describe(row["code"], row["label"])}


def _summary(user_id: int) -> tuple[dict, list[dict]]:
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT id FROM users WHERE id = %s", (user_id,))
        if not cursor.fetchone():
            raise HTTPException(status_code=404, detail="Usuario no encontrado")
        stats = load_stats(cursor, user_id)
        unlocked = unlock_due(cursor, user_id, stats)
        conn.commit()
        cursor.execute(
            "SELECT id, code, label, posted, unlocked_at FROM user_achievements WHERE user_id = %s ORDER BY unlocked_at, id",
            (user_id,),
        )
        achievements = progress_list(stats, cursor.fetchall())
        return {"streak": stats["streak"], "trophies": stats["tournaments"], "achievements": achievements}, unlocked
    finally:
        cursor.close()
        conn.close()


@router.get("/users/{user_id}")
async def get_achievements(user_id: int, user: dict = Depends(get_current_user)):
    """A profile's play streak, tournaments won (trophies) and achievements. `unlocked` (only for the user's own
    profile) lists the ones this request unlocked, for the toast."""
    summary, unlocked = await asyncio.to_thread(_summary, user_id)
    is_own = user_id == user["id"]
    if not is_own:
        for item in summary["achievements"]:
            item.pop("posted", None)
            item.pop("id", None)
    return {**summary, "unlocked": unlocked if is_own else []}
