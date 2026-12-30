"""tournaments.py over HTTP: creating and filling a bracket, its permissions, opening a
match's room, recording results, the deadline settlement and the "tourney" post.

Room games aren't played here: a match result is recorded the way game.py does it when a
match's game ends (tournaments.record_room_result). Deadlines are moved into the past
directly in the database instead of waiting.
"""

import json

import pytest

import game
import tournaments


@pytest.fixture(autouse=True)
def clean_unrecorded():
    """tournaments keeps results it couldn't record in memory: start each test empty."""
    tournaments._unrecorded.clear()
    yield
    tournaments._unrecorded.clear()


@pytest.fixture
def no_shuffle(monkeypatch):
    """Seed the accepted players in the order the database returns them (by user id)."""
    monkeypatch.setattr(tournaments.random, "shuffle", lambda ids: None)


@pytest.fixture
def friends_of(make_user, befriend):
    """A creator and `n` friends of theirs: [creator, friend1, ...]."""
    def _make(n: int) -> list[dict]:
        creator = make_user("creator")
        users = [creator]
        for i in range(n):
            friend = make_user(f"friend{i + 1}")
            befriend(creator, friend)
            users.append(friend)
        return users

    return _make


def _create(client, creator, invited, size=4):
    return client.post(
        "/tournaments", json={"size": size, "invited_ids": [u["id"] for u in invited]}, headers=creator["headers"]
    )


def _respond(client, user, tournament_id, accept=True):
    return client.post(f"/tournaments/{tournament_id}/respond", json={"accept": accept}, headers=user["headers"])


def _get(client, user, tournament_id):
    return client.get(f"/tournaments/{tournament_id}", headers=user["headers"])


def _play(client, user, tournament_id, match_id):
    return client.post(f"/tournaments/{tournament_id}/matches/{match_id}/play", headers=user["headers"])


def _started(client, users, size=4) -> int:
    """Create a tournament of `size` with users[0] as creator and have everyone accept it."""
    creator, *invited = users
    r = _create(client, creator, invited, size)
    assert r.status_code == 200, r.text
    tournament_id = r.json()["id"]
    for user in invited:
        assert _respond(client, user, tournament_id).status_code == 200
    return tournament_id


def _tournament(db, tournament_id):
    db.execute("SELECT * FROM tournaments WHERE id = %s", (tournament_id,))
    return db.fetchone()


def _players(db, tournament_id):
    db.execute(
        "SELECT user_id, status, seed FROM tournament_players WHERE tournament_id = %s ORDER BY user_id", (tournament_id,)
    )
    return {r["user_id"]: r for r in db.fetchall()}


def _match(db, tournament_id, round_no, slot):
    db.execute(
        "SELECT * FROM tournament_matches WHERE tournament_id = %s AND round_no = %s AND slot = %s",
        (tournament_id, round_no, slot),
    )
    return db.fetchone()


def _notifications(db, user_id, type_=None):
    db.execute("SELECT type, payload FROM notifications WHERE user_id = %s ORDER BY id", (user_id,))
    rows = [(r["type"], json.loads(r["payload"])) for r in db.fetchall()]
    return [r for r in rows if type_ is None or r[0] == type_]


def _expire(db, match_id):
    db.execute("UPDATE tournament_matches SET deadline_at = NOW() - INTERVAL 1 MINUTE WHERE id = %s", (match_id,))


def _win(db, tournament_id, round_no, slot, player="player1_id", reason="played") -> int:
    """Record the result of a ready match as a finished room game would; returns the winner."""
    match = _match(db, tournament_id, round_no, slot)
    tournaments.record_room_result(match["id"], match[player], reason)
    return match[player]


# ── Pure helpers ──

@pytest.mark.parametrize("size, rounds", [(4, 2), (8, 3), (16, 4)])
def test_round_count(size, rounds):
    assert tournaments.round_count(size) == rounds


@pytest.mark.parametrize("seen1, seen2, winner", [(1, 0, 1), (0, 1, 2)])
def test_deadline_winner_is_who_opened_the_room(seen1, seen2, winner):
    match = {"player1_id": 1, "player2_id": 2, "player1_seen": seen1, "player2_seen": seen2}
    assert tournaments._deadline_winner(match) == winner


def test_deadline_winner_with_a_missing_player_is_the_other_one():
    assert tournaments._deadline_winner({"player1_id": None, "player2_id": 2, "player1_seen": 0, "player2_seen": 0}) == 2
    assert tournaments._deadline_winner({"player1_id": 1, "player2_id": None, "player1_seen": 0, "player2_seen": 0}) == 1


@pytest.mark.parametrize("seen", [0, 1])
def test_deadline_winner_is_a_coin_toss_when_both_or_neither_showed_up(monkeypatch, seen):
    monkeypatch.setattr(tournaments.random, "choice", lambda options: options[1])
    match = {"player1_id": 1, "player2_id": 2, "player1_seen": seen, "player2_seen": seen}
    assert tournaments._deadline_winner(match) == 2


# ── Creating ──

def test_create_invites_friends_and_the_creator_is_in(client, friends_of, db):
    creator, *friends = friends_of(3)
    r = _create(client, creator, friends)
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "pending" and body["size"] == 4 and body["rounds"] == 2
    assert body["creator"]["id"] == creator["id"]
    assert body["me"] == {"status": "accepted", "isCreator": True, "canPost": False}
    assert body["matches"] == []
    assert {p["user"]["id"]: p["status"] for p in body["players"]} == {
        creator["id"]: "accepted", **{f["id"]: "invited" for f in friends}
    }
    for friend in friends:
        assert _notifications(db, friend["id"]) == [
            ("tournament_invite", {"tournamentId": body["id"], "actorId": creator["id"]})
        ]
    assert _notifications(db, creator["id"]) == []


def test_create_requires_login(client):
    assert client.post("/tournaments", json={"size": 4, "invited_ids": [1]}).status_code == 401
    assert client.get("/tournaments").status_code == 401


@pytest.mark.parametrize("size", [2, 3, 5, 32])
def test_create_rejects_sizes_other_than_4_8_16(client, friends_of, size, db):
    creator, *friends = friends_of(1)
    assert _create(client, creator, friends, size).status_code == 400
    db.execute("SELECT COUNT(*) AS n FROM tournaments")
    assert db.fetchone()["n"] == 0


def test_create_rejects_non_friends_and_stores_nothing(client, friends_of, make_user, db):
    creator, friend = friends_of(1)
    stranger = make_user("stranger")
    assert _create(client, creator, [friend, stranger]).status_code == 400
    db.execute("SELECT COUNT(*) AS n FROM tournaments")
    assert db.fetchone()["n"] == 0
    assert _notifications(db, friend["id"]) == []


def test_create_needs_someone_other_than_yourself(client, make_user):
    creator = make_user()
    assert _create(client, creator, []).status_code == 400
    assert _create(client, creator, [creator]).status_code == 400


def test_create_rejects_more_invites_than_seats(client, friends_of, db):
    creator, *friends = friends_of(4)
    r = _create(client, creator, friends, size=4)
    assert r.status_code == 400
    assert "quedan 3 lugares" in r.json()["detail"]
    db.execute("SELECT COUNT(*) AS n FROM tournaments")
    assert db.fetchone()["n"] == 0


def test_a_user_can_have_at_most_three_open_tournaments(client, friends_of):
    creator, *friends = friends_of(1)
    ids = [_create(client, creator, friends).json()["id"] for _ in range(tournaments.MAX_OPEN_CREATED)]
    assert _create(client, creator, friends).status_code == 400
    # A cancelled one frees a place
    assert client.post(f"/tournaments/{ids[0]}/cancel", headers=creator["headers"]).status_code == 200
    assert _create(client, creator, friends).status_code == 200


# ── Viewing and listing ──

def test_only_participants_can_see_or_act_on_a_tournament(client, friends_of, make_user):
    creator, *friends = friends_of(3)
    outsider = make_user("outsider")
    tournament_id = _create(client, creator, friends).json()["id"]

    assert _get(client, friends[0], tournament_id).status_code == 200
    assert _get(client, outsider, tournament_id).status_code == 404
    assert _respond(client, outsider, tournament_id).status_code == 404
    assert client.post(f"/tournaments/{tournament_id}/cancel", headers=outsider["headers"]).status_code == 404
    assert client.post(
        f"/tournaments/{tournament_id}/invite", json={"invited_ids": [creator["id"]]}, headers=outsider["headers"]
    ).status_code == 404
    assert _play(client, outsider, tournament_id, 1).status_code == 404
    assert _get(client, creator, 999999).status_code == 404


def test_invited_player_sees_their_own_status(client, friends_of):
    creator, *friends = friends_of(3)
    tournament_id = _create(client, creator, friends).json()["id"]
    me = _get(client, friends[0], tournament_id).json()["me"]
    assert me == {"status": "invited", "isCreator": False, "canPost": False}


def test_list_shows_open_tournaments_but_not_declined_ones(client, friends_of):
    creator, *friends = friends_of(3)
    first = _create(client, creator, friends).json()["id"]
    second = _create(client, creator, friends).json()["id"]
    _respond(client, friends[0], second, accept=False)

    mine = client.get("/tournaments", headers=friends[0]["headers"]).json()
    assert [t["id"] for t in mine] == [first]
    assert mine[0]["myStatus"] == "invited" and mine[0]["accepted"] == 1 and mine[0]["myTurn"] is False
    # The creator sees both, newest first
    assert [t["id"] for t in client.get("/tournaments", headers=creator["headers"]).json()] == [second, first]


def test_list_hides_tournaments_finished_long_ago(client, friends_of, db):
    creator, *friends = friends_of(1)
    recent = _create(client, creator, friends).json()["id"]
    old = _create(client, creator, friends).json()["id"]
    db.execute("UPDATE tournaments SET status = 'finished', finished_at = NOW() - INTERVAL 1 DAY WHERE id = %s", (recent,))
    db.execute("UPDATE tournaments SET status = 'finished', finished_at = NOW() - INTERVAL 31 DAY WHERE id = %s", (old,))
    assert [t["id"] for t in client.get("/tournaments", headers=creator["headers"]).json()] == [recent]


def test_list_marks_my_turn_once_my_match_is_ready(client, friends_of):
    users = friends_of(3)
    tournament_id = _started(client, users)
    for user in users:
        [item] = client.get("/tournaments", headers=user["headers"]).json()
        assert item["id"] == tournament_id and item["status"] == "active" and item["myTurn"] is True


# ── Inviting more and answering ──

def test_only_the_creator_can_invite(client, friends_of, befriend, make_user):
    creator, *friends = friends_of(2)
    tournament_id = _create(client, creator, friends[:1]).json()["id"]
    befriend(friends[0], friends[1])
    r = client.post(
        f"/tournaments/{tournament_id}/invite", json={"invited_ids": [friends[1]["id"]]}, headers=friends[0]["headers"]
    )
    assert r.status_code == 403


def test_creator_invites_more_up_to_the_size(client, friends_of, db):
    creator, *friends = friends_of(4)
    tournament_id = _create(client, creator, friends[:2]).json()["id"]

    def invite(ids):
        return client.post(f"/tournaments/{tournament_id}/invite", json={"invited_ids": ids}, headers=creator["headers"])

    # Already invited
    assert invite([friends[0]["id"]]).status_code == 400
    # One seat left
    assert invite([friends[2]["id"], friends[3]["id"]]).status_code == 400
    assert invite([friends[2]["id"]]).status_code == 200
    assert _players(db, tournament_id)[friends[2]["id"]]["status"] == "invited"
    assert _notifications(db, friends[2]["id"], "tournament_invite") == [
        ("tournament_invite", {"tournamentId": tournament_id, "actorId": creator["id"]})
    ]


def test_a_decline_frees_the_seat_and_can_be_reinvited(client, friends_of, db):
    creator, *friends = friends_of(4)
    tournament_id = _create(client, creator, friends[:3]).json()["id"]
    assert _respond(client, friends[0], tournament_id, accept=False).status_code == 200
    assert _players(db, tournament_id)[friends[0]["id"]]["status"] == "declined"

    r = client.post(
        f"/tournaments/{tournament_id}/invite", json={"invited_ids": [friends[3]["id"]]}, headers=creator["headers"]
    )
    assert r.status_code == 200
    # The seat is taken again: re-inviting who declined doesn't fit any more
    r = client.post(
        f"/tournaments/{tournament_id}/invite", json={"invited_ids": [friends[0]["id"]]}, headers=creator["headers"]
    )
    assert r.status_code == 400


def test_who_declined_is_invited_again(client, friends_of, db):
    creator, *friends = friends_of(3)
    tournament_id = _create(client, creator, friends).json()["id"]
    _respond(client, friends[0], tournament_id, accept=False)
    r = client.post(
        f"/tournaments/{tournament_id}/invite", json={"invited_ids": [friends[0]["id"]]}, headers=creator["headers"]
    )
    assert r.status_code == 200
    assert _players(db, tournament_id)[friends[0]["id"]]["status"] == "invited"
    assert _respond(client, friends[0], tournament_id).status_code == 200


def test_accepting_does_not_start_until_every_seat_is_accepted(client, friends_of, db):
    creator, *friends = friends_of(3)
    tournament_id = _create(client, creator, friends).json()["id"]
    r = _respond(client, friends[0], tournament_id)
    assert r.status_code == 200
    assert r.json()["status"] == "pending" and r.json()["me"]["status"] == "accepted"
    db.execute("SELECT COUNT(*) AS n FROM tournament_matches WHERE tournament_id = %s", (tournament_id,))
    assert db.fetchone()["n"] == 0


def test_answering_twice_is_409(client, friends_of):
    creator, *friends = friends_of(3)
    tournament_id = _create(client, creator, friends).json()["id"]
    assert _respond(client, friends[0], tournament_id).status_code == 200
    assert _respond(client, friends[0], tournament_id).status_code == 409
    assert _respond(client, friends[1], tournament_id, accept=False).status_code == 200
    assert _respond(client, friends[1], tournament_id, accept=False).status_code == 409
    # Who declined can't take it back on their own
    assert _respond(client, friends[1], tournament_id).status_code == 409


def test_an_accepted_player_can_back_out_before_it_starts(client, friends_of, db):
    creator, *friends = friends_of(3)
    tournament_id = _create(client, creator, friends).json()["id"]
    _respond(client, friends[0], tournament_id)
    assert _respond(client, friends[0], tournament_id, accept=False).status_code == 200
    assert _players(db, tournament_id)[friends[0]["id"]]["status"] == "declined"


def test_the_creator_cannot_answer_their_own_tournament(client, friends_of):
    creator, *friends = friends_of(3)
    tournament_id = _create(client, creator, friends).json()["id"]
    assert _respond(client, creator, tournament_id, accept=False).status_code == 400


# ── Starting ──

def test_last_accept_starts_the_bracket(client, friends_of, db):
    users = friends_of(3)
    tournament_id = _started(client, users)

    assert _tournament(db, tournament_id)["status"] == "active"
    assert _tournament(db, tournament_id)["started_at"] is not None
    seeds = sorted(p["seed"] for p in _players(db, tournament_id).values())
    assert seeds == [0, 1, 2, 3]

    db.execute(
        "SELECT round_no, slot, player1_id, player2_id, status,"
        " TIMESTAMPDIFF(MINUTE, NOW(), deadline_at) AS minutes_left FROM tournament_matches"
        " WHERE tournament_id = %s ORDER BY round_no, slot",
        (tournament_id,),
    )
    matches = db.fetchall()
    assert [(m["round_no"], m["slot"], m["status"]) for m in matches] == [(1, 0, "ready"), (1, 1, "ready"), (2, 0, "waiting")]
    round1 = matches[:2]
    assert sorted(uid for m in round1 for uid in (m["player1_id"], m["player2_id"])) == sorted(u["id"] for u in users)
    for m in round1:
        assert tournaments.MATCH_DEADLINE_HOURS * 60 - 2 <= m["minutes_left"] <= tournaments.MATCH_DEADLINE_HOURS * 60
    final = matches[2]
    assert final["player1_id"] is None and final["player2_id"] is None and final["minutes_left"] is None


def test_start_tells_each_player_who_they_play(client, friends_of, db):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    assert _notifications(db, match["player1_id"], "tournament_match") == [
        ("tournament_match", {"tournamentId": tournament_id, "matchId": match["id"], "actorId": match["player2_id"]})
    ]
    assert _notifications(db, match["player2_id"], "tournament_match") == [
        ("tournament_match", {"tournamentId": tournament_id, "matchId": match["id"], "actorId": match["player1_id"]})
    ]


def test_seeds_pair_neighbours_in_round_one(client, friends_of, db, no_shuffle):
    users = friends_of(7)
    tournament_id = _started(client, users, size=8)
    ids = [u["id"] for u in users]
    for slot in range(4):
        m = _match(db, tournament_id, 1, slot)
        assert (m["player1_id"], m["player2_id"]) == (ids[2 * slot], ids[2 * slot + 1])
    assert {uid: p["seed"] for uid, p in _players(db, tournament_id).items()} == {uid: i for i, uid in enumerate(ids)}


def test_detail_of_an_active_tournament(client, friends_of, db):
    users = friends_of(3)
    tournament_id = _started(client, users)
    body = _get(client, users[1], tournament_id).json()
    assert body["status"] == "active"
    assert body["rules"] == {
        "matchRounds": game.MATCH_ROUNDS, "maxRounds": game.MATCH_MAX_ROUNDS,
        "deadlineHours": tournaments.MATCH_DEADLINE_HOURS,
    }
    ready = [m for m in body["matches"] if m["status"] == "ready"]
    assert len(ready) == 2 and all(0 < m["secondsLeft"] <= 48 * 3600 for m in ready)
    assert sum(m["mine"] for m in body["matches"]) == 1
    final = body["matches"][-1]
    assert final["status"] == "waiting" and final["secondsLeft"] is None and final["player1"] is None


def test_cannot_answer_or_invite_once_it_started(client, friends_of):
    users = friends_of(4)
    creator, *friends = users
    tournament_id = _started(client, users[:4])
    assert _respond(client, friends[0], tournament_id, accept=False).status_code == 409
    r = client.post(
        f"/tournaments/{tournament_id}/invite", json={"invited_ids": [friends[3]["id"]]}, headers=creator["headers"]
    )
    assert r.status_code == 409


# ── Cancelling ──

def test_only_the_creator_cancels(client, friends_of, db):
    creator, *friends = friends_of(3)
    tournament_id = _create(client, creator, friends).json()["id"]
    assert client.post(f"/tournaments/{tournament_id}/cancel", headers=friends[0]["headers"]).status_code == 403
    assert _tournament(db, tournament_id)["status"] == "pending"


def test_cancel_tells_everyone_who_did_not_decline(client, friends_of, db):
    creator, *friends = friends_of(3)
    tournament_id = _create(client, creator, friends).json()["id"]
    _respond(client, friends[0], tournament_id)
    _respond(client, friends[1], tournament_id, accept=False)

    r = client.post(f"/tournaments/{tournament_id}/cancel", headers=creator["headers"])
    assert r.status_code == 200 and r.json()["status"] == "cancelled"
    assert _tournament(db, tournament_id)["status"] == "cancelled"
    cancel = ("tournament_cancel", {"tournamentId": tournament_id, "actorId": creator["id"]})
    assert _notifications(db, friends[0]["id"], "tournament_cancel") == [cancel]
    assert _notifications(db, friends[2]["id"], "tournament_cancel") == [cancel]
    assert _notifications(db, friends[1]["id"], "tournament_cancel") == []
    assert _notifications(db, creator["id"], "tournament_cancel") == []
    # Nothing else can happen to it
    assert _respond(client, friends[2], tournament_id).status_code == 409
    assert client.post(f"/tournaments/{tournament_id}/cancel", headers=creator["headers"]).status_code == 409


def test_cannot_cancel_a_started_tournament(client, friends_of, db):
    users = friends_of(3)
    tournament_id = _started(client, users)
    assert client.post(f"/tournaments/{tournament_id}/cancel", headers=users[0]["headers"]).status_code == 409
    assert _tournament(db, tournament_id)["status"] == "active"


# ── Opening a match ──

def test_play_opens_the_match_room_for_both_players(client, friends_of, db):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    by_id = {u["id"]: u for u in users}
    p1, p2 = by_id[match["player1_id"]], by_id[match["player2_id"]]

    r = _play(client, p2, tournament_id, match["id"])
    assert r.status_code == 200
    room_id = r.json()["roomId"]
    room = game.rooms[room_id]
    assert room.creator_id == p1["id"]  # player 1 hosts it
    assert room.invited_ids == {p2["id"]}
    assert room.match == {"tournamentId": tournament_id, "matchId": match["id"], "done": False}
    stored = _match(db, tournament_id, 1, 0)
    assert stored["room_id"] == room_id and stored["player2_seen"] == 1 and stored["player1_seen"] == 0

    # The rival gets the same room
    assert _play(client, p1, tournament_id, match["id"]).json()["roomId"] == room_id
    assert _match(db, tournament_id, 1, 0)["player1_seen"] == 1
    assert len(game.rooms) == 1


def test_play_recreates_a_forgotten_room_with_the_same_id(client, friends_of, db):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    player = next(u for u in users if u["id"] == match["player1_id"])
    room_id = _play(client, player, tournament_id, match["id"]).json()["roomId"]

    game.rooms.clear()  # e.g. a restart
    assert _play(client, player, tournament_id, match["id"]).json()["roomId"] == room_id
    assert game.rooms[room_id].match["matchId"] == match["id"]


def test_play_someone_elses_match_is_403(client, friends_of, db):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    other = next(u for u in users if u["id"] not in (match["player1_id"], match["player2_id"]))
    assert _play(client, other, tournament_id, match["id"]).status_code == 403
    assert game.rooms == {}


def test_play_unknown_match_is_404(client, friends_of, db):
    users = friends_of(3)
    tournament_id = _started(client, users)
    assert _play(client, users[0], tournament_id, 999999).status_code == 404


def test_play_a_match_of_another_tournament_is_404(client, friends_of, db):
    users = friends_of(3)
    first = _started(client, users)
    second = _create(client, users[0], users[1:]).json()["id"]
    match = _match(db, first, 1, 0)
    player = next(u for u in users if u["id"] == match["player1_id"])
    assert _play(client, player, second, match["id"]).status_code == 404


def test_play_a_match_without_its_rival_yet_is_409(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    _win(db, tournament_id, 1, 0)  # users[0] reaches the final
    final = _match(db, tournament_id, 2, 0)
    assert final["status"] == "waiting"
    r = _play(client, users[0], tournament_id, final["id"])
    assert r.status_code == 409
    assert "todavía no está definido" in r.json()["detail"]


def test_play_a_finished_match_is_409(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    _win(db, tournament_id, 1, 0)
    r = _play(client, users[1], tournament_id, match["id"])
    assert r.status_code == 409
    assert "ya se jugó" in r.json()["detail"]


# ── Results and the bracket ──

def test_a_result_advances_the_winner_and_tells_both(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    winner = _win(db, tournament_id, 1, 0, player="player2_id")
    loser = match["player1_id"]

    done = _match(db, tournament_id, 1, 0)
    assert (done["status"], done["winner_id"], done["reason"]) == ("done", winner, "played")
    assert done["finished_at"] is not None
    final = _match(db, tournament_id, 2, 0)
    # Slot 0's winner is the final's player 1; the final waits for the other semifinal
    assert (final["player1_id"], final["player2_id"], final["status"]) == (winner, None, "waiting")
    assert final["deadline_at"] is None

    result = {"tournamentId": tournament_id, "matchId": match["id"], "reason": "played"}
    assert _notifications(db, winner, "tournament_result") == [("tournament_result", {**result, "won": True, "actorId": loser})]
    assert _notifications(db, loser, "tournament_result") == [("tournament_result", {**result, "won": False, "actorId": winner})]


def test_the_final_is_ready_once_both_semifinals_are_done(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    first = _win(db, tournament_id, 1, 0)
    second = _win(db, tournament_id, 1, 1, player="player2_id")
    final = _match(db, tournament_id, 2, 0)
    assert (final["player1_id"], final["player2_id"], final["status"]) == (first, second, "ready")
    assert final["deadline_at"] is not None
    assert _notifications(db, first, "tournament_match")[-1] == (
        "tournament_match", {"tournamentId": tournament_id, "matchId": final["id"], "actorId": second}
    )


def test_winning_the_final_makes_the_champion(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    _win(db, tournament_id, 1, 0)
    _win(db, tournament_id, 1, 1)
    champion = _win(db, tournament_id, 2, 0)

    t = _tournament(db, tournament_id)
    assert (t["status"], t["champion_id"]) == ("finished", champion)
    assert t["finished_at"] is not None
    assert _notifications(db, champion, "tournament_won") == [("tournament_won", {"tournamentId": tournament_id})]
    assert _notifications(db, champion, "tournament_end") == []
    for user in users:
        if user["id"] != champion:
            assert _notifications(db, user["id"], "tournament_end") == [
                ("tournament_end", {"tournamentId": tournament_id, "actorId": champion})
            ]
    # The final sends no tournament_result
    final = _match(db, tournament_id, 2, 0)
    assert all(n[1]["matchId"] != final["id"] for n in _notifications(db, champion, "tournament_result"))


def test_the_champion_gets_the_trophy_and_the_achievement(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    _win(db, tournament_id, 1, 0)
    _win(db, tournament_id, 1, 1)
    champion = _win(db, tournament_id, 2, 0)

    db.execute("SELECT code FROM user_achievements WHERE user_id = %s", (champion,))
    assert [r["code"] for r in db.fetchall()] == ["champion"]
    me = next(u for u in users if u["id"] == champion)
    assert client.get(f"/achievements/users/{champion}", headers=me["headers"]).json()["trophies"] == 1

    body = _get(client, me, tournament_id).json()
    assert body["status"] == "finished" and body["champion"]["id"] == champion
    assert body["me"]["canPost"] is True
    # Nobody else can post it
    other = next(u for u in users if u["id"] != champion)
    assert _get(client, other, tournament_id).json()["me"]["canPost"] is False


def test_eight_player_bracket_runs_to_a_champion(client, friends_of, db, no_shuffle):
    users = friends_of(7)
    ids = [u["id"] for u in users]
    tournament_id = _started(client, users, size=8)

    # Round 1: player 2 of every match wins -> ids[1], ids[3], ids[5], ids[7]
    for slot in range(4):
        _win(db, tournament_id, 1, slot, player="player2_id")
    semis = [_match(db, tournament_id, 2, slot) for slot in range(2)]
    assert [(m["player1_id"], m["player2_id"], m["status"]) for m in semis] == [
        (ids[1], ids[3], "ready"), (ids[5], ids[7], "ready")
    ]
    _win(db, tournament_id, 2, 0)                       # ids[1]
    _win(db, tournament_id, 2, 1, player="player2_id")  # ids[7]
    final = _match(db, tournament_id, 3, 0)
    assert (final["player1_id"], final["player2_id"], final["status"]) == (ids[1], ids[7], "ready")
    assert _tournament(db, tournament_id)["status"] == "active"

    _win(db, tournament_id, 3, 0, player="player2_id")
    assert _tournament(db, tournament_id)["champion_id"] == ids[7]
    assert len(_notifications(db, ids[7], "tournament_won")) == 1


def test_recording_a_result_twice_changes_nothing(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    tournaments.record_room_result(match["id"], match["player1_id"], "played")
    tournaments.record_room_result(match["id"], match["player2_id"], "played")
    assert _match(db, tournament_id, 1, 0)["winner_id"] == match["player1_id"]
    assert len(_notifications(db, match["player1_id"], "tournament_result")) == 1


def test_a_result_for_someone_outside_the_match_is_ignored(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    tournaments.record_room_result(match["id"], users[3]["id"], "played")
    assert _match(db, tournament_id, 1, 0)["status"] == "ready"
    tournaments.record_room_result(999999, users[0]["id"], "played")  # unknown match: no error


def test_deciding_marks_the_room_match_done(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    room_id = _play(client, users[0], tournament_id, match["id"]).json()["roomId"]
    _win(db, tournament_id, 1, 0)
    assert game.rooms[room_id].match["done"] is True


async def test_a_result_that_could_not_be_saved_is_recorded_later(client, friends_of, db, monkeypatch, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)

    def db_down(*args):
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(tournaments, "RECORD_RETRY_SECONDS", 0)
    monkeypatch.setattr(tournaments, "record_room_result", db_down)
    await tournaments.record_room_result_safely(match["id"], match["player2_id"], "played")
    assert tournaments._unrecorded == {match["id"]: (match["player2_id"], "played")}
    assert _match(db, tournament_id, 1, 0)["status"] == "ready"

    # The next time a participant opens the tournament, it's recorded
    monkeypatch.undo()
    body = _get(client, users[0], tournament_id).json()
    decided = next(m for m in body["matches"] if m["id"] == match["id"])
    assert (decided["status"], decided["winnerId"], decided["reason"]) == ("done", match["player2_id"], "played")
    assert tournaments._unrecorded == {}


# ── Deadlines ──

def test_an_expired_match_goes_to_who_opened_the_room(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    _play(client, users[1], tournament_id, match["id"])  # only player 2 showed up
    _expire(db, match["id"])

    body = _get(client, users[3], tournament_id).json()  # anyone in the tournament triggers it
    decided = body["matches"][0]
    assert (decided["status"], decided["winnerId"], decided["reason"]) == ("done", users[1]["id"], "deadline")
    assert _match(db, tournament_id, 2, 0)["player1_id"] == users[1]["id"]
    assert _notifications(db, users[0]["id"], "tournament_result")[-1][1]["won"] is False


def test_an_expired_match_nobody_opened_is_a_coin_toss(client, friends_of, db, monkeypatch, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 1)
    _expire(db, match["id"])
    monkeypatch.setattr(tournaments.random, "choice", lambda options: options[0])
    _get(client, users[0], tournament_id)
    decided = _match(db, tournament_id, 1, 1)
    assert (decided["winner_id"], decided["reason"]) == (match["player1_id"], "deadline")


def test_a_match_within_its_deadline_is_not_settled(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    _play(client, users[0], tournament_id, _match(db, tournament_id, 1, 0)["id"])
    _get(client, users[0], tournament_id)
    client.get("/tournaments", headers=users[0]["headers"])
    assert _match(db, tournament_id, 1, 0)["status"] == "ready"


def test_listing_settles_expired_matches(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    _play(client, users[0], tournament_id, match["id"])
    _expire(db, match["id"])
    [item] = client.get("/tournaments", headers=users[0]["headers"]).json()
    assert _match(db, tournament_id, 1, 0)["winner_id"] == users[0]["id"]
    # Their next match isn't ready yet, so it's not their turn any more
    assert item["myTurn"] is False


def test_a_match_being_played_is_not_settled_by_its_deadline(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    room_id = _play(client, users[0], tournament_id, match["id"]).json()["roomId"]
    game.rooms[room_id].state = game.RoomState.PLAYING
    _expire(db, match["id"])

    body = _get(client, users[0], tournament_id).json()
    assert body["matches"][0]["status"] == "ready" and body["matches"][0]["live"] is True
    assert body["matches"][0]["secondsLeft"] == 0


def test_a_match_room_left_idle_at_a_round_end_is_settled(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    room_id = _play(client, users[0], tournament_id, match["id"]).json()["roomId"]
    room = game.rooms[room_id]
    room.state = game.RoomState.ROUND_END
    room.round_ended_at = 0.0  # long ago
    _expire(db, match["id"])

    _get(client, users[0], tournament_id)
    decided = _match(db, tournament_id, 1, 0)
    assert (decided["status"], decided["winner_id"], decided["reason"]) == ("done", users[0]["id"], "deadline")
    assert room.match["done"] is True


def test_expired_matches_cascade_until_a_fresh_deadline(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    for slot in range(2):
        m = _match(db, tournament_id, 1, slot)
        _play(client, next(u for u in users if u["id"] == m["player1_id"]), tournament_id, m["id"])
        _expire(db, m["id"])

    _get(client, users[0], tournament_id)
    final = _match(db, tournament_id, 2, 0)
    # Both semifinals were settled; the final just got its own 48 hours
    assert (final["player1_id"], final["player2_id"], final["status"]) == (users[0]["id"], users[2]["id"], "ready")
    assert _tournament(db, tournament_id)["status"] == "active"


def test_play_on_an_expired_match_settles_it_first(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    match = _match(db, tournament_id, 1, 0)
    _play(client, users[0], tournament_id, match["id"])
    _expire(db, match["id"])
    r = _play(client, users[1], tournament_id, match["id"])
    assert r.status_code == 409
    assert _match(db, tournament_id, 1, 0)["winner_id"] == users[0]["id"]


def test_a_deleted_player_loses_their_match(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    db.execute("DELETE FROM users WHERE id = %s", (users[1]["id"],))

    # Before the deadline: the missing player forfeits
    _get(client, users[0], tournament_id)
    decided = _match(db, tournament_id, 1, 0)
    assert (decided["status"], decided["winner_id"], decided["reason"]) == ("done", users[0]["id"], "forfeit")
    assert _match(db, tournament_id, 2, 0)["player1_id"] == users[0]["id"]


def test_a_champion_without_a_played_win_gets_no_trophy(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    for slot in range(2):
        m = _match(db, tournament_id, 1, slot)
        _play(client, next(u for u in users if u["id"] == m["player1_id"]), tournament_id, m["id"])
        _expire(db, m["id"])
    _get(client, users[0], tournament_id)
    final = _match(db, tournament_id, 2, 0)
    _play(client, users[0], tournament_id, final["id"])
    _expire(db, final["id"])

    body = _get(client, users[0], tournament_id).json()
    assert body["status"] == "finished" and body["champion"]["id"] == users[0]["id"]
    assert body["me"]["canPost"] is False
    db.execute("SELECT COUNT(*) AS n FROM user_achievements WHERE user_id = %s", (users[0]["id"],))
    assert db.fetchone()["n"] == 0
    assert client.get(f"/achievements/users/{users[0]['id']}", headers=users[0]["headers"]).json()["trophies"] == 0
    r = client.post("/posts", json={"type": "tourney", "resultId": tournament_id}, headers=users[0]["headers"])
    assert r.status_code == 400


# ── "tourney" post ──

def _finish_with_champion(db, tournament_id) -> int:
    _win(db, tournament_id, 1, 0)
    _win(db, tournament_id, 1, 1)
    return _win(db, tournament_id, 2, 0)


def test_the_champion_posts_the_tournament_once(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    champion_id = _finish_with_champion(db, tournament_id)
    champion = next(u for u in users if u["id"] == champion_id)
    runner_up = next(u for u in users if u["id"] == _match(db, tournament_id, 2, 0)["player2_id"])

    r = client.post("/posts", json={"type": "tourney", "resultId": tournament_id}, headers=champion["headers"])
    assert r.status_code == 200
    assert r.json()["payload"] == {"tournamentId": tournament_id, "size": 4, "runnerUp": runner_up["username"]}
    assert _tournament(db, tournament_id)["posted"] == 1
    assert _get(client, champion, tournament_id).json()["me"]["canPost"] is False
    # Only once
    r = client.post("/posts", json={"type": "tourney", "resultId": tournament_id}, headers=champion["headers"])
    assert r.status_code == 400


def test_only_the_champion_posts_a_tournament(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    champion_id = _finish_with_champion(db, tournament_id)
    other = next(u for u in users if u["id"] != champion_id)
    r = client.post("/posts", json={"type": "tourney", "resultId": tournament_id}, headers=other["headers"])
    assert r.status_code == 400
    assert _tournament(db, tournament_id)["posted"] == 0


def test_an_unfinished_tournament_cannot_be_posted(client, friends_of, db, no_shuffle):
    users = friends_of(3)
    tournament_id = _started(client, users)
    r = client.post("/posts", json={"type": "tourney", "resultId": tournament_id}, headers=users[0]["headers"])
    assert r.status_code == 400
    r = client.post("/posts", json={"type": "tourney"}, headers=users[0]["headers"])
    assert r.status_code == 400
