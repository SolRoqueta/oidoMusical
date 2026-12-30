"""Profile game stats (#49, #8): GET /stats/users/{id}, aggregated from game_results,
game_hits and daily_results."""

from datetime import date, timedelta

import achievements
import game

ZERO = {
    "solo": {"games": 0, "hits": 0, "rounds": 0, "accuracy": None, "bestStreak": 0},
    "room": {"games": 0, "wins": 0},
    "hums": 0,
    "topGenres": [],
    "daily": {"played": 0, "solved": 0},
}


def _stats(client, viewer, user_id):
    r = client.get(f"/stats/users/{user_id}", headers=viewer["headers"])
    assert r.status_code == 200, r.text
    return r.json()


def _result(db, user, mode="solo", score=0, rounds=5, place=None, players=1, best_streak=None, game_key=None):
    db.execute(
        "INSERT INTO game_results (user_id, mode, game_key, score, rounds, place, players, best_streak)"
        " VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
        (user["id"], mode, game_key, score, rounds, place, players, best_streak),
    )


def _hit(db, user, method="typed", genre_id=None, genre=None, mode="solo", track_id=1):
    db.execute(
        "INSERT INTO game_hits (user_id, mode, method, track_id, genre_id, genre) VALUES (%s, %s, %s, %s, %s, %s)",
        (user["id"], mode, method, track_id, genre_id, genre),
    )


def _daily(db, user, day, solved, finished=True):
    db.execute(
        "INSERT INTO daily_results (user_id, day, attempts, solved, finished) VALUES (%s, %s, 1, %s, %s)",
        (user["id"], day, int(solved), int(finished)),
    )


def test_new_user_has_zero_stats(client, make_user):
    ana = make_user()
    assert _stats(client, ana, ana["id"]) == ZERO


def test_solo_aggregation(client, make_user, db):
    ana, beto = make_user(), make_user()
    _result(db, ana, score=3, rounds=5, best_streak=2)
    _result(db, ana, score=4, rounds=5, best_streak=4)
    _result(db, ana, score=0, rounds=2, best_streak=0)
    _result(db, beto, score=10, rounds=10, best_streak=10)  # someone else's
    _result(db, ana, mode="online", score=900, rounds=5, place=2, players=3, game_key="g1")  # not solo

    solo = _stats(client, ana, ana["id"])["solo"]
    # 7 of 12: 58.3% -> 58
    assert solo == {"games": 3, "hits": 7, "rounds": 12, "accuracy": 58, "bestStreak": 4}


def test_solo_run_finished_over_http_shows_up(client, make_user, monkeypatch):
    """A real solo run (#8): playing updates the stats."""
    song = {"id": 101, "title": "Bohemian Rhapsody", "artist": "Queen", "artist_id": 11, "album": "A Night at the Opera",
            "cover": "", "preview_url": "https://cdn.example/preview-101.mp3"}

    async def fake_chart(genre_id=0):
        return [dict(song)]

    async def fake_lookup(track_id):
        return {"id": 101, "title": "Bohemian Rhapsody", "artist": "Queen"} if track_id == 101 else None

    async def no_achievements(user_id, hit=None):
        return []

    monkeypatch.setattr(game, "_fetch_chart_tracks", fake_chart)
    monkeypatch.setattr(game, "_lookup_track", fake_lookup)
    monkeypatch.setattr(achievements, "check_safely", no_achievements)

    ana = make_user()
    token = client.get("/game/song", headers=ana["headers"]).json()["sessionToken"]
    assert client.post("/game/answer", json={"sessionToken": token, "trackId": 101}, headers=ana["headers"]).status_code == 200
    client.get("/game/song", headers=ana["headers"])  # skipped: a miss
    assert client.post("/game/solo/finish", headers=ana["headers"]).status_code == 200

    assert _stats(client, ana, ana["id"])["solo"] == {"games": 1, "hits": 1, "rounds": 2, "accuracy": 50, "bestStreak": 1}


def test_room_games_and_wins_follow_the_champion_definition(client, make_user, db):
    ana, beto = make_user(), make_user()
    min_rounds = achievements.CHAMPION_MIN_ROUNDS
    # A real win: 1st of 2, with points, full-length game
    _result(db, ana, mode="online", score=500, rounds=min_rounds, place=1, players=2, game_key="win")
    _result(db, beto, mode="online", score=100, rounds=min_rounds, place=2, players=2, game_key="win")
    # A tie for 1st also wins (in person counts too)
    _result(db, ana, mode="in_person", score=3, rounds=min_rounds + 1, place=1, players=2, game_key="tie")
    _result(db, beto, mode="in_person", score=3, rounds=min_rounds + 1, place=1, players=2, game_key="tie")
    # Not wins: alone, no points, too short, left while ahead, 2nd place
    _result(db, ana, mode="online", score=500, rounds=min_rounds, place=1, players=1, game_key="alone")
    _result(db, ana, mode="online", score=0, rounds=min_rounds, place=1, players=2, game_key="zero")
    _result(db, ana, mode="online", score=500, rounds=min_rounds - 1, place=1, players=2, game_key="short")
    _result(db, ana, mode="online", score=500, rounds=min_rounds, place=1, players=2, game_key="left")
    _result(db, beto, mode="online", score=900, rounds=min_rounds + 2, place=1, players=1, game_key="left")
    _result(db, ana, mode="online", score=10, rounds=min_rounds, place=2, players=2, game_key="second")
    # Left and came back to the same game: one game, not two
    _result(db, ana, mode="online", score=1, rounds=1, place=2, players=2, game_key="second")
    _result(db, ana, score=5, rounds=5)  # solo, not a room game

    assert _stats(client, ana, ana["id"])["room"] == {"games": 7, "wins": 2}
    # Same wins as the achievement counts
    assert achievements.load_stats(db, ana["id"])["wins"] == 2
    assert _stats(client, ana, beto["id"])["room"] == {"games": 3, "wins": 1}


def test_top_genres_hums_and_daily(client, make_user, db):
    ana, beto = make_user(), make_user()
    for i in range(3):
        _hit(db, ana, genre_id=152, genre="Rock", track_id=i)
    for i in range(2):
        _hit(db, ana, genre_id=116, genre="Rap/Hip Hop", track_id=i)
    _hit(db, ana, genre_id=132, genre="Pop", method="hum")
    _hit(db, ana, genre_id=197, genre="Latina")
    _hit(db, ana, method="hum")            # all genres: no genre
    _hit(db, ana, method="hum", mode="online")
    for i in range(5):
        _hit(db, beto, genre_id=85, genre="Alternativo", track_id=i)  # someone else's

    today = date.today()
    _daily(db, ana, today - timedelta(days=2), solved=True)
    _daily(db, ana, today - timedelta(days=1), solved=False)
    _daily(db, ana, today, solved=False, finished=False)  # still playing today

    stats = _stats(client, ana, ana["id"])
    # Ties (Latina and Pop, 1 hit each) go by name
    assert stats["topGenres"] == [
        {"id": 152, "name": "Rock", "hits": 3},
        {"id": 116, "name": "Rap/Hip Hop", "hits": 2},
        {"id": 197, "name": "Latina", "hits": 1},
    ]
    assert stats["hums"] == 3
    assert stats["daily"] == {"played": 2, "solved": 1}


def test_anyone_logged_in_sees_a_public_profiles_stats(client, make_user, db):
    ana, beto = make_user(), make_user()  # not friends
    _result(db, ana, score=2, rounds=4, best_streak=2)
    assert _stats(client, beto, ana["id"])["solo"]["games"] == 1


def test_stats_require_login(client, make_user):
    ana = make_user()
    assert client.get(f"/stats/users/{ana['id']}").status_code in (401, 403)


def test_unknown_user_is_404(client, make_user):
    ana = make_user()
    assert client.get("/stats/users/999999", headers=ana["headers"]).status_code == 404


def test_top_genre_without_a_name_is_null(client, make_user, db):
    """game_hits.genre is NULL when the genre names weren't cached yet: the id still counts, the UI names it."""
    ana = make_user()
    _hit(db, ana, genre_id=152, genre=None)
    _hit(db, ana, genre_id=152, genre=None, track_id=2)
    assert _stats(client, ana, ana["id"])["topGenres"] == [{"id": 152, "name": None, "hits": 2}]
