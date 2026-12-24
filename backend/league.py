"""Liga semanal entre amigos (#85): points of the week, Monday to Sunday, Argentina time.

Only results the server recorded count:
- Solo (game_results, mode "solo"): SOLO_POINTS_PER_HIT per song guessed, up to
  SOLO_DAILY_CAP points per Argentine day. Only league_score counts: rounds of a post's
  song (#58) are left out (its song is known in advance), and so are rows saved
  before the column existed.
- Room games (game_results, in_person/online): ROOM_PLACE_POINTS by place (1st, 2nd,
  3rd), ROOM_PLAYED_POINTS for any other place, or for leaving before the game's last
  round. Only games that had at least ROOM_MIN_PLAYERS players (the most rows of the
  game said) and in which the player played at least ROOM_MIN_ROUNDS rounds.
- Desafío del día (daily_results, solved): DAILY_POINTS by the seconds it took.

Each user's league is themselves and their accepted friends. Ties share the place.

Closing: there is no scheduler. The first /league request after a week ends (plus
CLOSE_GRACE, for games saved right at midnight) closes it: league_weeks gets the
week (INSERT IGNORE, so only one request closes it), and in that same transaction
every winner gets their badge (league_wins), a "league" post and a league_win
notification. A winner is a user with points who is first in their own league
(ties included) and had at least one friend who scored that week. Weeks nobody
asked about are closed late, up to CATCH_UP_WEEKS back. The first close ever (no
league_weeks row yet) only marks the week, without winners: its games were played
before the league existed.
"""

import json
import asyncio
import logging
from datetime import date, datetime, time, timedelta, timezone

from fastapi import APIRouter, Depends

from auth import get_current_user
from database import get_connection
from daily import AR_TZ
from posts import FRIEND_IDS_SQL
from notifications import notify
import game_results
import game

router = APIRouter(prefix="/league", tags=["league"])
logger = logging.getLogger("oido.league")

SOLO_POINTS_PER_HIT = 1
SOLO_DAILY_CAP = 30
ROOM_PLACE_POINTS = (5, 3, 2)
ROOM_PLAYED_POINTS = 1
ROOM_MIN_PLAYERS = 2
ROOM_MIN_ROUNDS = 3
DAILY_POINTS = {1: 10, 2: 8, 4: 6, 8: 4, 16: 2}  # seconds used -> points

CLOSE_GRACE = timedelta(minutes=5)
CATCH_UP_WEEKS = 4

_closed_through: date | None = None


def week_start(now: datetime | None = None) -> date:
    """Monday of the Argentine week `now` (default: now) is in."""
    day = (now or datetime.now(timezone.utc)).astimezone(AR_TZ).date()
    return day - timedelta(days=day.weekday())


def week_bounds(start: date) -> tuple[datetime, datetime]:
    """[Monday 00:00, next Monday 00:00) of the week, Argentina time."""
    begin = datetime.combine(start, time(0), tzinfo=AR_TZ)
    return begin, datetime.combine(start + timedelta(days=7), time(0), tzinfo=AR_TZ)


def room_points(place: int | None, players: int, rounds: int, game_rounds: int | None = None) -> int:
    """`players`: the most the game had; `rounds`: the player's; `game_rounds`: the game's."""
    if players < ROOM_MIN_PLAYERS or rounds < ROOM_MIN_ROUNDS or not place:
        return 0
    if game_rounds is not None and rounds < game_rounds:
        return ROOM_PLAYED_POINTS
    return ROOM_PLACE_POINTS[place - 1] if place <= len(ROOM_PLACE_POINTS) else ROOM_PLAYED_POINTS


def solo_points(hits_by_day: dict[date, int]) -> int:
    return sum(min(hits * SOLO_POINTS_PER_HIT, SOLO_DAILY_CAP) for hits in hits_by_day.values())


def league_winners(points: dict[int, int], friend_pairs: list[tuple[int, int]]) -> set[int]:
    """Users with points, not behind any friend, and with at least one friend who scored."""
    friends: dict[int, set[int]] = {}
    for a, b in friend_pairs:
        friends.setdefault(a, set()).add(b)
        friends.setdefault(b, set()).add(a)
    winners = set()
    for uid, own in points.items():
        rivals = [points.get(f, 0) for f in friends.get(uid, ())]
        if own > 0 and any(r > 0 for r in rivals) and own >= max(rivals):
            winners.add(uid)
    return winners


def week_points(cursor, start: date, user_ids: list[int] | None = None) -> dict[int, dict]:
    """user_id -> {points, solo, rooms, daily} of the week, for users who scored.

    `user_ids` limits it to those users (None: everyone). `cursor` must be a dictionary cursor.
    """
    begin, end = week_bounds(start)
    filter_sql, room_filter_sql, filter_args = "", "", []
    if user_ids is not None:
        if not user_ids:
            return {}
        placeholders = ",".join(["%s"] * len(user_ids))
        filter_sql = f" AND user_id IN ({placeholders})"
        room_filter_sql = f" AND r.user_id IN ({placeholders})"
        filter_args = list(user_ids)
    # FROM_UNIXTIME gives the instant in the DB session time zone, the one TIMESTAMPs are read in.
    span = "created_at >= FROM_UNIXTIME(%s) AND created_at < FROM_UNIXTIME(%s)"
    span_args = [int(begin.timestamp()), int(end.timestamp())]
    totals: dict[int, dict] = {}

    def add(uid: int, kind: str, value: int):
        if value:
            row = totals.setdefault(uid, {"points": 0, "solo": 0, "rooms": 0, "daily": 0})
            row[kind] += value
            row["points"] += value

    cursor.execute(
        "SELECT user_id, UNIX_TIMESTAMP(created_at) AS ts, league_score FROM game_results"
        f" WHERE mode = %s AND league_score > 0 AND {span}{filter_sql}",
        [game_results.MODE_SOLO, *span_args, *filter_args],
    )
    solo_days: dict[int, dict[date, int]] = {}
    for r in cursor.fetchall():
        day = datetime.fromtimestamp(int(r["ts"]), AR_TZ).date()
        days = solo_days.setdefault(r["user_id"], {})
        days[day] = days.get(day, 0) + r["league_score"]
    for uid, days in solo_days.items():
        add(uid, "solo", solo_points(days))

    # One row per player per game: their best place and rounds, and the game's most
    # players and rounds (a player who left early has fewer rounds than the game).
    # The game's totals include its rows of other weeks (a game across Sunday midnight).
    room_span = span.replace("created_at", "r.created_at")
    cursor.execute(
        "SELECT r.user_id, MIN(r.place) AS place, MAX(r.rounds) AS rounds, MAX(g.players) AS players,"
        " MAX(g.rounds) AS game_rounds FROM game_results r JOIN ("
        "SELECT game_key, MAX(players) AS players, MAX(rounds) AS rounds FROM game_results"
        " WHERE game_key IN (SELECT game_key FROM game_results"
        f" WHERE mode IN (%s, %s) AND game_key IS NOT NULL AND {span}) GROUP BY game_key"
        f") g ON g.game_key = r.game_key WHERE r.mode IN (%s, %s) AND {room_span}{room_filter_sql}"
        " GROUP BY r.user_id, r.game_key",
        [*game.ROOM_MODES, *span_args, *game.ROOM_MODES, *span_args, *filter_args],
    )
    for r in cursor.fetchall():
        add(r["user_id"], "rooms", room_points(r["place"], r["players"], r["rounds"], r["game_rounds"]))

    cursor.execute(
        "SELECT user_id, seconds_used FROM daily_results WHERE solved = 1 AND finished = 1"
        f" AND day >= %s AND day < %s{filter_sql}",
        [start, start + timedelta(days=7), *filter_args],
    )
    for r in cursor.fetchall():
        add(r["user_id"], "daily", DAILY_POINTS.get(r["seconds_used"], 0))
    return totals


# ── Closing ──

def _close_week(conn, cursor, start: date) -> list[int]:
    """Close the week if no one did yet: badges, posts and notifications. Returns the winners."""
    cursor.execute("INSERT IGNORE INTO league_weeks (week_start) VALUES (%s)", (start,))
    if cursor.rowcount != 1:
        conn.rollback()
        return []
    try:
        winners = _award_week(cursor, start)
    except Exception:
        conn.rollback()
        raise
    conn.commit()
    logger.info("league week %s closed, winners=%s", start, winners)
    return winners


def _award_week(cursor, start: date) -> list[int]:
    totals = week_points(cursor, start)
    points = {uid: t["points"] for uid, t in totals.items()}
    pairs = []
    if points:
        ids = list(points)
        placeholders = ",".join(["%s"] * len(ids))
        cursor.execute(
            "SELECT sender_id, receiver_id FROM friendships WHERE status = 'accepted'"
            f" AND sender_id IN ({placeholders}) AND receiver_id IN ({placeholders})",
            ids + ids,
        )
        pairs = [(r["sender_id"], r["receiver_id"]) for r in cursor.fetchall()]
    winners = sorted(league_winners(points, pairs))
    for uid in winners:
        cursor.execute(
            "INSERT IGNORE INTO league_wins (user_id, week_start, points) VALUES (%s, %s, %s)",
            (uid, start, points[uid]),
        )
        if cursor.rowcount != 1:
            continue
        payload = {"weekStart": start.isoformat(), "points": points[uid]}
        cursor.execute(
            "INSERT INTO posts (user_id, type, payload) VALUES (%s, 'league', %s)",
            (uid, json.dumps(payload)),
        )
        notify(cursor, uid, "league_win", payload)
    return winners


def close_due_weeks(now: datetime | None = None) -> None:
    """Close the weeks that ended (at least CLOSE_GRACE ago) and aren't closed yet."""
    global _closed_through
    now = now or datetime.now(timezone.utc)
    due = week_start(now - CLOSE_GRACE) - timedelta(days=7)
    if _closed_through is not None and _closed_through >= due:
        return
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT MAX(week_start) AS latest FROM league_weeks")
        latest = cursor.fetchone()["latest"]
        if latest is None:
            cursor.execute("INSERT IGNORE INTO league_weeks (week_start) VALUES (%s)", (due,))
            conn.commit()
            _closed_through = due
            return
        week = max(latest + timedelta(days=7), due - timedelta(days=7 * (CATCH_UP_WEEKS - 1)))
        while week <= due:
            _close_week(conn, cursor, week)
            week += timedelta(days=7)
        _closed_through = due
    finally:
        cursor.close()
        conn.close()


# ── Endpoint ──

def _user(row: dict) -> dict:
    return {"id": row["id"], "username": row["username"], "avatar": row["avatar"] or "default"}


def _league(user_id: int, now: datetime | None = None) -> dict:
    start = week_start(now)
    last = start - timedelta(days=7)
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            f"SELECT id, username, avatar FROM users WHERE id = %s OR id IN ({FRIEND_IDS_SQL})",
            (user_id, user_id, user_id, user_id),
        )
        members = {r["id"]: _user(r) for r in cursor.fetchall()}
        ids = list(members)
        totals = week_points(cursor, start, ids)
        places = game_results.competition_places({uid: totals.get(uid, {}).get("points", 0) for uid in ids})
        placeholders = ",".join(["%s"] * len(ids))
        cursor.execute(
            f"SELECT user_id, COUNT(*) AS wins FROM league_wins WHERE user_id IN ({placeholders}) GROUP BY user_id",
            ids,
        )
        wins = {r["user_id"]: r["wins"] for r in cursor.fetchall()}
        cursor.execute(
            f"SELECT user_id, points FROM league_wins WHERE week_start = %s AND user_id IN ({placeholders})"
            " ORDER BY points DESC, user_id",
            [last, *ids],
        )
        last_winners = [{"user": members[r["user_id"]], "points": r["points"]} for r in cursor.fetchall()]
    finally:
        cursor.close()
        conn.close()

    empty = {"points": 0, "solo": 0, "rooms": 0, "daily": 0}
    table = sorted(
        (
            {
                "user": members[uid],
                **totals.get(uid, empty),
                "place": places[uid],
                "wins": wins.get(uid, 0),
                "isMe": uid == user_id,
            }
            for uid in ids
        ),
        key=lambda r: (r["place"], r["user"]["username"].lower()),
    )
    _, closes = week_bounds(start)
    return {
        "weekStart": start.isoformat(),
        "weekEnd": (start + timedelta(days=6)).isoformat(),
        "closesAt": closes.isoformat(),
        "table": table,
        "me": {"place": places[user_id], "points": totals.get(user_id, empty)["points"]},
        "lastWeek": {"weekStart": last.isoformat(), "winners": last_winners},
    }


def _close_and_get(user_id: int) -> dict:
    try:
        close_due_weeks()
    except Exception:
        logger.exception("could not close the league weeks")
    return _league(user_id)


@router.get("")
async def get_league(user: dict = Depends(get_current_user)):
    """This week's table of the user's league (them + friends), and last week's winners in it."""
    return await asyncio.to_thread(_close_and_get, user["id"])
