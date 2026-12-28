"""RoomState, the multiplayer state machine in game.py, driven directly with fake sockets.

Deezer, ACRCloud, achievements and result saving are replaced by fakes; the round
timers run for real but with their durations shrunk to a few hundredths of a second.
"""

import asyncio
from types import SimpleNamespace

import pytest

import achievements
import game
import game_results
import recognition
from game import PlayerConnection, RoomState

# Captured before any fixture replaces it
REAL_SAVE_RESULTS = game_results.save_results

SONG = {
    "id": 101, "title": "Bohemian Rhapsody (Remastered 2011)", "artist": "Queen", "artist_id": 11,
    "album": "A Night at the Opera", "cover": "https://cdn.example/cover.jpg",
    "preview_url": "https://cdn.example/preview-101.mp3",
}
RIGHT = {"trackId": 101}
WRONG = {"trackId": 999}
TRACKS = {
    101: {"id": 101, "title": "Bohemian Rhapsody", "artist": "Queen"},
    999: {"id": 999, "title": "Another One Bites the Dust", "artist": "Queen"},
}


class FakeWS:
    """Records what the server sends; `fail` makes every send raise like a dead socket."""

    def __init__(self):
        self.sent: list[dict] = []
        self.closed: int | None = None
        self.fail = False

    async def send_json(self, msg):
        if self.fail:
            raise RuntimeError("socket gone")
        self.sent.append(msg)

    async def close(self, code: int = 1000):
        self.closed = code

    def types(self) -> list[str]:
        return [m["type"] for m in self.sent]

    def of_type(self, type_: str) -> list[dict]:
        return [m for m in self.sent if m["type"] == type_]

    def last(self, type_: str) -> dict:
        found = self.of_type(type_)
        assert found, f"no {type_!r} message in {self.types()}"
        return found[-1]

    def clear(self):
        self.sent.clear()


async def settle(seconds: float = 0):
    """Let pending tasks (timers, background sends) run."""
    await asyncio.sleep(seconds)
    await asyncio.sleep(0)


@pytest.fixture
def fakes(monkeypatch):
    """Fake Deezer, achievements and result saving. Returns what they recorded."""
    rec = SimpleNamespace(hits=[], saved=[], lookups=[], chart_calls=0)

    async def fake_chart(genre_id=0):
        rec.chart_calls += 1
        return [dict(SONG)]

    async def fake_lookup(track_id):
        rec.lookups.append(track_id)
        return TRACKS.get(track_id)

    async def fake_check(user_id, hit=None):
        rec.hits.append((user_id, hit))
        return []

    def fake_save(rows):
        rec.saved.append([dict(r) for r in rows])
        return list(range(1, len(rows) + 1))

    monkeypatch.setattr(game, "_fetch_chart_tracks", fake_chart)
    monkeypatch.setattr(game, "_lookup_track", fake_lookup)
    monkeypatch.setattr(achievements, "check_safely", fake_check)
    monkeypatch.setattr(game_results, "save_results", fake_save)
    return rec


@pytest.fixture
async def make_room(fakes):
    """Create a room with connected players: make_room(n) -> (room, [ws...]); player i has user id i + 1."""
    created = []

    async def _make(n_players: int = 2, variant: str = game.VARIANT_NORMAL):
        room = RoomState("r1", 1, "p1", set(range(2, n_players + 1)))
        game.rooms[room.room_id] = room
        room.variant = variant
        sockets = []
        for i in range(n_players):
            ws = FakeWS()
            await room.add_player(PlayerConnection(ws, i + 1, f"p{i + 1}", "user"))
            sockets.append(ws)
        for ws in sockets:
            ws.clear()
        created.append(room)
        return room, sockets

    yield _make
    for room in created:
        room._reset()
    await settle()


async def start(room, sockets):
    await room.start_game([])
    for ws in sockets:
        ws.clear()


# ── Lobby ──

async def test_join_sends_state_and_tells_the_others(make_room):
    room, (ws1, ws2) = await make_room(2)
    ws3 = FakeWS()
    room.invited_ids.add(3)
    await room.add_player(PlayerConnection(ws3, 3, "p3", "user"))

    state = ws3.last("state")
    assert state["state"] == RoomState.LOBBY
    assert [p["id"] for p in state["players"]] == [1, 2, 3]
    assert ws1.last("player_event") == {"type": "player_event", "event": "joined", "userId": 3, "username": "p3"}
    assert ws3.of_type("player_event") == []  # not told about themselves
    assert [p["id"] for p in ws2.last("players")["players"]] == [1, 2, 3]


async def test_new_player_cannot_join_a_started_game(make_room):
    room, sockets = await make_room(2)
    await start(room, sockets)
    late = FakeWS()
    assert await room.add_player(PlayerConnection(late, 3, "p3", "user")) is None
    assert late.last("error")["fatal"] is True
    assert late.closed == game.WS_CLOSE_FATAL
    assert 3 not in room.players


async def test_second_tab_takes_over_the_seat(make_room):
    room, (ws1, ws2) = await make_room(2)
    room.players[2].score = 4
    tab = FakeWS()
    seat = await room.add_player(PlayerConnection(tab, 2, "p2", "user"))
    assert seat is room.players[2] and seat.score == 4 and seat.ws is tab
    assert ws2.last("error")["fatal"] is True and ws2.closed == game.WS_CLOSE_FATAL
    assert tab.last("state")["state"] == RoomState.LOBBY


async def test_lobby_disconnect_leaves_right_away(make_room):
    room, (ws1, ws2) = await make_room(2)
    await room.remove_player(2, ws2)
    assert 2 not in room.players
    assert ws1.last("player_event")["event"] == "left"


async def test_remove_player_ignores_a_stale_socket(make_room):
    room, (ws1, ws2) = await make_room(2)
    await room.remove_player(2, FakeWS())
    assert room.players[2].connected is True


async def test_mode_and_variant_only_change_in_the_lobby(make_room):
    room, sockets = await make_room(2)
    await room.set_mode(game.MODE_IN_PERSON)
    await room.set_variant(game.VARIANT_INTRO)
    await room.set_variant("bogus")
    assert (room.mode, room.variant) == (game.MODE_IN_PERSON, game.VARIANT_INTRO)
    assert sockets[1].last("mode")["mode"] == game.MODE_IN_PERSON
    await start(room, sockets)
    await room.set_mode(game.MODE_ONLINE)
    await room.set_variant(game.VARIANT_NORMAL)
    assert (room.mode, room.variant) == (game.MODE_IN_PERSON, game.VARIANT_INTRO)


async def test_hum_it_needs_recognition_configured(make_room, monkeypatch):
    monkeypatch.setattr(recognition, "is_configured", lambda: False)
    room, (ws1, ws2) = await make_room(2)
    await room.set_variant(game.VARIANT_HUM_IT)
    assert room.variant == game.VARIANT_NORMAL
    assert ws1.last("error")["message"] == game.HUM_IT_UNAVAILABLE
    assert ws2.of_type("error") == []


# ── A round ──

async def test_start_game_plays_a_song_for_everyone(make_room):
    room, (ws1, ws2) = await make_room(2)
    room.players[1].score = 3
    await room.start_game([])
    assert room.state == RoomState.PLAYING
    assert room.current_song["id"] == 101
    assert room.players[1].score == 0  # scores reset for a new game
    for ws in (ws1, ws2):
        msg = ws.last("game_start")
        assert msg["previewUrl"] == SONG["preview_url"]
        assert "title" not in msg and "song" not in msg  # the answer is never sent before the reveal
    assert room._play_timer is not None


async def test_right_answer_wins_the_round(make_room, fakes):
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])

    await room.player_stop(2)
    assert room.state == RoomState.THINKING and room.stopper_id == 2
    assert ws1.last("player_stopped")["userId"] == 2
    await room.player_stop(1)  # someone already stopped: ignored
    assert room.stopper_id == 2

    await room.player_answer(2, RIGHT)
    await settle()
    assert room.state == RoomState.ROUND_END
    assert room.players[2].score == 1 and room.rounds_played == 1
    won = ws1.last("round_won")
    assert won["winnerId"] == 2 and won["method"] == "typed"
    assert won["song"]["title"] == SONG["title"]
    assert won["scores"][0] == {"id": 2, "username": "p2", "score": 1, "eliminated": False}
    # The hit is recorded for achievements with the round's genre and the answer time
    [(user_id, hit)] = fakes.hits
    assert user_id == 2 and hit["method"] == "typed" and hit["track_id"] == 101 and hit["seconds"] is not None
    # Timers are gone once the round ended
    assert room._think_timer is None and room._play_timer is None


async def test_only_the_stopper_can_answer(make_room, fakes):
    room, sockets = await make_room(2)
    await start(room, sockets)
    await room.player_answer(1, RIGHT)  # nobody stopped yet
    await room.player_stop(2)
    await room.player_answer(1, RIGHT)  # not the stopper
    await room.player_answer(2, {"trackId": "101"})  # malformed: ignored, no lookup
    assert room.state == RoomState.THINKING
    assert fakes.lookups == []


async def test_wrong_answer_resumes_for_the_rest_then_round_is_lost(make_room):
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])

    await room.player_stop(1)
    await room.player_answer(1, WRONG)
    assert room.state == RoomState.PLAYING
    assert room.players[1].can_stop is False
    wrong = ws2.last("answer_wrong")
    assert wrong["userId"] == 1 and wrong["reason"] == "wrong"
    assert wrong["guess"] == {"title": "Another One Bites the Dust", "artist": "Queen"}
    assert "offset" in wrong

    await room.player_stop(1)  # already used their PARAR this round
    assert room.state == RoomState.PLAYING

    await room.player_stop(2)
    await room.player_give_up(2)
    assert room.state == RoomState.ROUND_END
    lost = ws1.last("round_lost")
    assert lost["reason"] == "give_up" and lost["song"]["title"] == SONG["title"]

    # The next round gives everyone their PARAR back
    await room.next_round()
    assert room.state == RoomState.PLAYING
    assert all(p.can_stop for p in room.players.values())


async def test_keep_listening_resumes_from_the_offset(make_room):
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    await room.player_stop(1)
    await room.player_keep_listening(2)  # not the stopper: ignored
    assert room.state == RoomState.THINKING
    await room.player_keep_listening(1)
    assert room.state == RoomState.PLAYING
    msg = ws2.last("keep_listening")
    assert msg["userId"] == 1 and msg["offset"] >= 0
    assert room.players[1].can_stop is False


async def test_resuming_with_no_listening_time_left_ends_the_round(make_room):
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    await room.player_stop(1)
    room.listened_seconds = game.PREVIEW_SECONDS  # the whole preview was already heard
    await room.player_keep_listening(1)
    assert room.state == RoomState.ROUND_END
    assert ws2.of_type("keep_listening") == []
    assert ws2.last("round_lost")["song"]["title"] == SONG["title"]


async def test_stop_is_ignored_while_the_next_song_loads(make_room, monkeypatch):
    room, sockets = await make_room(2)
    gate = asyncio.Event()

    async def slow_chart(genre_id=0):
        await gate.wait()
        return [dict(SONG)]

    monkeypatch.setattr(game, "_fetch_chart_tracks", slow_chart)
    task = asyncio.create_task(room.start_game([]))
    await settle()
    assert room.state == RoomState.PLAYING and room.current_song is None
    await room.player_stop(1)
    assert room.state == RoomState.PLAYING and room.stopper_id is None
    gate.set()
    await task
    assert room.current_song is not None


async def test_back_to_lobby_during_load_drops_the_song(make_room, monkeypatch):
    # #33: a song that finishes loading after leaving the game must not be sent.
    room, (ws1, ws2) = await make_room(2)
    gate = asyncio.Event()

    async def slow_chart(genre_id=0):
        await gate.wait()
        return [dict(SONG)]

    monkeypatch.setattr(game, "_fetch_chart_tracks", slow_chart)
    task = asyncio.create_task(room.start_game([]))
    await settle()
    await room.back_to_lobby()
    gate.set()
    await task
    assert room.state == RoomState.LOBBY
    assert room.current_song is None and room._play_timer is None
    assert ws1.of_type("game_start") == []


async def test_no_songs_returns_to_the_lobby(make_room, monkeypatch):
    room, (ws1, ws2) = await make_room(2)

    async def empty_chart(genre_id=0):
        return []

    monkeypatch.setattr(game, "_fetch_chart_tracks", empty_chart)
    await room.start_game([])
    assert room.state == RoomState.LOBBY
    assert ws1.last("error")["message"] == "No hay canciones disponibles"


# ── Timers ──

async def test_think_timeout_counts_as_wrong(make_room, monkeypatch):
    monkeypatch.setattr(game, "THINK_SECONDS", 0.05)
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    await room.player_stop(1)
    await settle(0.15)
    assert room.state == RoomState.PLAYING
    assert ws2.last("answer_wrong")["reason"] == "timeout"
    assert room.players[1].can_stop is False


async def test_play_timeout_reveals_the_song(make_room, monkeypatch):
    monkeypatch.setattr(game, "PREVIEW_SECONDS", 0.05)
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    await settle(0.15)
    assert room.state == RoomState.ROUND_END
    assert ws1.last("round_lost")["song"]["title"] == SONG["title"]
    assert room.rounds_played == 1


async def test_stopping_pauses_the_play_timer(make_room, monkeypatch):
    monkeypatch.setattr(game, "PREVIEW_SECONDS", 0.05)
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    await room.player_stop(1)
    await settle(0.15)
    assert room.state == RoomState.THINKING  # the play clock doesn't run while someone thinks
    assert ws1.of_type("round_lost") == []


async def test_typed_answer_being_checked_wins_over_the_clock(make_room, monkeypatch, fakes):
    monkeypatch.setattr(game, "THINK_SECONDS", 0.05)
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    gate = asyncio.Event()

    async def slow_lookup(track_id):
        await gate.wait()
        return TRACKS[track_id]

    monkeypatch.setattr(game, "_lookup_track", slow_lookup)
    await room.player_stop(1)
    answer = asyncio.create_task(room.player_answer(1, RIGHT))
    await settle(0.15)  # the think clock ran out during the lookup
    assert room.state == RoomState.THINKING
    gate.set()
    await answer
    assert room.state == RoomState.ROUND_END
    assert ws2.last("round_won")["winnerId"] == 1


async def test_failed_lookup_after_the_clock_ran_out_is_a_timeout(make_room, monkeypatch):
    monkeypatch.setattr(game, "THINK_SECONDS", 0.05)
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])

    async def failing_lookup(track_id):
        await asyncio.sleep(0.1)
        return None  # Deezer couldn't validate it

    monkeypatch.setattr(game, "_lookup_track", failing_lookup)
    await room.player_stop(1)
    await room.player_answer(1, RIGHT)
    assert ws2.last("answer_wrong")["reason"] == "timeout"


async def test_failed_lookup_with_time_left_lets_the_stopper_retry(make_room, monkeypatch):
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])

    async def failing_lookup(track_id):
        return None

    monkeypatch.setattr(game, "_lookup_track", failing_lookup)
    await room.player_stop(1)
    await room.player_answer(1, RIGHT)
    assert room.state == RoomState.THINKING and room.answer_pending is False
    assert ws1.last("error")["message"].startswith("No se pudo validar")


async def test_second_answer_while_checking_is_ignored(make_room, monkeypatch):
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    gate = asyncio.Event()
    calls = []

    async def slow_lookup(track_id):
        calls.append(track_id)
        await gate.wait()
        return TRACKS[track_id]

    monkeypatch.setattr(game, "_lookup_track", slow_lookup)
    await room.player_stop(1)
    first = asyncio.create_task(room.player_answer(1, WRONG))
    await settle()
    await room.player_answer(1, RIGHT)  # races the first one: dropped
    gate.set()
    await first
    assert calls == [999]
    assert room.players[1].score == 0


async def test_answer_checked_after_the_stopper_gave_up_does_not_score(make_room, monkeypatch):
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    gate = asyncio.Event()

    async def slow_lookup(track_id):
        await gate.wait()
        return TRACKS[track_id]

    monkeypatch.setattr(game, "_lookup_track", slow_lookup)
    await room.player_stop(1)
    answer = asyncio.create_task(room.player_answer(1, RIGHT))
    await settle()
    await room.player_give_up(1)
    gate.set()
    await answer
    assert room.players[1].score == 0
    assert ws2.of_type("round_won") == []
    assert room.state == RoomState.PLAYING  # player 2 can still stop


# ── Disconnects ──

async def test_disconnect_mid_game_keeps_the_seat_until_reconnect(make_room, monkeypatch):
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    room.players[2].score = 2
    await room.remove_player(2, ws2)
    assert room.players[2].connected is False
    assert ws1.last("player_event")["event"] == "disconnected"

    ws2b = FakeWS()
    await room.add_player(PlayerConnection(ws2b, 2, "p2", "user"))
    pc = room.players[2]
    assert pc.connected is True and pc.score == 2 and pc.grace_task is None
    assert ws2b.last("state")["state"] == RoomState.PLAYING
    assert ws1.last("player_event")["event"] == "reconnected"


async def test_player_who_does_not_come_back_is_dropped(make_room, monkeypatch, fakes):
    monkeypatch.setattr(game, "RECONNECT_GRACE_SECONDS", 0.05)
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    await room.player_stop(1)
    await room.player_answer(1, RIGHT)  # one finished round, so a result is recorded
    await room.remove_player(2, ws2)
    await settle(0.15)
    assert 2 not in room.players
    assert ws1.last("player_event")["event"] == "timeout"
    # Their result was recorded when they were dropped
    [[row]] = fakes.saved
    assert row["user_id"] == 2 and row["rounds"] == 1 and row["place"] == 2


async def test_creator_who_does_not_come_back_closes_the_room(make_room, monkeypatch):
    monkeypatch.setattr(game, "RECONNECT_GRACE_SECONDS", 0.05)
    room, (ws1, ws2) = await make_room(2)
    await room.remove_player(1, ws1)  # the creator keeps their seat even in the lobby
    assert room.players[1].connected is False and "r1" in game.rooms
    await settle(0.15)
    assert "r1" not in game.rooms
    assert ws2.last("room_closed")["message"] == game.ROOM_CLOSED_MESSAGE
    assert ws2.closed == game.WS_CLOSE_FATAL


async def test_stopper_disconnecting_counts_as_wrong(make_room):
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    await room.player_stop(2)
    await room.remove_player(2, ws2)
    assert room.state == RoomState.PLAYING and room.stopper_id is None
    assert ws1.last("answer_wrong")["reason"] == "disconnect"


async def test_creator_leaving_closes_the_room_and_records_results(make_room, fakes):
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    await room.player_stop(2)
    await room.player_answer(2, RIGHT)
    await room.player_leave(1)
    assert "r1" not in game.rooms
    assert ws2.last("room_closed")
    [rows] = fakes.saved
    assert {r["user_id"]: r["place"] for r in rows} == {1: 2, 2: 1}
    assert ws2.last("game_result")["result"]["place"] == 1


async def test_last_player_leaving_removes_the_room(make_room):
    room, (ws1, ws2) = await make_room(2)
    await room.player_leave(2)
    await room._drop_player(1)
    assert "r1" not in game.rooms


async def test_broadcast_survives_a_dead_socket(make_room):
    room, (ws1, ws2) = await make_room(2)
    ws1.fail = True
    await room.start_game([])
    assert ws2.last("game_start")
    assert room.state == RoomState.PLAYING


# ── Results ──

async def test_back_to_lobby_records_one_result_per_player(make_room, fakes):
    room, (ws1, ws2, ws3) = await make_room(3)
    await start(room, [ws1, ws2, ws3])
    await room.player_stop(3)
    await room.player_answer(3, RIGHT)
    await room.back_to_lobby()
    assert room.state == RoomState.LOBBY
    [rows] = fakes.saved
    assert len({r["game_key"] for r in rows}) == 1
    assert {r["user_id"]: (r["score"], r["place"]) for r in rows} == {1: (0, 2), 2: (0, 2), 3: (1, 1)}
    assert all(r["rounds"] == 1 and r["players"] == 3 and r["mode"] == game.MODE_ONLINE for r in rows)
    assert ws3.last("game_result")["result"]["score"] == 1
    # Back in the lobby nothing more is recorded
    await room.back_to_lobby()
    assert len(fakes.saved) == 1


async def test_no_result_without_a_finished_round(make_room, fakes):
    room, sockets = await make_room(2)
    await start(room, sockets)
    await room.back_to_lobby()
    assert fakes.saved == []


async def test_results_are_saved_in_the_database(make_room, make_user, monkeypatch, db):
    # The real game_results.save_results this time.
    ana, beto = make_user("ana"), make_user("beto")
    room, _ = await make_room(0)
    monkeypatch.setattr(game_results, "save_results", REAL_SAVE_RESULTS)
    room.creator_id = ana["id"]
    for user, ws in ((ana, FakeWS()), (beto, FakeWS())):
        await room.add_player(PlayerConnection(ws, user["id"], user["username"], "user"))
    await room.start_game([])
    await room.player_stop(beto["id"])
    await room.player_answer(beto["id"], RIGHT)
    await room.back_to_lobby()
    db.execute("SELECT user_id, mode, score, rounds, place, players, game_key FROM game_results ORDER BY user_id")
    rows = db.fetchall()
    assert [(r["user_id"], r["score"], r["place"]) for r in rows] == [(ana["id"], 0, 2), (beto["id"], 1, 1)]
    assert all(r["rounds"] == 1 and r["players"] == 2 and r["mode"] == "online" for r in rows)
    assert rows[0]["game_key"] == rows[1]["game_key"] is not None


# ── Sudden death ──

async def test_sudden_death_first_miss_knocks_out_and_ends_with_a_winner(make_room, fakes):
    room, (ws1, ws2, ws3) = await make_room(3, variant=game.VARIANT_SUDDEN_DEATH)
    await start(room, [ws1, ws2, ws3])
    await room.player_stop(1)
    await room.player_answer(1, WRONG)
    assert room.players[1].eliminated is True
    assert room.state == RoomState.PLAYING
    assert ws2.last("answer_wrong")["eliminated"] is True

    await room.player_stop(2)
    await room.player_give_up(2)
    assert room.state == RoomState.GAME_OVER
    over = ws1.last("game_over")
    assert over["winnerId"] == 3 and over["song"]["title"] == SONG["title"]
    [rows] = fakes.saved
    # Standing first, then the knocked out, the last one out ahead
    assert {r["user_id"]: r["place"] for r in rows} == {3: 1, 2: 2, 1: 3}

    await room.next_round()  # only back to the lobby from here
    assert room.state == RoomState.GAME_OVER
    await room.back_to_lobby()
    assert room.state == RoomState.LOBBY
    assert not any(p.eliminated for p in room.players.values())


async def test_sudden_death_knocked_out_player_cannot_stop_next_round(make_room):
    room, sockets = await make_room(3, variant=game.VARIANT_SUDDEN_DEATH)
    await start(room, sockets)
    await room.player_stop(1)
    await room.player_answer(1, WRONG)
    await room.player_stop(2)
    await room.player_answer(2, RIGHT)
    await room.next_round()
    assert room.players[1].can_stop is False
    assert room.players[2].can_stop is True


async def test_sudden_death_leaving_counts_as_knocked_out(make_room, fakes):
    room, (ws1, ws2) = await make_room(2, variant=game.VARIANT_SUDDEN_DEATH)
    await start(room, [ws1, ws2])
    await room.player_leave(2)
    assert room.state == RoomState.GAME_OVER
    assert ws1.last("game_over")["winnerId"] == 1


# ── Tarareala vos (hum_it) ──

HUMMED_RIGHT = [{"title": "Bohemian Rhapsody", "artist": "Queen", "score": 0.8}]
ORIGINAL_RECORDING = [{"title": "Bohemian Rhapsody", "artist": "Queen", "score": 95}]
AUDIO = SimpleNamespace(filename="hum.webm", content_type="audio/webm;codecs=opus")


@pytest.fixture
def acr(monkeypatch):
    """Recognition looks configured; set .matches to what ACRCloud 'hears'."""
    state = SimpleNamespace(matches=[])
    monkeypatch.setattr(recognition, "is_configured", lambda: True)

    async def fake_identify_hum(content, audio, user_id):
        return state.matches

    monkeypatch.setattr(game, "_identify_hum", fake_identify_hum)
    return state


async def test_hum_it_only_the_hummer_gets_the_song(make_room, acr):
    room, (ws1, ws2) = await make_room(2, variant=game.VARIANT_HUM_IT)
    await room.start_game([])
    assert room.state == RoomState.HUMMING and room.hummer_id == 1
    assert ws1.last("hum_turn")["song"]["title"] == SONG["title"]
    assert ws1.last("hum_turn")["previewUrl"] == SONG["preview_url"]
    assert "song" not in ws2.last("hum_turn") and "previewUrl" not in ws2.last("hum_turn")
    assert ws2.of_type("game_start") == []
    # A reconnect's state sync keeps the secret too
    assert "song" not in room._state_msg(room.players[2])
    assert room._state_msg(room.players[1])["song"]["title"] == SONG["title"]


async def test_hum_it_validated_hum_then_right_guess_scores_both(make_room, acr):
    room, (ws1, ws2) = await make_room(2, variant=game.VARIANT_HUM_IT)
    await start(room, [ws1, ws2])
    acr.matches = HUMMED_RIGHT
    result = await room.hummer_hum(1, b"x" * 10, AUDIO)
    assert result == {"valid": True, "attemptsLeft": game.HUM_ATTEMPTS}
    assert room.state == RoomState.GUESSING
    assert room.hum_clip["type"] == "audio/webm"  # relayed online, content type cleaned up
    assert ws2.last("hum_valid")["clipId"] == room.hum_clip["id"]

    await room.player_answer(1, RIGHT)  # the hummer can't guess their own hum
    assert room.state == RoomState.GUESSING
    await room.player_answer(2, RIGHT)
    assert room.state == RoomState.ROUND_END
    won = ws1.last("round_won")
    assert won["winnerId"] == 2 and won["hummerId"] == 1
    assert room.players[2].score == game.HUM_IT_GUESSER_POINTS
    assert room.players[1].score == game.HUM_IT_HUMMER_POINTS


async def test_hum_it_original_recording_is_not_a_valid_hum(make_room, acr):
    room, (ws1, ws2) = await make_room(2, variant=game.VARIANT_HUM_IT)
    await start(room, [ws1, ws2])
    acr.matches = ORIGINAL_RECORDING
    first = await room.hummer_hum(1, b"x", AUDIO)
    assert first == {"valid": False, "attemptsLeft": game.HUM_ATTEMPTS - 1}
    assert room.state == RoomState.HUMMING
    assert ws1.last("hum_retry")["original"] is True
    assert "original" not in ws2.last("hum_retry")
    last = await room.hummer_hum(1, b"x", AUDIO)
    assert last == {"valid": False, "attemptsLeft": 0}
    assert room.state == RoomState.ROUND_END
    assert ws2.last("round_lost")["reason"] == "hum_original"


async def test_hum_it_rotates_the_hummer(make_room, acr):
    room, sockets = await make_room(3, variant=game.VARIANT_HUM_IT)
    await start(room, sockets)
    order = [room.hummer_id]
    for _ in range(3):
        await room._end_hum_turn("hum_timeout")
        await room.next_round()
        order.append(room.hummer_id)
    assert order == [1, 2, 3, 1]


async def test_hum_it_hummer_leaving_ends_the_turn(make_room, acr):
    room, (ws1, ws2, ws3) = await make_room(3, variant=game.VARIANT_HUM_IT)
    await start(room, [ws1, ws2, ws3])
    assert room.hummer_id == 1
    await room.remove_player(1, ws1)
    assert room.state == RoomState.ROUND_END
    assert ws2.last("round_lost")["reason"] == "hummer_left"


async def test_hum_it_timeout_passes_the_turn(make_room, acr, monkeypatch):
    monkeypatch.setattr(game, "HUM_SECONDS", 0.05)
    room, (ws1, ws2) = await make_room(2, variant=game.VARIANT_HUM_IT)
    await start(room, [ws1, ws2])
    await settle(0.15)
    assert room.state == RoomState.ROUND_END
    assert ws2.last("round_lost")["reason"] == "hum_timeout"


async def test_hum_it_needs_two_connected_players(make_room, acr):
    room, (ws1,) = await make_room(1, variant=game.VARIANT_HUM_IT)
    await room.start_game([])
    assert room.state == RoomState.LOBBY
    assert ws1.last("error")["message"] == game.HUM_IT_FEW_PLAYERS


# ── Hummed answer in a normal room ──

async def test_hummed_answer_right(make_room, acr):
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    await room.player_stop(2)
    acr.matches = HUMMED_RIGHT
    assert await room.player_hum(2, b"x", AUDIO) is True
    assert ws1.last("answer_checking")["userId"] == 2
    assert ws1.last("round_won")["method"] == "hum"


async def test_hum_service_error_resumes_the_think_clock(make_room, monkeypatch):
    from fastapi import HTTPException

    monkeypatch.setattr(recognition, "is_configured", lambda: True)

    async def broken(content, audio, user_id):
        raise HTTPException(status_code=502, detail="ACRCloud down")

    monkeypatch.setattr(game, "_identify_hum", broken)
    room, (ws1, ws2) = await make_room(2)
    await start(room, [ws1, ws2])
    await room.player_stop(2)
    with pytest.raises(HTTPException):
        await room.player_hum(2, b"x", AUDIO)
    assert room.state == RoomState.THINKING and room.answer_pending is False
    assert room._think_timer is not None
    assert ws1.last("answer_resume")["thinkRemaining"] > 0


async def test_cannot_hum_out_of_turn(make_room, acr):
    from fastapi import HTTPException

    room, sockets = await make_room(2)
    await start(room, sockets)
    with pytest.raises(HTTPException) as e:
        await room.player_hum(1, b"x", AUDIO)
    assert e.value.status_code == 409
