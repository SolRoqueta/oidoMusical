"""game.py over HTTP and WebSocket: solo rounds, room management, invite links and the
room socket. Deezer is faked; ACRCloud stays unconfigured."""

import json

import pytest
from starlette.websockets import WebSocketDisconnect

import achievements
import auth
import game

SONG = {
    "id": 101, "title": "Bohemian Rhapsody", "artist": "Queen", "artist_id": 11,
    "album": "A Night at the Opera", "cover": "https://cdn.example/cover.jpg",
    "preview_url": "https://cdn.example/preview-101.mp3",
}
OTHER = {**SONG, "id": 102, "title": "Under Pressure", "preview_url": "https://cdn.example/preview-102.mp3"}
TRACKS = {
    101: {"id": 101, "title": "Bohemian Rhapsody - Remastered 2011", "artist": "Queen"},
    102: {"id": 102, "title": "Under Pressure", "artist": "Queen, David Bowie"},
    999: {"id": 999, "title": "Another One Bites the Dust", "artist": "Queen"},
}


@pytest.fixture
def deezer(monkeypatch):
    async def fake_chart(genre_id=0):
        return [dict(SONG), dict(OTHER)]

    async def fake_lookup(track_id):
        return TRACKS.get(track_id)

    async def no_achievements(user_id, hit=None):
        return []

    monkeypatch.setattr(game, "_fetch_chart_tracks", fake_chart)
    monkeypatch.setattr(game, "_lookup_track", fake_lookup)
    monkeypatch.setattr(achievements, "check_safely", no_achievements)


def _song(client, user, **params):
    r = client.get("/game/song", params=params, headers=user["headers"])
    assert r.status_code == 200, r.text
    return r.json()


def _answer(client, user, token, **answer):
    return client.post("/game/answer", json={"sessionToken": token, **answer}, headers=user["headers"])


def _right_id(token: str) -> int:
    return game._sessions[token]["id"]


# ── Answer matching (pure functions) ──

@pytest.mark.parametrize("song, guess, same", [
    ({"title": "Bohemian Rhapsody", "artist": "Queen"}, {"title": "Bohemian Rhapsody (Remastered 2011)", "artist": "Queen"}, True),
    ({"title": "Despacito", "artist": "Luis Fonsi"}, {"title": "Despacito (feat. Daddy Yankee)", "artist": "Luis Fonsi, Daddy Yankee"}, True),
    ({"title": "Canción", "artist": "Bebé"}, {"title": "cancion", "artist": "BEBE"}, True),
    ({"title": "Hello", "artist": "Adele"}, {"title": "Hello", "artist": "Lionel Richie"}, False),
    ({"title": "Dancing with Myself", "artist": "Billy Idol"}, {"title": "Dancing", "artist": "Billy Idol"}, False),
    ({"id": 5, "title": "x", "artist": "y"}, {"id": 5, "title": "other", "artist": "other"}, True),
])
def test_same_song(song, guess, same):
    assert game._same_song(song, guess) is same


def test_parse_answer_rejects_booleans_and_wrong_shapes():
    assert game._parse_answer(game.VARIANT_NORMAL, {"trackId": 7}) == {"trackId": 7}
    assert game._parse_answer(game.VARIANT_NORMAL, {"trackId": True}) is None
    assert game._parse_answer(game.VARIANT_NORMAL, {"trackId": "7"}) is None
    assert game._parse_answer(game.VARIANT_DECADE, {"decade": 1990}) == {"decade": 1990}
    assert game._parse_answer(game.VARIANT_DECADE, {"decade": 1995}) is None
    assert game._parse_answer(game.VARIANT_ARTIST, {"artistId": 0}) is None


def test_pick_unplayed_does_not_repeat_until_the_chart_is_used_up():
    tracks = [{"id": i} for i in range(5)]
    played: list[int] = []
    first_five = [game._pick_unplayed(tracks, played)["id"] for _ in range(5)]
    assert sorted(first_five) == [0, 1, 2, 3, 4]
    # Starting over never repeats the song that just played
    assert game._pick_unplayed(tracks, played)["id"] != first_five[-1]


# ── Solo rounds ──

def test_solo_right_answer_reveals_the_song_once(client, make_user, deezer):
    user = make_user()
    round_ = _song(client, user)
    assert "title" not in round_ and round_["previewUrl"].startswith("https://cdn.example/")
    token = round_["sessionToken"]
    right = _right_id(token)

    r = _answer(client, user, token, trackId=right)
    assert r.status_code == 200
    body = r.json()
    assert body["correct"] is True
    assert body["song"]["title"] in (SONG["title"], OTHER["title"])
    # The session is used up: answering again is a 404
    assert _answer(client, user, token, trackId=right).status_code == 404


def test_solo_wrong_answer(client, make_user, deezer):
    user = make_user()
    token = _song(client, user)["sessionToken"]
    body = _answer(client, user, token, trackId=999).json()
    assert body["correct"] is False
    assert body["guess"] == {"title": "Another One Bites the Dust", "artist": "Queen"}


def test_solo_session_belongs_to_its_player(client, make_user, deezer):
    ana, beto = make_user(), make_user()
    token = _song(client, ana)["sessionToken"]
    assert _answer(client, beto, token, trackId=101).status_code == 404
    assert client.post("/game/reveal", params={"sessionToken": token}, headers=beto["headers"]).status_code == 404


def test_solo_malformed_answer_is_400_and_keeps_the_session(client, make_user, deezer):
    user = make_user()
    token = _song(client, user)["sessionToken"]
    assert _answer(client, user, token).status_code == 400
    assert token in game._sessions


def test_solo_answer_that_deezer_cannot_validate_is_502_and_not_counted(client, make_user, deezer):
    user = make_user()
    token = _song(client, user)["sessionToken"]
    assert _answer(client, user, token, trackId=123456).status_code == 502
    assert token in game._sessions


def test_solo_run_is_saved_on_finish(client, make_user, deezer, db):
    user = make_user()
    token = _song(client, user)["sessionToken"]
    _answer(client, user, token, trackId=_right_id(token))              # hit
    token = _song(client, user)["sessionToken"]
    _answer(client, user, token, trackId=_right_id(token))              # hit
    _song(client, user)                                                 # skipped: counts as a miss
    token = _song(client, user)["sessionToken"]
    client.post("/game/reveal", params={"sessionToken": token}, headers=user["headers"])  # revealed: miss

    r = client.post("/game/solo/finish", headers=user["headers"])
    assert r.status_code == 200
    result = r.json()["result"]
    assert (result["score"], result["rounds"], result["bestStreak"]) == (2, 4, 2)
    db.execute("SELECT mode, score, rounds, best_streak, league_score FROM game_results WHERE user_id = %s", (user["id"],))
    assert db.fetchall() == [{"mode": "solo", "score": 2, "rounds": 4, "best_streak": 2, "league_score": 2}]
    # Finishing again saves nothing
    assert client.post("/game/solo/finish", headers=user["headers"]).json()["result"] is None


def test_solo_variant_change_starts_a_new_run(client, make_user, deezer, db):
    user = make_user()
    token = _song(client, user)["sessionToken"]
    _answer(client, user, token, trackId=_right_id(token))
    _song(client, user, variant="artist")  # the normal run is saved
    db.execute("SELECT variant, score, rounds FROM game_results WHERE user_id = %s", (user["id"],))
    assert db.fetchall() == [{"variant": "normal", "score": 1, "rounds": 1}]


def test_solo_invalid_variant_is_400(client, make_user, deezer):
    user = make_user()
    assert client.get("/game/song", params={"variant": "sudden_death"}, headers=user["headers"]).status_code == 400


def test_solo_intro_hides_the_preview_until_the_reveal(client, make_user, deezer):
    user = make_user()
    round_ = _song(client, user, variant="intro")
    assert round_["previewUrl"].startswith("/game/intro-clip?k=")
    assert round_["listenSeconds"] == game.INTRO_SECONDS
    key = round_["previewUrl"].split("k=")[1]
    assert key in game._intro_clips
    body = client.post("/game/reveal", params={"sessionToken": round_["sessionToken"]}, headers=user["headers"]).json()
    assert body["previewUrl"].startswith("https://cdn.example/")
    assert key not in game._intro_clips  # the clip is dropped with its round
    assert client.get("/game/intro-clip", params={"k": key}).status_code == 404


def test_hum_endpoint_rejects_tiny_recordings(client, make_user, deezer):
    user = make_user()
    token = _song(client, user)["sessionToken"]
    r = client.post("/game/hum", data={"sessionToken": token}, files={"audio": ("a.webm", b"abc", "audio/webm")},
                    headers=user["headers"])
    assert r.status_code == 400
    assert token in game._sessions


def test_game_endpoints_require_login(client):
    assert client.get("/game/song").status_code == 401
    assert client.post("/game/rooms", json={"invited_ids": [1]}).status_code == 401


# ── Rooms over REST ──

def _create_room(client, user, invited):
    return client.post("/game/rooms", json={"invited_ids": [u["id"] for u in invited]}, headers=user["headers"])


def test_create_room_only_with_friends(client, make_user, befriend, db):
    ana, beto, cora = make_user(), make_user(), make_user()
    befriend(ana, beto)
    assert _create_room(client, ana, [cora]).status_code == 400
    assert _create_room(client, ana, []).status_code == 400
    assert game.rooms == {}

    r = _create_room(client, ana, [beto])
    assert r.status_code == 200
    room_id = r.json()["roomId"]
    assert game.rooms[room_id].invited_ids == {beto["id"]}
    db.execute("SELECT type, payload FROM notifications WHERE user_id = %s", (beto["id"],))
    row = db.fetchone()
    assert row["type"] == "room_invite"
    assert json.loads(row["payload"]) == {"roomId": room_id, "actorId": ana["id"]}


def test_list_rooms_shows_only_mine_and_invited(client, make_user, befriend):
    ana, beto, cora = make_user(), make_user(), make_user()
    befriend(ana, beto)
    room_id = _create_room(client, ana, [beto]).json()["roomId"]
    assert [r["roomId"] for r in client.get("/game/rooms", headers=ana["headers"]).json()] == [room_id]
    assert [r["roomId"] for r in client.get("/game/rooms", headers=beto["headers"]).json()] == [room_id]
    assert client.get("/game/rooms", headers=cora["headers"]).json() == []


def test_only_the_creator_closes_the_room(client, make_user, befriend):
    ana, beto = make_user(), make_user()
    befriend(ana, beto)
    room_id = _create_room(client, ana, [beto]).json()["roomId"]
    assert client.delete(f"/game/rooms/{room_id}", headers=beto["headers"]).status_code == 403
    assert client.delete(f"/game/rooms/{room_id}", headers=ana["headers"]).status_code == 200
    assert room_id not in game.rooms
    assert client.delete(f"/game/rooms/{room_id}", headers=ana["headers"]).status_code == 404


def test_room_invite_link_grants_access(client, make_user, befriend):
    ana, beto, stranger, outsider = make_user(), make_user(), make_user(), make_user()
    befriend(ana, beto)
    room_id = _create_room(client, ana, [beto]).json()["roomId"]

    assert client.post(f"/game/rooms/{room_id}/invite-link", headers=outsider["headers"]).status_code == 403
    token = client.post(f"/game/rooms/{room_id}/invite-link", headers=beto["headers"]).json()["token"]

    r = client.post(f"/game/room-invite/{token}/join", headers=stranger["headers"])
    assert r.status_code == 200
    assert r.json()["roomId"] == room_id and r.json()["inviter"]["id"] == beto["id"]
    assert r.json()["friendStatus"] == "can_request"
    room = game.rooms[room_id]
    assert stranger["id"] in room.invited_ids and stranger["id"] in room.link_ids

    # The link can also send a pending friend request to whoever shared it
    req = client.post(f"/game/room-invite/{token}/request", headers=stranger["headers"]).json()
    assert req["status"] == "pending_sent" and req["created"] is True


def test_room_invite_link_after_the_room_closed(client, make_user, befriend):
    ana, beto, stranger = make_user(), make_user(), make_user()
    befriend(ana, beto)
    room_id = _create_room(client, ana, [beto]).json()["roomId"]
    token = client.post(f"/game/rooms/{room_id}/invite-link", headers=ana["headers"]).json()["token"]
    client.delete(f"/game/rooms/{room_id}", headers=ana["headers"])
    assert client.post(f"/game/room-invite/{token}/join", headers=stranger["headers"]).status_code == 410
    # A profile invite or a login token is not a room invite
    profile_invite, _ = auth.create_invite_token(ana["id"])
    assert client.post(f"/game/room-invite/{profile_invite}/join", headers=stranger["headers"]).status_code == 400


def test_room_invite_link_refused_once_the_game_started(client, make_user, befriend):
    ana, beto, stranger = make_user(), make_user(), make_user()
    befriend(ana, beto)
    room_id = _create_room(client, ana, [beto]).json()["roomId"]
    token = client.post(f"/game/rooms/{room_id}/invite-link", headers=ana["headers"]).json()["token"]
    game.rooms[room_id].state = game.RoomState.PLAYING
    assert client.post(f"/game/room-invite/{token}/join", headers=stranger["headers"]).status_code == 409


def test_room_hum_out_of_turn_is_409(client, make_user, befriend):
    ana, beto = make_user(), make_user()
    befriend(ana, beto)
    room_id = _create_room(client, ana, [beto]).json()["roomId"]
    r = client.post(f"/game/rooms/{room_id}/hum", files={"audio": ("a.webm", b"x" * 10000, "audio/webm")},
                    headers=beto["headers"])
    assert r.status_code == 409


# ── Room WebSocket ──

@pytest.fixture
def short_grace(monkeypatch):
    # Sockets closed by a test leave their seat quickly, so no grace timer outlives the test.
    monkeypatch.setattr(game, "RECONNECT_GRACE_SECONDS", 0.01)


def _receive_until(ws, type_: str, limit: int = 20) -> dict:
    for _ in range(limit):
        msg = ws.receive_json()
        if msg["type"] == type_:
            return msg
    raise AssertionError(f"no {type_!r} message")


def test_ws_requires_an_auth_message(client, short_grace):
    with client.websocket_connect("/game/ws/nope") as ws:
        ws.send_json({"type": "hello"})
        msg = ws.receive_json()
        assert msg["type"] == "error" and msg["message"] == "Token no proporcionado"
        assert "fatal" not in msg


def test_ws_rejects_invalid_token_and_unknown_room(client, make_user, short_grace):
    user = make_user()
    with client.websocket_connect("/game/ws/nope") as ws:
        ws.send_json({"type": "auth", "token": "garbage"})
        assert ws.receive_json() == {"type": "error", "message": "Token inválido o expirado", "fatal": True}
    with client.websocket_connect("/game/ws/nope") as ws:
        ws.send_json({"type": "auth", "token": user["token"]})
        assert ws.receive_json()["message"] == "Sala no encontrada"


def test_ws_rejects_users_not_invited(client, make_user, befriend, short_grace):
    ana, beto, cora = make_user(), make_user(), make_user()
    befriend(ana, beto)
    room_id = _create_room(client, ana, [beto]).json()["roomId"]
    with client.websocket_connect(f"/game/ws/{room_id}") as ws:
        ws.send_json({"type": "auth", "token": cora["token"]})
        msg = ws.receive_json()
        assert msg["fatal"] is True and msg["message"] == "No tenés acceso a esta sala"
        with pytest.raises(WebSocketDisconnect) as closed:
            ws.receive_json()
        assert closed.value.code == game.WS_CLOSE_FATAL


def test_ws_lobby_and_creator_only_actions(client, make_user, befriend, deezer, short_grace):
    ana, beto = make_user("ana"), make_user("beto")
    befriend(ana, beto)
    room_id = _create_room(client, ana, [beto]).json()["roomId"]

    with client.websocket_connect(f"/game/ws/{room_id}") as ws_ana:
        ws_ana.send_json({"type": "auth", "token": ana["token"]})
        state = ws_ana.receive_json()
        assert state["type"] == "state" and state["state"] == "LOBBY"
        assert [p["id"] for p in state["players"]] == [ana["id"]]

        with client.websocket_connect(f"/game/ws/{room_id}") as ws_beto:
            ws_beto.send_json({"type": "auth", "token": beto["token"]})
            assert ws_beto.receive_json()["type"] == "state"
            joined = _receive_until(ws_ana, "player_event")
            assert joined["event"] == "joined" and joined["userId"] == beto["id"]

            # Only the creator can start
            ws_beto.send_json({"type": "start"})
            assert _receive_until(ws_beto, "error")["message"] == "Solo el creador puede iniciar la partida"

            ws_ana.send_json({"type": "start", "genres": [0, "x", 5]})
            start = _receive_until(ws_beto, "game_start")
            assert start["previewUrl"].startswith("https://cdn.example/")
            assert game.rooms[room_id].selected_genres == [5]

            ws_beto.send_json({"type": "stop"})
            stopped = _receive_until(ws_ana, "player_stopped")
            assert stopped["userId"] == beto["id"]

            right = game.rooms[room_id].current_song["id"]
            ws_beto.send_json({"type": "answer", "trackId": right})
            won = _receive_until(ws_ana, "round_won")
            assert won["winnerId"] == beto["id"]

            ws_beto.send_json({"type": "leave"})
            left = _receive_until(ws_ana, "player_event")
            assert left["event"] == "left" and left["userId"] == beto["id"]
            assert beto["id"] not in game.rooms[room_id].players
