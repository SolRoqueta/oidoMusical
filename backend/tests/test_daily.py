"""daily.py: the Desafío del día. Pure helpers (streaks, MP3 clips, scoring) and the
HTTP flow: song of the day, clip, answers, ranking, streak and the "daily" post.

Deezer is faked (chart, track lookup, the preview download), and the preview is a
synthetic MP3 so the clip lengths can be counted in frames. "Today" is pinned to a
fixed date (FIXED_TODAY), so a run that crosses midnight in Argentina can't flake.
"""

import math
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

import achievements
import daily
import game

SONG = {
    "id": 101, "title": "Bohemian Rhapsody", "artist": "Queen", "artist_id": 11,
    "album": "A Night at the Opera", "cover": "https://cdn.example/cover-101.jpg",
    "preview_url": "https://cdn.example/preview-101.mp3",
}
OTHER = {
    "id": 102, "title": "Under Pressure", "artist": "Queen", "artist_id": 11,
    "album": "Hot Space", "cover": "https://cdn.example/cover-102.jpg",
    "preview_url": "https://cdn.example/preview-102.mp3",
}
TRACKS = {
    101: {"id": 101, "title": "Bohemian Rhapsody", "artist": "Queen"},
    # Another release of the same song: still the right answer
    555: {"id": 555, "title": "Bohemian Rhapsody - Remastered 2011", "artist": "Queen"},
    102: {"id": 102, "title": "Under Pressure", "artist": "Queen, David Bowie"},
    999: {"id": 999, "title": "Another One Bites the Dust", "artist": "Queen"},
}

# MPEG-1 Layer III, 128 kbps, 44.1 kHz, no padding: 417-byte frames of 1152 samples.
FRAME_HEADER = b"\xff\xfb\x90\x00"
FRAME_BYTES = 144 * 128000 // 44100
FRAME_SECONDS = 1152 / 44100


def _frames(n: int) -> bytes:
    return (FRAME_HEADER + b"\x00" * (FRAME_BYTES - 4)) * n


def _id3(text: bytes) -> bytes:
    """An ID3v2 tag holding `text` (syncsafe size; text shorter than 128 bytes)."""
    return b"ID3\x04\x00\x00" + bytes([0, 0, 0, len(text)]) + text


# The real function, captured before pin_today replaces it
REAL_TODAY_AR = daily.today_ar
FIXED_TODAY = date(2027, 1, 15)

TAG = _id3(b"TIT2 Bohemian Rhapsody TPE1 Queen")
PREVIEW = TAG + _frames(800)  # ~21 s


def _frames_for(seconds: float) -> int:
    return math.ceil(seconds / FRAME_SECONDS - 1e-9)


@pytest.fixture(autouse=True)
def pin_today(monkeypatch):
    """Pin the challenge's "today" to FIXED_TODAY. Every reader (daily's endpoints, the
    streak, posts via daily_post_payload / attach_daily_songs, achievements.play_streak
    and social's profile) looks daily.today_ar up when called, so patching it there is enough."""
    monkeypatch.setattr(daily, "today_ar", lambda now=None: REAL_TODAY_AR(now) if now else FIXED_TODAY)


@pytest.fixture(autouse=True)
def reset_audio_cache():
    """daily keeps the day's preview in memory: start each test without it."""
    daily._audio_cache.update(day=None, data=None)
    yield
    daily._audio_cache.update(day=None, data=None)


@pytest.fixture
def deezer(monkeypatch):
    """Fake Deezer: `state.chart` is the chart, `state.downloads` the preview URLs fetched."""
    state = SimpleNamespace(chart=[dict(SONG), dict(OTHER)], downloads=[], preview=PREVIEW, track_ok=True)

    async def fake_chart(genre_id=0):
        return [dict(t) for t in state.chart]

    async def fake_lookup(track_id):
        return TRACKS.get(track_id)

    async def fake_fetch_track(track_id):
        if not state.track_ok:
            return None
        return {"id": track_id, "preview_url": f"https://cdn.example/preview-{track_id}.mp3"}

    class FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def get(self, url):
            state.downloads.append(url)
            return SimpleNamespace(content=state.preview, raise_for_status=lambda: None)

    monkeypatch.setattr(game, "_fetch_chart_tracks", fake_chart)
    monkeypatch.setattr(game, "_lookup_track", fake_lookup)
    monkeypatch.setattr(game, "_fetch_track", fake_fetch_track)
    monkeypatch.setattr(daily, "httpx", SimpleNamespace(AsyncClient=FakeAsyncClient))
    return state


def _today() -> date:
    return daily.today_ar()


def _today_state(client, user):
    r = client.get("/daily/today", headers=user["headers"])
    assert r.status_code == 200, r.text
    return r.json()


def _guess(client, user, track_id, day=None):
    return client.post(
        "/daily/guess", json={"day": day or _today().isoformat(), "trackId": track_id}, headers=user["headers"]
    )


def _skip(client, user, day=None):
    return client.post("/daily/skip", json={"day": day or _today().isoformat()}, headers=user["headers"])


def _audio(client, user, day=None):
    return client.get("/daily/audio", params={"day": day or _today().isoformat()}, headers=user["headers"])


def _store_song(db, day: date, song: dict = SONG):
    db.execute(
        "INSERT INTO daily_songs (day, track_id, title, artist, album, cover) VALUES (%s, %s, %s, %s, %s, %s)",
        (day, song["id"], song["title"], song["artist"], song["album"], song["cover"]),
    )


def _store_result(db, user, day: date, marks="o", solved=1, finished=1, seconds=1) -> int:
    db.execute(
        "INSERT INTO daily_results (user_id, day, attempts, marks, solved, finished, seconds_used, finished_at)"
        " VALUES (%s, %s, %s, %s, %s, %s, %s, IF(%s, NOW(), NULL))",
        (user["id"], day, len(marks), marks, solved, finished, seconds if finished else None, finished),
    )
    return db.lastrowid


def _result(db, user, day=None):
    db.execute("SELECT * FROM daily_results WHERE user_id = %s AND day = %s", (user["id"], day or _today()))
    return db.fetchone()


# ── Days and numbering ──

def test_today_is_the_argentine_date():
    assert REAL_TODAY_AR(datetime(2026, 12, 31, 2, 59, tzinfo=timezone.utc)) == date(2026, 12, 30)
    assert REAL_TODAY_AR(datetime(2026, 12, 31, 3, 0, tzinfo=timezone.utc)) == date(2026, 12, 31)


def test_today_is_pinned_in_these_tests():
    assert daily.today_ar() == FIXED_TODAY


def test_challenge_number_counts_from_launch():
    assert daily.challenge_number(daily.LAUNCH_DAY) == 1
    assert daily.challenge_number(daily.LAUNCH_DAY + timedelta(days=6)) == 7


# ── Picking the song ──

def test_pick_track_avoids_recent_songs():
    tracks = [{"id": 1}, {"id": 2}, {"id": 3}]
    for _ in range(20):
        assert daily.pick_track(tracks, {1, 3})["id"] == 2


def test_pick_track_repeats_when_every_song_is_recent():
    tracks = [{"id": 1}, {"id": None}]
    assert daily.pick_track(tracks, {1}) == {"id": 1}


# ── Scoring ──

@pytest.mark.parametrize("attempts, seconds", [(0, 1), (1, 2), (2, 4), (3, 8), (4, 16), (9, 16)])
def test_unlocked_seconds(attempts, seconds):
    assert daily.unlocked_seconds(attempts) == seconds


def _row(attempts=0, marks="", finished=0):
    return {"attempts": attempts, "marks": marks, "finished": finished}


def test_next_result_wrong_answer_unlocks_more_and_keeps_playing():
    assert daily.next_result(_row(), daily.MARK_WRONG) == {
        "attempts": 1, "marks": "x", "solved": 0, "finished": 0, "seconds_used": None,
    }


def test_next_result_right_answer_scores_the_seconds_heard():
    # Third answer: the player had heard 4 seconds
    assert daily.next_result(_row(2, "xs"), daily.MARK_RIGHT) == {
        "attempts": 3, "marks": "xso", "solved": 1, "finished": 1, "seconds_used": 4,
    }


def test_next_result_last_miss_ends_the_game_unsolved():
    assert daily.next_result(_row(4, "xxxx"), daily.MARK_SKIP) == {
        "attempts": 5, "marks": "xxxxs", "solved": 0, "finished": 1, "seconds_used": 16,
    }


def test_next_result_after_finishing_is_409():
    with pytest.raises(HTTPException) as exc:
        daily.next_result(_row(1, "o", finished=1), daily.MARK_WRONG)
    assert exc.value.status_code == 409


def test_share_text():
    assert daily.share_text(7, "xso", True, 4) == "🎵 Oído Musical #7 — 🟥⬛🟩 (4s)"
    assert daily.share_text(8, "xxxxx", False, 16) == "🎵 Oído Musical #8 — 🟥🟥🟥🟥🟥 (no la saqué)"


# ── Streaks ──

TODAY = date(2026, 12, 30)


def _days_ago(*offsets):
    return [TODAY - timedelta(days=n) for n in offsets]


@pytest.mark.parametrize("days, streak", [
    ([], 0),
    (_days_ago(0), 1),
    (_days_ago(0, 1, 2), 3),
    (_days_ago(1, 2), 2),           # not having played today yet doesn't break it
    (_days_ago(0, 2, 3), 1),        # a gap ends it
    (_days_ago(2, 3), 0),           # yesterday missed
    (_days_ago(0, 0, 1, 1), 2),     # repeated days count once
    (_days_ago(-1, 0), 1),          # a future day doesn't count
])
def test_streak_from_days(days, streak):
    assert daily.streak_from_days(days, TODAY) == streak


def test_play_streak_merges_game_days_and_daily_days():
    epoch_day = (TODAY - achievements.EPOCH).days
    # Games yesterday and three days ago, daily challenge two days ago: 3 in a row up to yesterday
    numbers = [epoch_day - 1, epoch_day - 3, None]
    assert achievements.streak_from_day_numbers(numbers, _days_ago(2), TODAY) == 3
    assert achievements.streak_from_day_numbers([], [], TODAY) == 0


# ── MP3 clips ──

def test_id3_size_and_strip():
    assert daily.id3_size(TAG) == len(TAG)
    assert daily.strip_id3(TAG + b"audio") == b"audio"
    assert daily.id3_size(b"no tag here") == 0
    assert daily.strip_id3(b"\xff\xfb") == b"\xff\xfb"
    # A footer flag adds 10 bytes
    footer = b"ID3\x04\x00\x10" + bytes([0, 0, 0, 5]) + b"xxxxx" + b"3DI" + b"\x00" * 7
    assert daily.id3_size(footer) == len(footer)


@pytest.mark.parametrize("seconds", [1, 2, 4, 8, 16])
def test_mp3_clip_cuts_at_frame_boundaries(seconds):
    clip = daily.mp3_clip(_frames(800), seconds)
    assert len(clip) == _frames_for(seconds) * FRAME_BYTES
    assert clip.startswith(FRAME_HEADER)


def test_mp3_clip_of_a_short_file_is_the_whole_file():
    assert daily.mp3_clip(_frames(10), 16) == _frames(10)


def test_mp3_clip_drops_a_leading_xing_frame():
    xing = FRAME_HEADER + b"Xing" + b"\x00" * (FRAME_BYTES - 8)
    clip = daily.mp3_clip(xing + _frames(100), 1)
    assert b"Xing" not in clip
    assert len(clip) == _frames_for(1) * FRAME_BYTES


def test_mp3_clip_without_frames_falls_back_to_a_byte_estimate():
    data = b"\x00" * 100000
    assert len(daily.mp3_clip(data, 2)) == 2 * daily._FALLBACK_BYTES_PER_SECOND


# ── Song of the day ──

def test_today_stores_the_song_and_hides_it_before_playing(client, make_user, deezer, db):
    user = make_user()
    r = client.get("/daily/today", headers=user["headers"])
    assert r.status_code == 200
    state = r.json()
    assert state == {
        "day": _today().isoformat(), "number": daily.challenge_number(_today()), "steps": [1, 2, 4, 8, 16],
        "attempts": 0, "marks": "", "unlockedSeconds": 1, "finished": False, "solved": False,
        "secondsUsed": None, "resultId": None, "posted": False,
    }
    db.execute("SELECT track_id FROM daily_songs WHERE day = %s", (_today(),))
    track_id = db.fetchone()["track_id"]
    assert track_id in (SONG["id"], OTHER["id"])
    for song in (SONG, OTHER):
        assert song["title"] not in r.text and song["cover"] not in r.text
    # Looking doesn't start the game
    assert _result(db, user) is None


def test_the_song_is_the_same_all_day_for_everyone(client, make_user, deezer, db):
    ana, beto = make_user(), make_user()
    _today_state(client, ana)
    db.execute("SELECT track_id FROM daily_songs WHERE day = %s", (_today(),))
    first = db.fetchone()["track_id"]

    deezer.chart = [dict(OTHER) if first == SONG["id"] else dict(SONG)]  # the chart changed
    _today_state(client, beto)
    db.execute("SELECT track_id FROM daily_songs")
    assert [r["track_id"] for r in db.fetchall()] == [first]


@pytest.fixture
def pick_first(monkeypatch):
    """The random pick takes the first candidate, so the chart order decides it."""
    monkeypatch.setattr(daily.secrets, "choice", lambda pool: pool[0])


def test_a_recent_days_song_is_not_picked_again(client, make_user, deezer, db, pick_first):
    # The chart is [SONG, OTHER]: OTHER is only picked if SONG is filtered out as recent
    _store_song(db, _today() - timedelta(days=daily.RECENT_DAYS), SONG)
    _today_state(client, make_user())
    db.execute("SELECT track_id FROM daily_songs WHERE day = %s", (_today(),))
    assert db.fetchone()["track_id"] == OTHER["id"]


def test_a_song_older_than_the_recent_window_can_come_back(client, make_user, deezer, db, pick_first):
    _store_song(db, _today() - timedelta(days=daily.RECENT_DAYS + 1), SONG)
    _today_state(client, make_user())
    db.execute("SELECT track_id FROM daily_songs WHERE day = %s", (_today(),))
    assert db.fetchone()["track_id"] == SONG["id"]


def test_no_chart_is_503(client, make_user, deezer, db):
    deezer.chart = []
    assert client.get("/daily/today", headers=make_user()["headers"]).status_code == 503
    db.execute("SELECT COUNT(*) AS n FROM daily_songs")
    assert db.fetchone()["n"] == 0


def test_daily_requires_login(client):
    assert client.get("/daily/today").status_code == 401
    assert client.post("/daily/skip", json={"day": "2026-12-30"}).status_code == 401
    assert client.get("/daily/streak").status_code == 401


# ── The clip ──

def test_audio_starts_the_game_and_serves_the_first_second(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    r = _audio(client, user)
    assert r.status_code == 200
    assert r.headers["content-type"] == "audio/mpeg"
    assert r.headers["cache-control"] == "no-store"
    assert r.content.startswith(FRAME_HEADER)  # no ID3 tag (it names the song)
    assert b"Bohemian" not in r.content
    assert len(r.content) == _frames_for(1) * FRAME_BYTES
    row = _result(db, user)
    assert (row["attempts"], row["finished"]) == (0, 0)
    assert deezer.downloads == [f"https://cdn.example/preview-{SONG['id']}.mp3"]


def test_each_miss_unlocks_a_longer_clip(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    for seconds in (2, 4, 8, 16):
        assert _skip(client, user).status_code == 200
        assert len(_audio(client, user).content) == _frames_for(seconds) * FRAME_BYTES
    # The preview was downloaded once
    assert len(deezer.downloads) == 1


def test_audio_after_finishing_is_the_whole_preview(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    _guess(client, user, SONG["id"])
    assert _audio(client, user).content == daily.strip_id3(PREVIEW)


def test_audio_for_another_day_is_409_and_starts_nothing(client, make_user, deezer, db):
    user = make_user()
    yesterday = (_today() - timedelta(days=1)).isoformat()
    assert _audio(client, user, day=yesterday).status_code == 409
    assert _result(db, user) is None


def test_audio_that_cannot_be_loaded_is_502(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    deezer.track_ok = False
    assert _audio(client, user).status_code == 502


def test_a_too_big_preview_is_502(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    deezer.preview = _frames(1) * (daily.PREVIEW_MAX_BYTES // FRAME_BYTES + 1)
    assert _audio(client, user).status_code == 502


# ── Answering ──

def test_right_first_answer_reveals_the_song(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    r = _guess(client, user, SONG["id"])
    assert r.status_code == 200
    body = r.json()
    assert body["correct"] is True
    assert body["guess"] == {"title": "Bohemian Rhapsody", "artist": "Queen"}
    assert (body["finished"], body["solved"], body["attempts"], body["marks"]) == (True, True, 1, "o")
    assert body["secondsUsed"] == 1 and body["unlockedSeconds"] is None
    assert body["song"] == {"title": SONG["title"], "artist": SONG["artist"], "album": SONG["album"], "cover": SONG["cover"]}
    assert body["share"] == daily.share_text(body["number"], "o", True, 1)
    row = _result(db, user)
    assert body["resultId"] == row["id"]
    assert (row["solved"], row["finished"], row["seconds_used"]) == (1, 1, 1)
    assert row["finished_at"] is not None


def test_another_release_of_the_song_is_right(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    assert _guess(client, user, 555).json()["correct"] is True


def test_wrong_answers_and_skips_unlock_more_and_keep_the_song_hidden(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    r = _guess(client, user, 999)
    body = r.json()
    assert body["correct"] is False and body["finished"] is False
    assert (body["attempts"], body["marks"], body["unlockedSeconds"]) == (1, "x", 2)
    assert "song" not in body and SONG["title"] not in r.text

    body = _skip(client, user).json()
    assert (body["attempts"], body["marks"], body["unlockedSeconds"]) == (2, "xs", 4)
    assert "song" not in body

    body = _guess(client, user, SONG["id"]).json()
    assert (body["solved"], body["marks"], body["secondsUsed"]) == (True, "xso", 4)


def test_five_misses_end_the_game_unsolved(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    for _ in range(4):
        _skip(client, user)
    body = _guess(client, user, 999).json()
    assert (body["finished"], body["solved"], body["marks"], body["secondsUsed"]) == (True, False, "ssssx", 16)
    assert body["song"]["title"] == SONG["title"]
    assert body["share"].endswith("(no la saqué)")


def test_cannot_play_twice_a_day(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    _guess(client, user, SONG["id"])
    assert _guess(client, user, SONG["id"]).status_code == 409
    assert _skip(client, user).status_code == 409
    row = _result(db, user)
    assert (row["attempts"], row["marks"]) == (1, "o")
    # Coming back shows the finished game, with the song
    state = _today_state(client, user)
    assert state["finished"] is True and state["song"]["title"] == SONG["title"]
    assert state["resultId"] == row["id"]


def test_answering_yesterdays_challenge_is_409(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    yesterday = (_today() - timedelta(days=1)).isoformat()
    assert _guess(client, user, SONG["id"], day=yesterday).status_code == 409
    assert _skip(client, user, day=yesterday).status_code == 409
    assert _result(db, user) is None


def test_an_answer_deezer_cannot_validate_is_502_and_not_counted(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    assert _guess(client, user, 123456).status_code == 502
    assert _result(db, user) is None


def test_each_player_has_their_own_game(client, make_user, deezer, db):
    ana, beto = make_user(), make_user()
    _store_song(db, _today())
    _guess(client, ana, SONG["id"])
    state = _today_state(client, beto)
    assert state["attempts"] == 0 and state["finished"] is False and "song" not in state


def test_finishing_a_seventh_day_in_a_row_unlocks_the_streak(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    for n in range(1, 7):
        _store_result(db, user, _today() - timedelta(days=n))
    body = _guess(client, user, SONG["id"]).json()
    assert [a["code"] for a in body["achievements"]] == ["streak_7"]


# ── Ranking and streak ──

def test_ranking_is_me_and_friends_solved_first_then_fastest(client, make_user, befriend, deezer, db):
    me, fast, slow, missed, playing, stranger = (make_user(n) for n in ("me", "fast", "slow", "missed", "playing", "stranger"))
    for friend in (fast, slow, missed, playing):
        befriend(me, friend)
    today = _today()
    _store_result(db, me, today, marks="xxo", seconds=4)
    _store_result(db, fast, today, marks="o", seconds=1)
    _store_result(db, slow, today, marks="xxxo", seconds=8)
    _store_result(db, missed, today, marks="xxxxx", solved=0, seconds=16)
    _store_result(db, playing, today, marks="x", solved=0, finished=0)
    _store_result(db, stranger, today, marks="o", seconds=1)
    _store_result(db, fast, today - timedelta(days=1), marks="o", seconds=1)

    ranking = client.get("/daily/ranking", headers=me["headers"]).json()["ranking"]
    assert [(r["user"]["username"], r["solved"], r["secondsUsed"], r["isMe"]) for r in ranking] == [
        ("fast", True, 1, False), ("me", True, 4, True), ("slow", True, 8, False), ("missed", False, 16, False),
    ]
    assert ranking[0]["marks"] == "o" and ranking[0]["attempts"] == 1


def test_streak_counts_consecutive_days_up_to_yesterday(client, make_user, db):
    user = make_user()
    for n in (1, 2, 3, 5):
        _store_result(db, user, _today() - timedelta(days=n))
    assert client.get("/daily/streak", headers=user["headers"]).json() == {"streak": 3}


def test_streak_counts_today_once_played(client, make_user, db):
    user = make_user()
    _store_result(db, user, _today())
    _store_result(db, user, _today() - timedelta(days=1))
    assert client.get("/daily/streak", headers=user["headers"]).json() == {"streak": 2}


def test_streak_is_broken_by_a_missed_day(client, make_user, db):
    user = make_user()
    _store_result(db, user, _today() - timedelta(days=2))
    assert client.get("/daily/streak", headers=user["headers"]).json() == {"streak": 0}


def test_profile_shows_the_daily_streak(client, make_user, befriend, db):
    ana, beto = make_user(), make_user()
    befriend(ana, beto)
    _store_result(db, beto, _today())
    r = client.get(f"/social/users/{beto['id']}", headers=ana["headers"])
    assert r.status_code == 200, r.text
    assert r.json()["dailyStreak"] == 1


# ── "daily" post ──

def _post(client, user, result_id):
    return client.post("/posts", json={"type": "daily", "resultId": result_id}, headers=user["headers"])


def _feed_post(client, user):
    [post] = client.get("/posts/feed", headers=user["headers"]).json()["posts"]
    return post


def test_post_a_finished_result_once(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    result_id = _guess(client, user, SONG["id"]).json()["resultId"]

    r = _post(client, user, result_id)
    assert r.status_code == 200
    payload = r.json()["payload"]
    assert {k: payload[k] for k in ("resultId", "day", "number", "solved", "secondsUsed", "attempts", "marks")} == {
        "resultId": result_id, "day": _today().isoformat(), "number": daily.challenge_number(_today()),
        "solved": True, "secondsUsed": 1, "attempts": 1, "marks": "o",
    }
    # The author already played: they see the song
    assert payload["song"]["title"] == SONG["title"]
    # It's stored without the song
    db.execute("SELECT payload FROM posts")
    assert SONG["title"] not in db.fetchone()["payload"]
    assert _today_state(client, user)["posted"] is True
    assert _post(client, user, result_id).status_code == 400


def test_an_unfinished_result_cannot_be_posted(client, make_user, deezer, db):
    user = make_user()
    _store_song(db, _today())
    _skip(client, user)
    assert _post(client, user, _result(db, user)["id"]).status_code == 400
    assert _post(client, user, None).status_code == 400


def test_someone_elses_result_cannot_be_posted(client, make_user, db):
    ana, beto = make_user(), make_user()
    result_id = _store_result(db, beto, _today())
    assert _post(client, ana, result_id).status_code == 400


def test_only_today_or_yesterday_can_be_posted(client, make_user, db):
    user = make_user()
    yesterday = _store_result(db, user, _today() - timedelta(days=1))
    older = _store_result(db, user, _today() - timedelta(days=2))
    assert _post(client, user, older).status_code == 400
    assert _post(client, user, yesterday).status_code == 200


def test_a_friend_sees_the_song_only_after_playing(client, make_user, befriend, deezer, db):
    author, friend = make_user(), make_user()
    befriend(author, friend)
    _store_song(db, _today())
    _post(client, author, _guess(client, author, SONG["id"]).json()["resultId"])

    post = _feed_post(client, friend)
    assert post["type"] == "daily" and "song" not in post["payload"]

    _guess(client, friend, 999)  # playing but not finished yet
    assert "song" not in _feed_post(client, friend)["payload"]

    _guess(client, friend, SONG["id"])
    assert _feed_post(client, friend)["payload"]["song"]["title"] == SONG["title"]


def test_the_song_of_a_past_day_is_shown_to_everyone(client, make_user, befriend, db):
    author, friend = make_user(), make_user()
    befriend(author, friend)
    yesterday = _today() - timedelta(days=1)
    _store_song(db, yesterday)
    _post(client, author, _store_result(db, author, yesterday))
    assert _feed_post(client, friend)["payload"]["song"]["title"] == SONG["title"]


def test_attach_daily_songs_only_adds_the_song_to_daily_posts(db, make_user):
    viewer = make_user()
    yesterday = (_today() - timedelta(days=1)).isoformat()
    _store_song(db, _today() - timedelta(days=1))
    game_post = {"type": "game", "payload": {"score": 3, "day": yesterday}}
    daily_post = {"type": "daily", "payload": {"day": yesterday}}
    no_day = {"type": "daily", "payload": {}}
    daily.attach_daily_songs(db, [game_post, daily_post, no_day], viewer["id"])
    assert game_post["payload"] == {"score": 3, "day": yesterday}
    assert no_day["payload"] == {}
    assert daily_post["payload"]["song"]["title"] == SONG["title"]
