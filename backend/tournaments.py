"""Torneo entre amigos (#81): knockout brackets of 4, 8 or 16 friends, stored in the DB
(tournaments, tournament_players, tournament_matches) so they outlive the in-memory rooms.

Rules:
- The creator picks the size and invites friends, who accept or decline. While it hasn't
  started the creator can invite more (a decline frees the seat) or cancel it, and an
  invited player can still back out. It starts once every seat is accepted: no byes.
- Seeds are random. Round 1 pairs seeds 0-1, 2-3, ...; the winner of match `slot` plays
  match slot // 2 of the next round.
- Each match is a regular room (game.py) for its two players, created when one of them
  opens it (and again if it was forgotten, e.g. after a restart). Player 1 hosts it:
  normal variant, online, no invite links. MATCH_ROUNDS songs; tied after them, extra
  songs until one is ahead, up to MATCH_MAX_ROUNDS, then a coin toss (game.py). Once
  the game started, leaving (or not coming back within the reconnect grace) loses it.
- A match has MATCH_DEADLINE_HOURS from when it's ready. Past it (checked lazily, when a
  participant opens the tournament or their list) whoever opened the match room wins; if
  both or neither did, a coin toss. A match whose game is on is never settled that way.
  A player whose account was deleted loses their match. In a match's room either player
  can start it and move to the next song.
- The champion is stored (tournaments.champion_id). The 🏆 on the profile, the Campeón
  achievement (achievements.py) and publishing it once ("tourney" post) all need them to
  have won at least one match by playing it (reason "played"), so a bracket of no-shows
  or forfeits isn't a free trophy.
- League (#85): a match's game is saved in game_results like any 2-player room game, so
  it counts as one. A match's room can't start a second game nor go back to the lobby
  mid-game, so it can't be replayed for points; the tournament itself adds none.

Notifications: tournament_invite, tournament_match ("te toca jugar"), tournament_result
(each player, after a match that isn't the final), tournament_won (champion),
tournament_end (everyone else) and tournament_cancel.
"""

import random
import secrets
import asyncio
import logging

from fastapi import APIRouter, HTTPException, Depends
from pydantic import BaseModel

from auth import get_current_user
from database import get_connection
from notifications import notify
from posts import FRIEND_IDS_SQL
import achievements
import game

router = APIRouter(prefix="/tournaments", tags=["tournaments"])
logger = logging.getLogger("oido.tournaments")

SIZES = (4, 8, 16)
MATCH_DEADLINE_HOURS = 48
MAX_OPEN_CREATED = 3  # pending or active tournaments a user can have created at once
LIST_LIMIT = 20
FINISHED_LIST_DAYS = 30
SETTLE_PASSES = 32  # a 16-player bracket has 15 matches
RECORD_ATTEMPTS = 3
RECORD_RETRY_SECONDS = 1

# match_id -> (winner_id, reason) of room games that couldn't be recorded (DB down):
# settle_due records them before any deadline is applied.
_unrecorded: dict[int, tuple[int, str]] = {}


def round_count(size: int) -> int:
    return size.bit_length() - 1


def _lock(cursor, tournament_id: int) -> dict | None:
    """The tournament row, locked until commit: serializes everything that changes its bracket.

    Reads of its players and matches after it must be locking (FOR UPDATE) too: a plain read
    sees the transaction's snapshot, which can predate the other transaction that held the lock."""
    cursor.execute("SELECT * FROM tournaments WHERE id = %s FOR UPDATE", (tournament_id,))
    return cursor.fetchone()


def _friend_ids(cursor, user_id: int, ids: set[int]) -> set[int]:
    if not ids:
        return set()
    placeholders = ",".join(["%s"] * len(ids))
    cursor.execute(
        f"SELECT id FROM users WHERE id IN ({placeholders}) AND id IN ({FRIEND_IDS_SQL})",
        [*ids, user_id, user_id, user_id],
    )
    return {r["id"] for r in cursor.fetchall()}


def _make_ready(cursor, tournament_id: int, match: dict):
    """Open a match whose two players are known: its deadline starts, both are told."""
    cursor.execute(
        "UPDATE tournament_matches SET status = 'ready', deadline_at = NOW() + INTERVAL %s HOUR"
        " WHERE id = %s AND status = 'waiting'",
        (MATCH_DEADLINE_HOURS, match["id"]),
    )
    p1, p2 = match["player1_id"], match["player2_id"]
    for uid, rival in ((p1, p2), (p2, p1)):
        if uid is not None and rival is not None:
            notify(cursor, uid, "tournament_match", {"tournamentId": tournament_id, "matchId": match["id"], "actorId": rival})


def _start(cursor, tournament: dict):
    """Seed the accepted players at random and create the bracket; round 1 is ready."""
    tid, size = tournament["id"], tournament["size"]
    cursor.execute(
        "SELECT user_id FROM tournament_players WHERE tournament_id = %s AND status = 'accepted' FOR UPDATE", (tid,)
    )
    ids = [r["user_id"] for r in cursor.fetchall()]
    random.shuffle(ids)
    for seed, uid in enumerate(ids):
        cursor.execute(
            "UPDATE tournament_players SET seed = %s WHERE tournament_id = %s AND user_id = %s", (seed, tid, uid)
        )
    for rnd in range(1, round_count(size) + 1):
        for slot in range(size >> rnd):
            p1, p2 = (ids[2 * slot], ids[2 * slot + 1]) if rnd == 1 else (None, None)
            cursor.execute(
                "INSERT INTO tournament_matches (tournament_id, round_no, slot, player1_id, player2_id)"
                " VALUES (%s, %s, %s, %s, %s)",
                (tid, rnd, slot, p1, p2),
            )
            if rnd == 1:
                _make_ready(cursor, tid, {"id": cursor.lastrowid, "player1_id": p1, "player2_id": p2})
    cursor.execute("UPDATE tournaments SET status = 'active', started_at = NOW() WHERE id = %s", (tid,))
    logger.info("tournament=%s started, seeds=%s", tid, ids)


def _finish(cursor, tournament: dict, champion_id: int | None):
    tid = tournament["id"]
    cursor.execute(
        "UPDATE tournaments SET status = 'finished', champion_id = %s, finished_at = NOW()"
        " WHERE id = %s AND status = 'active'",
        (champion_id, tid),
    )
    cursor.execute(
        "SELECT user_id FROM tournament_players WHERE tournament_id = %s AND status = 'accepted' FOR UPDATE", (tid,)
    )
    others = [r["user_id"] for r in cursor.fetchall() if r["user_id"] != champion_id]
    for uid in others:
        notify(cursor, uid, "tournament_end", {"tournamentId": tid, **({"actorId": champion_id} if champion_id else {})})
    if champion_id is not None:
        notify(cursor, champion_id, "tournament_won", {"tournamentId": tid})
        achievements.unlock_due(cursor, champion_id, achievements.load_stats(cursor, champion_id))
    logger.info("tournament=%s finished, champion=%s", tid, champion_id)


def decide(cursor, tournament: dict, match: dict, winner_id: int | None, reason: str) -> bool:
    """Record a ready match's winner and advance the bracket. The tournament must be locked
    (_lock); the caller commits. False if the match was already decided."""
    cursor.execute(
        "UPDATE tournament_matches SET status = 'done', winner_id = %s, reason = %s, finished_at = NOW()"
        " WHERE id = %s AND status = 'ready'",
        (winner_id, reason, match["id"]),
    )
    if cursor.rowcount != 1:
        return False
    tid = tournament["id"]
    logger.info("tournament=%s match=%s winner=%s (%s)", tid, match["id"], winner_id, reason)
    room = game.rooms.get(match.get("room_id") or "")
    if room and room.match and room.match["matchId"] == match["id"]:
        room.match["done"] = True
    if match["round_no"] == round_count(tournament["size"]):
        _finish(cursor, tournament, winner_id)
        return True
    p1, p2 = match["player1_id"], match["player2_id"]
    for uid, rival in ((p1, p2), (p2, p1)):
        if uid is not None:
            notify(cursor, uid, "tournament_result", {
                "tournamentId": tid, "matchId": match["id"], "won": uid == winner_id, "reason": reason,
                **({"actorId": rival} if rival is not None else {}),
            })
    nxt_round, nxt_slot = match["round_no"] + 1, match["slot"] // 2
    column = "player1_id" if match["slot"] % 2 == 0 else "player2_id"
    cursor.execute(
        f"UPDATE tournament_matches SET {column} = %s WHERE tournament_id = %s AND round_no = %s AND slot = %s",
        (winner_id, tid, nxt_round, nxt_slot),
    )
    cursor.execute(
        "SELECT COUNT(*) AS n FROM tournament_matches WHERE tournament_id = %s AND round_no = %s"
        " AND slot IN (%s, %s) AND status = 'done' FOR UPDATE",
        (tid, match["round_no"], 2 * nxt_slot, 2 * nxt_slot + 1),
    )
    if cursor.fetchone()["n"] == 2:
        cursor.execute(
            "SELECT id, player1_id, player2_id FROM tournament_matches"
            " WHERE tournament_id = %s AND round_no = %s AND slot = %s FOR UPDATE",
            (tid, nxt_round, nxt_slot),
        )
        _make_ready(cursor, tid, cursor.fetchone())
    return True


def _in_play(match: dict) -> bool:
    """The match's game is on in its room and not left idle (see game.MATCH_IDLE_SECONDS)."""
    room = game.rooms.get(match.get("room_id") or "")
    return bool(room and room.match and room.match["matchId"] == match["id"] and room._match_live())


def _deadline_winner(match: dict) -> int | None:
    p1, p2 = match["player1_id"], match["player2_id"]
    if p1 is None or p2 is None:
        return p1 if p2 is None else p2
    if match["player1_seen"] != match["player2_seen"]:
        return p1 if match["player1_seen"] else p2
    return random.choice((p1, p2))


def settle_due(cursor, tournament_ids: list[int]) -> int:
    """Decide the ready matches past their deadline or missing a player (see the module
    docstring). Locks each tournament it changes; the caller commits. Returns how many."""
    if not tournament_ids:
        return 0
    placeholders = ",".join(["%s"] * len(tournament_ids))
    settled = 0
    for match_id, (winner_id, reason) in list(_unrecorded.items()):
        cursor.execute("SELECT tournament_id FROM tournament_matches WHERE id = %s", (match_id,))
        row = cursor.fetchone()
        if not row:
            _unrecorded.pop(match_id, None)
            continue
        if row["tournament_id"] not in tournament_ids:
            continue
        tournament = _lock(cursor, row["tournament_id"])
        cursor.execute("SELECT * FROM tournament_matches WHERE id = %s FOR UPDATE", (match_id,))
        match = cursor.fetchone()
        if match["status"] == "ready" and decide(cursor, tournament, match, winner_id, reason):
            settled += 1
        _unrecorded.pop(match_id, None)
    for _ in range(SETTLE_PASSES):
        cursor.execute(
            f"SELECT id, tournament_id FROM tournament_matches WHERE tournament_id IN ({placeholders})"
            " AND status = 'ready' AND (deadline_at < NOW() OR player1_id IS NULL OR player2_id IS NULL)"
            " ORDER BY round_no, slot",
            list(tournament_ids),
        )
        due = cursor.fetchall()
        progressed = False
        for row in due:
            tournament = _lock(cursor, row["tournament_id"])
            cursor.execute("SELECT * FROM tournament_matches WHERE id = %s FOR UPDATE", (row["id"],))
            match = cursor.fetchone()
            if not tournament or not match or match["status"] != "ready":
                continue
            missing = match["player1_id"] is None or match["player2_id"] is None
            if not missing and _in_play(match):
                continue
            if decide(cursor, tournament, match, _deadline_winner(match), "forfeit" if missing else "deadline"):
                settled += 1
                progressed = True
        if not progressed:
            break
    return settled


def record_room_result(match_id: int, winner_id: int, reason: str):
    """A match's room game ended (game.py): record it. Blocking."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute("SELECT tournament_id FROM tournament_matches WHERE id = %s", (match_id,))
        row = cursor.fetchone()
        if not row:
            return
        tournament = _lock(cursor, row["tournament_id"])
        cursor.execute("SELECT * FROM tournament_matches WHERE id = %s FOR UPDATE", (match_id,))
        match = cursor.fetchone()
        if tournament and match and winner_id in (match["player1_id"], match["player2_id"]):
            decide(cursor, tournament, match, winner_id, reason)
        conn.commit()
    finally:
        cursor.close()
        conn.close()


async def record_room_result_safely(match_id: int, winner_id: int, reason: str):
    """record_room_result off the event loop, retried (the pool may be busy with the game's
    own saves); a failure is logged, never breaks the room. Recording twice is a no-op."""
    for attempt in range(RECORD_ATTEMPTS):
        try:
            await asyncio.to_thread(record_room_result, match_id, winner_id, reason)
            return
        except Exception:
            if attempt == RECORD_ATTEMPTS - 1:
                logger.exception("could not record match=%s, kept for settle_due", match_id)
                _unrecorded[match_id] = (winner_id, reason)
                return
            await asyncio.sleep(RECORD_RETRY_SECONDS)


def _match_room(match: dict, host_name: str) -> "game.RoomState":
    """The match's room, created (keeping its id when free) if it's not in memory."""
    room = game.rooms.get(match["room_id"] or "")
    if room and room.match and room.match["matchId"] == match["id"]:
        return room
    room_id = match["room_id"]
    while not room_id or room_id in game.rooms:
        room_id = secrets.token_urlsafe(6)
    room = game.RoomState(room_id, match["player1_id"], host_name, {match["player2_id"]})
    room.match = {"tournamentId": match["tournament_id"], "matchId": match["id"], "done": False}
    game.rooms[room_id] = room
    logger.info("room=%s created for tournament=%s match=%s", room_id, match["tournament_id"], match["id"])
    return room


# ── Serialization ──

def _user(row: dict | None) -> dict | None:
    if not row:
        return None
    return {"id": row["id"], "username": row["username"], "avatar": row.get("avatar") or "default"}


def _users(cursor, ids) -> dict[int, dict]:
    ids = {i for i in ids if i is not None}
    if not ids:
        return {}
    placeholders = ",".join(["%s"] * len(ids))
    cursor.execute(f"SELECT id, username, avatar FROM users WHERE id IN ({placeholders})", list(ids))
    return {r["id"]: _user(r) for r in cursor.fetchall()}


def _detail(cursor, tournament: dict, viewer_id: int) -> dict:
    tid = tournament["id"]
    cursor.execute(
        "SELECT user_id, status, seed FROM tournament_players WHERE tournament_id = %s ORDER BY seed, created_at, user_id",
        (tid,),
    )
    players = cursor.fetchall()
    cursor.execute(
        "SELECT id, round_no, slot, player1_id, player2_id, winner_id, status, reason, room_id,"
        " TIMESTAMPDIFF(SECOND, NOW(), deadline_at) AS seconds_left"
        " FROM tournament_matches WHERE tournament_id = %s ORDER BY round_no, slot",
        (tid,),
    )
    matches = cursor.fetchall()
    users = _users(
        cursor,
        [tournament["creator_id"], tournament["champion_id"], *(p["user_id"] for p in players)]
        + [m[k] for m in matches for k in ("player1_id", "player2_id")],
    )
    me = next((p for p in players if p["user_id"] == viewer_id), None)
    return {
        "id": tid,
        "size": tournament["size"],
        "status": tournament["status"],
        "rounds": round_count(tournament["size"]),
        "creator": users.get(tournament["creator_id"]),
        "champion": users.get(tournament["champion_id"]),
        "createdAt": tournament["created_at"].isoformat() if tournament.get("created_at") else None,
        "players": [
            {"user": users.get(p["user_id"]), "status": p["status"], "seed": p["seed"]}
            for p in players if p["user_id"] in users
        ],
        "matches": [
            {
                "id": m["id"],
                "round": m["round_no"],
                "slot": m["slot"],
                "player1": users.get(m["player1_id"]),
                "player2": users.get(m["player2_id"]),
                "winnerId": m["winner_id"],
                "status": m["status"],
                "reason": m["reason"],
                "secondsLeft": max(int(m["seconds_left"]), 0) if m["status"] == "ready" and m["seconds_left"] is not None else None,
                "live": m["status"] == "ready" and _in_play(m),
                "mine": viewer_id in (m["player1_id"], m["player2_id"]),
            }
            for m in matches
        ],
        "me": {
            "status": me["status"] if me else None,
            "isCreator": tournament["creator_id"] == viewer_id,
            "canPost": tournament["champion_id"] == viewer_id and not tournament["posted"]
            and any(m["winner_id"] == viewer_id and m["reason"] == "played" for m in matches),
        },
        "rules": {
            "matchRounds": game.MATCH_ROUNDS,
            "maxRounds": game.MATCH_MAX_ROUNDS,
            "deadlineHours": MATCH_DEADLINE_HOURS,
        },
    }


def _viewable(cursor, tournament_id: int, user_id: int) -> dict:
    """The tournament if the user is (or was invited as) a participant; 404 otherwise."""
    cursor.execute(
        "SELECT t.* FROM tournaments t JOIN tournament_players p ON p.tournament_id = t.id AND p.user_id = %s"
        " WHERE t.id = %s",
        (user_id, tournament_id),
    )
    tournament = cursor.fetchone()
    if not tournament:
        raise HTTPException(status_code=404, detail="Torneo no encontrado")
    return tournament


def _active_ids(cursor, user_id: int) -> list[int]:
    cursor.execute(
        "SELECT t.id FROM tournaments t JOIN tournament_players p ON p.tournament_id = t.id"
        " WHERE p.user_id = %s AND t.status = 'active'",
        (user_id,),
    )
    return [r["id"] for r in cursor.fetchall()]


def tournament_post_payload(cursor, user_id: int, tournament_id: int | None) -> dict:
    """Payload of a "tourney" post: a tournament the user won, marked as posted (in the
    post's transaction, so it's published at most once)."""
    if tournament_id is None:
        raise HTTPException(status_code=400, detail="Falta el torneo")
    cursor.execute(
        "UPDATE tournaments SET posted = 1 WHERE id = %s AND champion_id = %s AND status = 'finished' AND posted = 0"
        # Same rule as the trophy: a champion who never won a match by playing it can't post it
        " AND EXISTS (SELECT 1 FROM tournament_matches m"
        "  WHERE m.tournament_id = tournaments.id AND m.winner_id = %s AND m.reason = 'played')",
        (tournament_id, user_id, user_id),
    )
    if cursor.rowcount != 1:
        raise HTTPException(status_code=400, detail="Ese torneo no se puede publicar (ya lo publicaste, no lo ganaste o no ganaste ningún partido jugándolo)")
    cursor.execute("SELECT size FROM tournaments WHERE id = %s", (tournament_id,))
    size = cursor.fetchone()["size"]
    cursor.execute(
        "SELECT u.username FROM tournament_matches m JOIN users u"
        " ON u.id = IF(m.player1_id = m.winner_id, m.player2_id, m.player1_id)"
        " WHERE m.tournament_id = %s AND m.round_no = %s",
        (tournament_id, round_count(size)),
    )
    runner_up = cursor.fetchone()
    return {"tournamentId": tournament_id, "size": size, "runnerUp": runner_up["username"] if runner_up else None}


# ── Endpoints ──

class CreateTournamentBody(BaseModel):
    size: int
    invited_ids: list[int]


class InviteBody(BaseModel):
    invited_ids: list[int]


class RespondBody(BaseModel):
    accept: bool


def _invite(cursor, tournament: dict, user_id: int, invited_ids: list[int]):
    """Invite friends to a pending tournament (re-inviting who declined), within its seats."""
    tid = tournament["id"]
    wanted = set(invited_ids) - {user_id}
    if not wanted:
        raise HTTPException(status_code=400, detail="Invitá al menos a un amigo")
    if _friend_ids(cursor, user_id, wanted) != wanted:
        raise HTTPException(status_code=400, detail="Algunos usuarios no son tus amigos")
    cursor.execute("SELECT user_id, status FROM tournament_players WHERE tournament_id = %s FOR UPDATE", (tid,))
    current = {r["user_id"]: r["status"] for r in cursor.fetchall()}
    new = {uid for uid in wanted if current.get(uid) in (None, "declined")}
    if not new:
        raise HTTPException(status_code=400, detail="Ya invitaste a esos amigos")
    taken = sum(1 for s in current.values() if s != "declined")
    if taken + len(new) > tournament["size"]:
        raise HTTPException(
            status_code=400,
            detail=f"El torneo es de {tournament['size']} jugadores: quedan {tournament['size'] - taken} lugares",
        )
    for uid in new:
        cursor.execute(
            "INSERT INTO tournament_players (tournament_id, user_id, status) VALUES (%s, %s, 'invited')"
            " ON DUPLICATE KEY UPDATE status = 'invited'",
            (tid, uid),
        )
        notify(cursor, uid, "tournament_invite", {"tournamentId": tid, "actorId": user_id})


@router.post("")
def create_tournament(body: CreateTournamentBody, user: dict = Depends(get_current_user)):
    if body.size not in SIZES:
        raise HTTPException(status_code=400, detail="El torneo tiene que ser de 4, 8 o 16 jugadores")
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(
            "SELECT COUNT(*) AS n FROM tournaments WHERE creator_id = %s AND status IN ('pending', 'active')",
            (user["id"],),
        )
        if cursor.fetchone()["n"] >= MAX_OPEN_CREATED:
            raise HTTPException(status_code=400, detail=f"Ya tenés {MAX_OPEN_CREATED} torneos en curso: terminá alguno antes de armar otro")
        cursor.execute("INSERT INTO tournaments (creator_id, size) VALUES (%s, %s)", (user["id"], body.size))
        tid = cursor.lastrowid
        cursor.execute(
            "INSERT INTO tournament_players (tournament_id, user_id, status) VALUES (%s, %s, 'accepted')",
            (tid, user["id"]),
        )
        tournament = _lock(cursor, tid)
        _invite(cursor, tournament, user["id"], body.invited_ids)
        conn.commit()
        logger.info("tournament=%s created by user_id=%s, size=%s", tid, user["id"], body.size)
        return _detail(cursor, tournament, user["id"])
    except Exception:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router.get("")
def list_tournaments(user: dict = Depends(get_current_user)):
    """The user's pending and active tournaments, and the ones finished in the last days."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        if settle_due(cursor, _active_ids(cursor, user["id"])):
            conn.commit()
        cursor.execute(
            "SELECT t.id, t.size, t.status, t.creator_id, t.champion_id, p.status AS my_status,"
            " (SELECT COUNT(*) FROM tournament_players a WHERE a.tournament_id = t.id AND a.status = 'accepted') AS accepted,"
            " (SELECT COUNT(*) FROM tournament_matches m WHERE m.tournament_id = t.id AND m.status = 'ready'"
            "  AND %s IN (m.player1_id, m.player2_id)) AS my_turn"
            " FROM tournaments t JOIN tournament_players p ON p.tournament_id = t.id AND p.user_id = %s"
            " WHERE p.status <> 'declined' AND (t.status IN ('pending', 'active')"
            f"  OR (t.status = 'finished' AND t.finished_at >= NOW() - INTERVAL {FINISHED_LIST_DAYS} DAY))"
            " ORDER BY t.id DESC LIMIT %s",
            (user["id"], user["id"], LIST_LIMIT),
        )
        rows = cursor.fetchall()
        users = _users(cursor, [r["creator_id"] for r in rows] + [r["champion_id"] for r in rows])
        return [
            {
                "id": r["id"],
                "size": r["size"],
                "status": r["status"],
                "creator": users.get(r["creator_id"]),
                "champion": users.get(r["champion_id"]),
                "accepted": r["accepted"],
                "myStatus": r["my_status"],
                "myTurn": bool(r["my_turn"]),
            }
            for r in rows
        ]
    finally:
        cursor.close()
        conn.close()


@router.get("/{tournament_id}")
def get_tournament(tournament_id: int, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        tournament = _viewable(cursor, tournament_id, user["id"])
        if tournament["status"] == "active" and settle_due(cursor, [tournament_id]):
            conn.commit()
            tournament = _viewable(cursor, tournament_id, user["id"])
        return _detail(cursor, tournament, user["id"])
    finally:
        cursor.close()
        conn.close()


@router.post("/{tournament_id}/invite")
def invite_more(tournament_id: int, body: InviteBody, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        _viewable(cursor, tournament_id, user["id"])
        tournament = _lock(cursor, tournament_id)
        if tournament["creator_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Solo quien armó el torneo puede invitar")
        if tournament["status"] != "pending":
            raise HTTPException(status_code=409, detail="El torneo ya empezó o se canceló")
        _invite(cursor, tournament, user["id"], body.invited_ids)
        conn.commit()
        return _detail(cursor, tournament, user["id"])
    except Exception:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router.post("/{tournament_id}/respond")
def respond(tournament_id: int, body: RespondBody, user: dict = Depends(get_current_user)):
    """Accept or decline an invitation; also backing out after accepting, before it starts."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        _viewable(cursor, tournament_id, user["id"])
        tournament = _lock(cursor, tournament_id)
        if tournament["status"] != "pending":
            raise HTTPException(status_code=409, detail="El torneo ya empezó o se canceló")
        if tournament["creator_id"] == user["id"]:
            raise HTTPException(status_code=400, detail="Armaste este torneo: si no querés jugarlo, cancelalo")
        cursor.execute(
            "SELECT status FROM tournament_players WHERE tournament_id = %s AND user_id = %s FOR UPDATE",
            (tournament_id, user["id"]),
        )
        current = cursor.fetchone()["status"]
        status = "accepted" if body.accept else "declined"
        if current == status or (current == "declined" and body.accept):
            raise HTTPException(status_code=409, detail="Ya respondiste esta invitación")
        cursor.execute(
            "UPDATE tournament_players SET status = %s WHERE tournament_id = %s AND user_id = %s",
            (status, tournament_id, user["id"]),
        )
        cursor.execute(
            "SELECT COUNT(*) AS n FROM tournament_players WHERE tournament_id = %s AND status = 'accepted' FOR UPDATE",
            (tournament_id,),
        )
        if cursor.fetchone()["n"] == tournament["size"]:
            _start(cursor, tournament)
            tournament = _lock(cursor, tournament_id)
        conn.commit()
        return _detail(cursor, tournament, user["id"])
    except Exception:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router.post("/{tournament_id}/cancel")
def cancel(tournament_id: int, user: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        _viewable(cursor, tournament_id, user["id"])
        tournament = _lock(cursor, tournament_id)
        if tournament["creator_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Solo quien armó el torneo puede cancelarlo")
        if tournament["status"] != "pending":
            raise HTTPException(status_code=409, detail="Solo se puede cancelar un torneo que no empezó")
        cursor.execute("UPDATE tournaments SET status = 'cancelled' WHERE id = %s", (tournament_id,))
        cursor.execute(
            "SELECT user_id FROM tournament_players WHERE tournament_id = %s AND status <> 'declined' FOR UPDATE",
            (tournament_id,),
        )
        for r in cursor.fetchall():
            notify(cursor, r["user_id"], "tournament_cancel", {"tournamentId": tournament_id, "actorId": user["id"]})
        conn.commit()
        tournament["status"] = "cancelled"
        return _detail(cursor, tournament, user["id"])
    except Exception:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router.post("/{tournament_id}/matches/{match_id}/play")
def play_match(tournament_id: int, match_id: int, user: dict = Depends(get_current_user)):
    """Open the room of the user's ready match (it counts as showing up for the deadline)."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        _viewable(cursor, tournament_id, user["id"])
        settle_due(cursor, [tournament_id])
        conn.commit()
        cursor.execute(
            "SELECT m.*, (SELECT username FROM users WHERE id = m.player1_id) AS host_name FROM tournament_matches m"
            " WHERE m.id = %s AND m.tournament_id = %s FOR UPDATE",
            (match_id, tournament_id),
        )
        match = cursor.fetchone()
        if not match:
            raise HTTPException(status_code=404, detail="Partido no encontrado")
        if user["id"] not in (match["player1_id"], match["player2_id"]):
            raise HTTPException(status_code=403, detail="Este partido no es tuyo")
        if match["status"] == "done":
            raise HTTPException(status_code=409, detail="Este partido ya se jugó")
        if match["status"] != "ready":
            raise HTTPException(status_code=409, detail="Tu rival todavía no está definido")
        seen = "player1_seen" if user["id"] == match["player1_id"] else "player2_seen"
        room = _match_room(match, match["host_name"])
        cursor.execute(
            f"UPDATE tournament_matches SET {seen} = 1, room_id = %s WHERE id = %s", (room.room_id, match_id)
        )
        conn.commit()
        return {"roomId": room.room_id}
    finally:
        cursor.close()
        conn.close()
