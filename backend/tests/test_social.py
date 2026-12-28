import json
from datetime import datetime, timedelta, timezone

import jwt

import auth


def _friendships(db):
    db.execute("SELECT sender_id, receiver_id, status FROM friendships ORDER BY id")
    return db.fetchall()


def _notifications(db, user_id: int):
    db.execute("SELECT type, payload FROM notifications WHERE user_id = %s ORDER BY id", (user_id,))
    return [(row["type"], json.loads(row["payload"])) for row in db.fetchall()]


def _request(client, sender, receiver):
    return client.post("/social/friends/request", json={"receiver_id": receiver["id"]}, headers=sender["headers"])


# ── Friend requests ──

def test_send_request_creates_pending_friendship_and_notifies(client, make_user, db):
    ana, beto = make_user("ana"), make_user("beto")
    r = _request(client, ana, beto)
    assert r.status_code == 200
    friendship_id = r.json()["id"]
    assert _friendships(db) == [{"sender_id": ana["id"], "receiver_id": beto["id"], "status": "pending"}]
    assert _notifications(db, beto["id"]) == [("friend_request", {"actorId": ana["id"], "friendshipId": friendship_id})]

    pending = client.get("/social/friends/requests", headers=beto["headers"]).json()
    assert [(p["id"], p["senderId"], p["username"]) for p in pending] == [(friendship_id, ana["id"], "ana")]
    # The sender doesn't see it as a request to answer
    assert client.get("/social/friends/requests", headers=ana["headers"]).json() == []


def test_cannot_send_request_to_yourself(client, make_user):
    ana = make_user()
    assert _request(client, ana, ana).status_code == 400


def test_cannot_send_request_to_admin(client, make_user, db):
    ana, admin = make_user(), make_user(role="admin")
    assert _request(client, ana, admin).status_code == 400
    assert _friendships(db) == []


def test_request_to_unknown_user_is_404(client, make_user):
    ana = make_user()
    r = client.post("/social/friends/request", json={"receiver_id": 999999}, headers=ana["headers"])
    assert r.status_code == 404


def test_duplicate_request_is_409(client, make_user, db):
    ana, beto = make_user(), make_user()
    assert _request(client, ana, beto).status_code == 200
    assert _request(client, ana, beto).status_code == 409
    assert len(_friendships(db)) == 1


def test_crossed_requests_auto_accept(client, make_user, db):
    ana, beto = make_user("ana"), make_user("beto")
    _request(client, ana, beto)
    r = _request(client, beto, ana)
    assert r.status_code == 200
    assert r.json()["autoAccepted"] is True
    assert _friendships(db) == [{"sender_id": ana["id"], "receiver_id": beto["id"], "status": "accepted"}]
    assert _notifications(db, ana["id"]) == [("friend_accepted", {"actorId": beto["id"]})]
    assert [f["username"] for f in client.get("/social/friends", headers=ana["headers"]).json()] == ["beto"]
    assert [f["username"] for f in client.get("/social/friends", headers=beto["headers"]).json()] == ["ana"]
    # Once friends, another request is a 409
    assert _request(client, ana, beto).status_code == 409


def test_accept_only_by_receiver(client, make_user, db):
    ana, beto, cora = make_user(), make_user(), make_user()
    request_id = _request(client, ana, beto).json()["id"]

    # Neither the sender nor a third user can accept it
    assert client.put(f"/social/friends/requests/{request_id}/accept", headers=ana["headers"]).status_code == 403
    assert client.put(f"/social/friends/requests/{request_id}/accept", headers=cora["headers"]).status_code == 403
    assert _friendships(db)[0]["status"] == "pending"

    assert client.put(f"/social/friends/requests/{request_id}/accept", headers=beto["headers"]).status_code == 200
    assert _friendships(db)[0]["status"] == "accepted"
    assert _notifications(db, ana["id"]) == [("friend_accepted", {"actorId": beto["id"]})]
    # Accepting twice is a 409 and doesn't notify again
    assert client.put(f"/social/friends/requests/{request_id}/accept", headers=beto["headers"]).status_code == 409
    assert len(_notifications(db, ana["id"])) == 1


def test_accept_unknown_request_is_404(client, make_user):
    ana = make_user()
    assert client.put("/social/friends/requests/999999/accept", headers=ana["headers"]).status_code == 404


def test_reject_only_by_receiver(client, make_user, db):
    ana, beto = make_user(), make_user()
    request_id = _request(client, ana, beto).json()["id"]
    assert client.put(f"/social/friends/requests/{request_id}/reject", headers=ana["headers"]).status_code == 403
    assert len(_friendships(db)) == 1
    assert client.put(f"/social/friends/requests/{request_id}/reject", headers=beto["headers"]).status_code == 200
    assert _friendships(db) == []
    # After a rejection the sender can ask again
    assert _request(client, ana, beto).status_code == 200


def test_remove_friend_by_either_side_only(client, make_user, befriend, db):
    ana, beto, cora = make_user(), make_user(), make_user()
    friendship_id = befriend(ana, beto)
    assert client.delete(f"/social/friends/{friendship_id}", headers=cora["headers"]).status_code == 403
    assert len(_friendships(db)) == 1
    assert client.delete(f"/social/friends/{friendship_id}", headers=beto["headers"]).status_code == 200
    assert _friendships(db) == []
    assert client.delete(f"/social/friends/{friendship_id}", headers=beto["headers"]).status_code == 404


def test_friends_list_only_has_accepted(client, make_user, befriend):
    ana, beto, cora = make_user("ana"), make_user("beto"), make_user("cora")
    befriend(cora, ana)
    _request(client, ana, beto)  # still pending
    friends = client.get("/social/friends", headers=ana["headers"]).json()
    assert [f["id"] for f in friends] == [cora["id"]]


# ── Search and profiles ──

def test_search_excludes_self_and_admins_and_reports_status(client, make_user, befriend):
    ana = make_user("ana")
    beto, cora, dani = make_user("beto"), make_user("cora"), make_user("dani")
    make_user("admin_x", role="admin")
    befriend(ana, beto)
    _request(client, ana, cora)
    _request(client, dani, ana)

    results = client.get("/social/search", headers=ana["headers"]).json()
    status = {u["username"]: u["friendshipStatus"] for u in results}
    assert status == {"beto": "accepted", "cora": "pending_sent", "dani": "pending_received"}


def test_search_treats_like_wildcards_literally(client, make_user):
    ana = make_user("ana")
    make_user("beto")
    make_user("100%_real")
    names = lambda q: [u["username"] for u in client.get("/social/search", params={"q": q}, headers=ana["headers"]).json()]  # noqa: E731
    assert names("%") == ["100%_real"]
    assert names("_") == ["100%_real"]
    assert names("bet") == ["beto"]


def test_public_profile_shows_friendship_status(client, make_user, befriend):
    ana, beto, cora = make_user("ana"), make_user("beto"), make_user("cora")
    befriend(beto, cora)
    _request(client, ana, beto)

    profile = client.get(f"/social/users/{beto['id']}", headers=ana["headers"]).json()
    assert profile["username"] == "beto"
    assert profile["friendshipStatus"] == "pending_sent"
    assert profile["isOwnProfile"] is False
    assert [f["username"] for f in profile["friends"]] == ["cora"]

    own = client.get(f"/social/users/{ana['id']}", headers=ana["headers"]).json()
    assert own["isOwnProfile"] is True
    assert own["friendshipStatus"] is None
    assert client.get("/social/users/999999", headers=ana["headers"]).status_code == 404


def test_social_endpoints_require_login(client):
    assert client.get("/social/friends").status_code == 401
    assert client.post("/social/friends/request", json={"receiver_id": 1}).status_code == 401


# ── Invite links ──

def _invite(client, user) -> str:
    r = client.post("/social/invite", headers=user["headers"])
    assert r.status_code == 200
    return r.json()["token"]


def test_invite_link_view_and_request(client, make_user, db):
    ana, beto = make_user("ana"), make_user("beto")
    token = _invite(client, ana)

    view = client.get(f"/social/invite/{token}", headers=beto["headers"])
    assert view.status_code == 200
    assert view.json()["sharer"]["username"] == "ana"
    assert view.json()["status"] == "can_request"

    r = client.post(f"/social/invite/{token}/request", headers=beto["headers"])
    assert r.json()["status"] == "pending_sent" and r.json()["created"] is True
    # Idempotent: a second click doesn't create another request
    again = client.post(f"/social/invite/{token}/request", headers=beto["headers"]).json()
    assert again == {"status": "pending_sent", "created": False, "friendshipId": r.json()["friendshipId"]}
    assert _friendships(db) == [{"sender_id": beto["id"], "receiver_id": ana["id"], "status": "pending"}]
    assert client.get(f"/social/invite/{token}", headers=ana["headers"]).json()["status"] == "self"


def test_invite_request_does_not_auto_accept_reverse_request(client, make_user, db):
    ana, beto = make_user(), make_user()
    _request(client, ana, beto)  # ana already asked beto
    token = _invite(client, ana)
    r = client.post(f"/social/invite/{token}/request", headers=beto["headers"]).json()
    assert r["status"] == "pending_received" and r["created"] is False
    assert _friendships(db)[0]["status"] == "pending"


def test_own_invite_link_cannot_send_request(client, make_user):
    ana = make_user()
    token = _invite(client, ana)
    assert client.post(f"/social/invite/{token}/request", headers=ana["headers"]).status_code == 400


def test_admins_cannot_create_or_use_invites(client, make_user):
    admin, ana = make_user(role="admin"), make_user()
    assert client.post("/social/invite", headers=admin["headers"]).status_code == 403
    token = _invite(client, ana)
    assert client.get(f"/social/invite/{token}", headers=admin["headers"]).status_code == 403


def test_invite_from_user_promoted_to_admin_is_refused(client, make_user, db):
    ana, beto = make_user(), make_user()
    token = _invite(client, ana)
    db.execute("UPDATE users SET role = 'admin' WHERE id = %s", (ana["id"],))
    assert client.get(f"/social/invite/{token}", headers=beto["headers"]).status_code == 400


def test_invite_of_deleted_user_is_404(client, make_user, db):
    ana, beto = make_user(), make_user()
    token = _invite(client, ana)
    db.execute("DELETE FROM users WHERE id = %s", (ana["id"],))
    assert client.get(f"/social/invite/{token}", headers=beto["headers"]).status_code == 404


def test_expired_and_forged_invites(client, make_user):
    ana, beto = make_user(), make_user()
    expired = jwt.encode(
        {"sub": ana["id"], "purpose": "invite", "exp": datetime.now(timezone.utc) - timedelta(seconds=1)},
        auth.JWT_SECRET, algorithm=auth.JWT_ALGORITHM,
    )
    assert client.get(f"/social/invite/{expired}", headers=beto["headers"]).status_code == 410
    # A login token is not an invite
    assert client.get(f"/social/invite/{ana['token']}", headers=beto["headers"]).status_code == 400
    assert client.get("/social/invite/not-a-token", headers=beto["headers"]).status_code == 400
