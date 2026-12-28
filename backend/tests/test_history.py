SONG = {
    "title": "Seven Nation Army",
    "artist": "The White Stripes",
    "album": "Elephant",
    "spotifyUrl": "https://open.spotify.com/track/x",
    "youtubeUrl": "https://youtube.com/watch?v=x",
}


def _history(client, user):
    r = client.get("/history", headers=user["headers"])
    assert r.status_code == 200
    return r.json()


def test_history_requires_login(client):
    assert client.get("/history").status_code == 401
    assert client.post("/history", json=SONG).status_code == 401
    assert client.delete("/history").status_code == 401


def test_add_and_list(client, make_user):
    user = make_user()
    r = client.post("/history", json=SONG, headers=user["headers"])
    assert r.status_code == 200
    items = _history(client, user)
    assert len(items) == 1
    item = items[0]
    assert item["id"] == r.json()["id"]
    assert {k: item[k] for k in SONG} == SONG
    assert item["timestamp"]


def test_adding_the_same_song_twice_keeps_one(client, make_user):
    user = make_user()
    client.post("/history", json=SONG, headers=user["headers"])
    r = client.post("/history", json={**SONG, "album": "Other"}, headers=user["headers"])
    assert r.json()["message"] == "Ya existe en el historial"
    assert len(_history(client, user)) == 1


def test_history_is_per_user(client, make_user):
    ana, beto = make_user(), make_user()
    client.post("/history", json=SONG, headers=ana["headers"])
    assert _history(client, beto) == []
    # The same song for another user is a separate row
    client.post("/history", json=SONG, headers=beto["headers"])
    assert len(_history(client, beto)) == 1


def test_newest_first(client, make_user, db):
    user = make_user()
    client.post("/history", json={**SONG, "title": "Old"}, headers=user["headers"])
    client.post("/history", json={**SONG, "title": "New"}, headers=user["headers"])
    db.execute("UPDATE search_history SET created_at = NOW() - INTERVAL 1 DAY WHERE title = 'Old'")
    assert [i["title"] for i in _history(client, user)] == ["New", "Old"]


def test_clear_hides_and_readding_unhides_same_row(client, make_user, db):
    user, other = make_user(), make_user()
    first_id = client.post("/history", json=SONG, headers=user["headers"]).json()["id"]
    client.post("/history", json=SONG, headers=other["headers"])

    assert client.delete("/history", headers=user["headers"]).status_code == 200
    assert _history(client, user) == []
    # Clearing is soft (rows stay, hidden) and only for that user
    db.execute("SELECT hidden FROM search_history WHERE id = %s", (first_id,))
    assert db.fetchone()["hidden"] == 1
    assert len(_history(client, other)) == 1

    r = client.post("/history", json=SONG, headers=user["headers"])
    assert r.json()["id"] == first_id
    assert [i["id"] for i in _history(client, user)] == [first_id]


def test_history_lists_at_most_50(client, make_user, db):
    user = make_user()
    for n in range(55):
        db.execute(
            "INSERT INTO search_history (user_id, title, artist) VALUES (%s, %s, %s)",
            (user["id"], f"Song {n}", "Artist"),
        )
    assert len(_history(client, user)) == 50


def test_missing_fields_are_422(client, make_user):
    user = make_user()
    assert client.post("/history", json={"title": "Only title"}, headers=user["headers"]).status_code == 422
