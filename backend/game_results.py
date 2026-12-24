"""Finished game results, recorded by the server (table game_results).

The game code (game.py) calls save_results() when a solo run or a player's room
game ends, with numbers it counted itself (answers are validated server-side), so
a "game" post (#54) only ever shows a real result. #8 (solo stats) and #9 (room
results and ranking) can read the same table.
"""

import logging

from database import get_connection

logger = logging.getLogger("oido.game_results")

MODE_SOLO = "solo"
VARIANT_NORMAL = "normal"


def competition_places(scores: dict[int, int]) -> dict[int, int]:
    """user_id -> place, highest score first; ties share the place (1, 1, 3)."""
    ordered = sorted(scores.values(), reverse=True)
    return {uid: ordered.index(score) + 1 for uid, score in scores.items()}


def save_results(rows: list[dict]) -> list[int]:
    """Insert result rows ({user_id, mode, variant?, game_key?, score, rounds, place?, players, best_streak?,
    league_score?}).

    Returns the new ids in the same order. Blocking: call it with asyncio.to_thread
    from async code.
    """
    if not rows:
        return []
    conn = get_connection()
    cursor = conn.cursor()
    try:
        ids = []
        for row in rows:
            cursor.execute(
                "INSERT INTO game_results"
                " (user_id, mode, variant, game_key, score, rounds, place, players, best_streak, league_score)"
                " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    row["user_id"], row["mode"], row.get("variant") or VARIANT_NORMAL, row.get("game_key"),
                    row["score"], row["rounds"], row.get("place"), row.get("players", 1), row.get("best_streak"),
                    row.get("league_score"),
                ),
            )
            ids.append(cursor.lastrowid)
        conn.commit()
        return ids
    finally:
        cursor.close()
        conn.close()


def result_info(row: dict, result_id: int | None = None) -> dict:
    """API shape of a result (also what a game post stores as its payload)."""
    return {
        "resultId": result_id if result_id is not None else row["id"],
        "mode": row["mode"],
        "variant": row.get("variant") or VARIANT_NORMAL,
        "score": row["score"],
        "rounds": row["rounds"],
        "place": row.get("place"),
        "players": row.get("players", 1),
        "bestStreak": row.get("best_streak"),
    }
