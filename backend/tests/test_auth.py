from datetime import datetime, timedelta, timezone

import jwt
import pytest

import auth


def _sign(payload: dict, secret: str | None = None) -> str:
    return jwt.encode(payload, secret or auth.JWT_SECRET, algorithm=auth.JWT_ALGORITHM)


def _bearer(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


# ── JWT helpers ──

def test_login_token_round_trip():
    token = auth.create_token(7, "ana", "admin")
    assert auth.decode_login_token(token) == {"id": 7, "username": "ana", "role": "admin"}


def test_login_token_without_purpose_is_accepted_as_login():
    # Tokens issued before the "purpose" claim existed are login tokens.
    exp = datetime.now(timezone.utc) + timedelta(hours=1)
    token = _sign({"sub": 3, "username": "old", "exp": exp})
    assert auth.decode_login_token(token) == {"id": 3, "username": "old", "role": "user"}


def test_invite_token_is_not_a_login_token():
    token, _ = auth.create_invite_token(5)
    with pytest.raises(jwt.InvalidTokenError):
        auth.decode_login_token(token)


def test_room_invite_token_is_not_a_login_token_nor_a_profile_invite():
    token, _ = auth.create_room_invite_token(5, "room1", 1700000000.5)
    with pytest.raises(jwt.InvalidTokenError):
        auth.decode_login_token(token)
    with pytest.raises(jwt.InvalidTokenError):
        auth.decode_invite_token(token)
    assert auth.decode_room_invite_token(token) == {"inviter_id": 5, "room_id": "room1", "room_created_at": 1700000000}


def test_token_for_another_purpose_is_rejected_even_with_login_claims():
    exp = datetime.now(timezone.utc) + timedelta(hours=1)
    token = _sign({"sub": 1, "username": "ana", "purpose": "invite", "exp": exp})
    with pytest.raises(jwt.InvalidTokenError):
        auth.decode_login_token(token)


def test_login_token_is_not_an_invite_token():
    with pytest.raises(jwt.InvalidTokenError):
        auth.decode_invite_token(auth.create_token(5, "ana"))


def test_login_token_missing_claims_is_rejected():
    exp = datetime.now(timezone.utc) + timedelta(hours=1)
    with pytest.raises(jwt.InvalidTokenError):
        auth.decode_login_token(_sign({"sub": 1, "purpose": "login", "exp": exp}))


def test_invite_token_round_trip_and_expiry():
    token, expires_at = auth.create_invite_token(9)
    sharer_id, decoded_exp = auth.decode_invite_token(token)
    assert sharer_id == 9
    assert abs((decoded_exp - expires_at).total_seconds()) < 1
    assert timedelta(days=6) < expires_at - datetime.now(timezone.utc) <= timedelta(days=auth.INVITE_EXPIRATION_DAYS)


def test_load_jwt_secret_requires_a_long_secret(monkeypatch):
    monkeypatch.setenv("JWT_SECRET", "short")
    with pytest.raises(RuntimeError):
        auth._load_jwt_secret()


# ── get_current_user over HTTP ──

def test_me_requires_a_bearer_token(client):
    r = client.get("/auth/me")
    assert r.status_code == 401
    assert r.json()["detail"] == "Token no proporcionado"
    assert client.get("/auth/me", headers={"Authorization": "Token abc"}).status_code == 401


def test_me_returns_the_user(client, make_user):
    user = make_user("ana", email="ana@example.com")
    r = client.get("/auth/me", headers=user["headers"])
    assert r.status_code == 200
    assert r.json()["user"] == {
        "id": user["id"], "username": "ana", "email": "ana@example.com", "role": "user", "avatar": "default",
    }


def test_me_rejects_expired_token(client, make_user):
    user = make_user()
    exp = datetime.now(timezone.utc) - timedelta(seconds=5)
    token = _sign({"sub": user["id"], "username": user["username"], "purpose": "login", "exp": exp})
    r = client.get("/auth/me", headers=_bearer(token))
    assert r.status_code == 401
    assert r.json()["detail"] == "Token expirado"


def test_me_rejects_token_signed_with_another_secret(client, make_user):
    user = make_user()
    exp = datetime.now(timezone.utc) + timedelta(hours=1)
    token = _sign({"sub": user["id"], "username": user["username"], "purpose": "login", "exp": exp},
                  secret="another-secret-another-secret-another-secret")
    r = client.get("/auth/me", headers=_bearer(token))
    assert r.status_code == 401
    assert r.json()["detail"] == "Token inválido"


def test_me_rejects_alg_none_token(client, make_user):
    user = make_user()
    token = jwt.encode({"sub": user["id"], "username": user["username"], "purpose": "login"}, None, algorithm="none")
    assert client.get("/auth/me", headers=_bearer(token)).status_code == 401


def test_me_rejects_an_invite_token_as_session(client, make_user):
    user = make_user()
    invite, _ = auth.create_invite_token(user["id"])
    r = client.get("/auth/me", headers=_bearer(invite))
    assert r.status_code == 401
    assert r.json()["detail"] == "Token inválido"


def test_me_for_deleted_user_is_404(client, make_user, db):
    user = make_user()
    db.execute("DELETE FROM users WHERE id = %s", (user["id"],))
    assert client.get("/auth/me", headers=user["headers"]).status_code == 404


# ── require_admin ──

def test_require_admin_allows_admins(client, make_user):
    admin = make_user("boss", role="admin")
    make_user("someone")
    r = client.get("/admin/users", headers=admin["headers"])
    assert r.status_code == 200
    assert {u["username"] for u in r.json()} == {"boss", "someone"}


def test_require_admin_rejects_regular_users(client, make_user):
    user = make_user()
    r = client.get("/admin/users", headers=user["headers"])
    assert r.status_code == 403


def test_require_admin_reads_role_from_db_not_jwt(client, make_user, db):
    # A demoted admin keeps role=admin in their JWT until it expires: the DB wins.
    admin = make_user("former", role="admin")
    db.execute("UPDATE users SET role = 'user' WHERE id = %s", (admin["id"],))
    assert client.get("/admin/users", headers=admin["headers"]).status_code == 403


def test_require_admin_ignores_forged_admin_claim(client, make_user):
    # A JWT claiming admin for a user who is not an admin in the DB is not enough.
    user = make_user("sneaky")
    token = auth.create_token(user["id"], user["username"], "admin")
    assert client.get("/admin/users", headers=_bearer(token)).status_code == 403


def test_require_admin_for_deleted_user_is_403(client, make_user, db):
    admin = make_user("gone", role="admin")
    db.execute("DELETE FROM users WHERE id = %s", (admin["id"],))
    assert client.get("/admin/users", headers=admin["headers"]).status_code == 403


def test_require_admin_needs_a_token(client):
    assert client.get("/admin/users").status_code == 401


# ── Google login (Google itself is faked) ──

@pytest.fixture
def google_idinfo(monkeypatch):
    """Make /auth/google accept any credential and return the claims set by the test."""
    state = {"info": {}, "calls": []}

    def fake_verify(credential, request, client_id):
        state["calls"].append((credential, client_id))
        if credential == "bad":
            raise ValueError("Wrong number of segments")
        return dict(state["info"])

    monkeypatch.setattr(auth.id_token, "verify_oauth2_token", fake_verify)
    return state


def _google_login(client, state: dict, **claims):
    state["info"] = claims
    return client.post("/auth/google", json={"credential": "cred"})


def test_google_login_registers_a_new_user(client, google_idinfo, db):
    r = _google_login(client, google_idinfo, sub="g-1", email="nueva@example.com", name="Nueva Persona",
                      email_verified=True)
    assert r.status_code == 200
    body = r.json()
    assert body["user"]["username"] == "Nueva Persona"
    assert body["user"]["role"] == "user"
    assert auth.decode_login_token(body["token"])["id"] == body["user"]["id"]
    db.execute("SELECT google_id, email FROM users WHERE id = %s", (body["user"]["id"],))
    assert db.fetchone() == {"google_id": "g-1", "email": "nueva@example.com"}
    assert google_idinfo["calls"] == [("cred", "test-google-client-id")]


def test_google_login_again_reuses_the_user(client, google_idinfo):
    first = _google_login(client, google_idinfo, sub="g-1", email="a@example.com", name="A", email_verified=True)
    second = _google_login(client, google_idinfo, sub="g-1", email="a@example.com", name="A", email_verified=True)
    assert first.json()["user"]["id"] == second.json()["user"]["id"]


def test_google_login_links_existing_account_by_email(client, google_idinfo, make_user, db):
    user = make_user("legacy", email="legacy@example.com")
    r = _google_login(client, google_idinfo, sub="g-9", email="legacy@example.com", name="X", email_verified=True)
    assert r.status_code == 200
    assert r.json()["user"]["id"] == user["id"]
    db.execute("SELECT google_id FROM users WHERE id = %s", (user["id"],))
    assert db.fetchone()["google_id"] == "g-9"


def test_google_login_never_relinks_another_google_account(client, google_idinfo, make_user):
    make_user("taken", email="taken@example.com", google_id="g-original")
    r = _google_login(client, google_idinfo, sub="g-other", email="taken@example.com", name="X", email_verified=True)
    assert r.status_code == 409


def test_google_login_rejects_unverified_email(client, google_idinfo, db):
    r = _google_login(client, google_idinfo, sub="g-2", email="u@example.com", name="U", email_verified=False)
    assert r.status_code == 403
    db.execute("SELECT COUNT(*) AS n FROM users")
    assert db.fetchone()["n"] == 0


def test_google_login_rejects_invalid_credential(client, google_idinfo):
    r = client.post("/auth/google", json={"credential": "bad"})
    assert r.status_code == 401


def test_google_login_dedupes_taken_username(client, google_idinfo, make_user):
    make_user("Juan")
    r = _google_login(client, google_idinfo, sub="g-3", email="juan2@example.com", name="Juan", email_verified=True)
    assert r.json()["user"]["username"] == "Juan-2"


def test_google_login_blocked_name_falls_back_to_email(client, google_idinfo):
    r = _google_login(client, google_idinfo, sub="g-4", email="limpio@example.com", name="puto", email_verified=True)
    assert r.status_code == 200
    assert r.json()["user"]["username"] == "limpio"


def test_google_login_promotes_listed_admin(client, google_idinfo, monkeypatch):
    monkeypatch.setattr(auth, "ADMIN_EMAILS", frozenset({"jefa@example.com"}))
    r = _google_login(client, google_idinfo, sub="g-5", email="Jefa@Example.com", name="Jefa", email_verified=True)
    assert r.json()["user"]["role"] == "admin"
    assert auth.decode_login_token(r.json()["token"])["role"] == "admin"


def test_google_login_without_client_id_is_500(client, monkeypatch):
    monkeypatch.setattr(auth, "GOOGLE_CLIENT_ID", "")
    assert client.post("/auth/google", json={"credential": "x"}).status_code == 500


# ── Profile ──

def test_update_profile_changes_username_and_returns_fresh_token(client, make_user):
    user = make_user("old")
    r = client.put("/auth/profile", json={"username": "  nuevo  ", "avatar": "guitar"}, headers=user["headers"])
    assert r.status_code == 200
    body = r.json()
    assert body["user"]["username"] == "nuevo"
    assert body["user"]["avatar"] == "guitar"
    assert auth.decode_login_token(body["token"])["username"] == "nuevo"


def test_update_profile_rejects_taken_username(client, make_user):
    make_user("taken")
    user = make_user("me")
    assert client.put("/auth/profile", json={"username": "taken"}, headers=user["headers"]).status_code == 409


@pytest.mark.parametrize("body", [
    {"username": "ab"},
    {"username": "x" * 51},
    {"username": "bad\x07name"},
    {"avatar": "cat"},
    {},
])
def test_update_profile_validation(client, make_user, body):
    user = make_user()
    assert client.put("/auth/profile", json=body, headers=user["headers"]).status_code == 400


def test_update_profile_moderates_username(client, make_user):
    user = make_user()
    r = client.put("/auth/profile", json={"username": "hijo de puta"}, headers=user["headers"])
    assert r.status_code == 400
    assert "puta" not in r.json()["detail"]  # the message never repeats the word
