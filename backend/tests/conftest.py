"""Shared fixtures for the backend tests.

The tests run against a real MySQL server (the code uses MySQL-specific SQL), in a
dedicated database whose name must end in "_test": it is created if missing, its
schema comes from database.init_db(), and every table is emptied before each test.

Configuration comes only from the environment (DB_HOST, DB_PORT, DB_USER,
DB_PASSWORD, DB_NAME): backend/.env is never read, so a local .env that points to
a real database can't leak into the tests. No test reaches the network: sockets may
only connect to the database host, and the Deezer / ACRCloud / Google calls are
replaced by fakes in the tests that need them.
"""

import os
import socket
import sys
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

# ── Environment, before any app module is imported ──

TEST_ENV_DEFAULTS = {
    "DB_HOST": "127.0.0.1",
    "DB_PORT": "3306",
    "DB_USER": "root",
    "DB_PASSWORD": "",
    "DB_NAME": "oido_test",
    "DB_SSL": "false",
    "JWT_SECRET": "test-only-jwt-secret-not-used-anywhere-else-0123456789",
    "GOOGLE_CLIENT_ID": "test-google-client-id",
    "ADMIN_EMAILS": "",
    "FRONTEND_URL": "http://localhost:5173",
    "LOG_LEVEL": "WARNING",
}
for key, value in TEST_ENV_DEFAULTS.items():
    os.environ.setdefault(key, value)

# Never use real third-party credentials, even if they are exported in the shell.
os.environ["ACR_ACCESS_KEY"] = ""
os.environ["ACR_ACCESS_SECRET"] = ""
os.environ["ANTHROPIC_API_KEY"] = ""
os.environ["MODERATION_PROVIDER"] = "wordlist"

DB_NAME = os.environ["DB_NAME"]
if not DB_NAME.endswith("_test"):
    raise pytest.UsageError(
        f"Refusing to run the tests against DB_NAME={DB_NAME!r}: the test database name must end in '_test' "
        "(every table is emptied before each test)."
    )

# The app modules call load_dotenv() at import time; make it a no-op so backend/.env is ignored.
import dotenv  # noqa: E402

dotenv.load_dotenv = lambda *args, **kwargs: False

# ── No network: sockets may only connect to the database ──

_DB_HOST = os.environ["DB_HOST"]
_ALLOWED_HOSTS = {"127.0.0.1", "::1", "localhost", _DB_HOST}
_real_connect = socket.socket.connect


def _guarded_connect(self, address):
    if self.family in (socket.AF_INET, socket.AF_INET6):
        host = address[0]
        if host not in _ALLOWED_HOSTS:
            raise RuntimeError(f"Network access is blocked in tests (tried to connect to {address!r})")
    return _real_connect(self, address)


socket.socket.connect = _guarded_connect

# ── Test database ──

import mysql.connector  # noqa: E402


def _raw_connection(database: str | None = None):
    return mysql.connector.connect(
        host=_DB_HOST,
        port=int(os.environ["DB_PORT"]),
        user=os.environ["DB_USER"],
        password=os.environ["DB_PASSWORD"],
        database=database,
    )


def _create_test_database():
    conn = _raw_connection()
    try:
        cursor = conn.cursor()
        cursor.execute(f"CREATE DATABASE IF NOT EXISTS `{DB_NAME}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci")
        cursor.close()
    finally:
        conn.close()


# database.py opens its connection pool at import time, so the database must exist first.
_create_test_database()

import database  # noqa: E402

database.init_db()


def _table_names(cursor) -> list[str]:
    cursor.execute(
        "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = %s AND TABLE_TYPE = 'BASE TABLE'",
        (DB_NAME,),
    )
    return [row[0] for row in cursor.fetchall()]


@pytest.fixture(autouse=True)
def clean_db():
    """Empty every table before each test (DELETE is much faster than TRUNCATE on small tables)."""
    conn = _raw_connection(DB_NAME)
    try:
        cursor = conn.cursor()
        cursor.execute("SET FOREIGN_KEY_CHECKS = 0")
        for table in _table_names(cursor):
            cursor.execute(f"DELETE FROM `{table}`")
        cursor.execute("SET FOREIGN_KEY_CHECKS = 1")
        conn.commit()
        cursor.close()
    finally:
        conn.close()
    yield


@pytest.fixture
def db():
    """A dictionary cursor on the test database, for arranging and checking rows."""
    conn = _raw_connection(DB_NAME)
    conn.autocommit = True
    cursor = conn.cursor(dictionary=True)
    try:
        yield cursor
    finally:
        cursor.close()
        conn.close()


# ── App ──

import main  # noqa: E402
import game  # noqa: E402
import auth  # noqa: E402

from fastapi.testclient import TestClient  # noqa: E402


@pytest.fixture(scope="session")
def client():
    # The context manager runs the lifespan, so init_db() also runs on an existing schema (idempotent migrations).
    with TestClient(main.app) as c:
        yield c


@pytest.fixture(autouse=True)
def reset_game_state():
    """game.py keeps rooms, solo sessions and Deezer caches in memory: start each test empty."""
    def clear():
        game.rooms.clear()
        game._sessions.clear()
        game._solo_runs.clear()
        game._chart_cache.clear()
        game._genre_cache.update({"data": None, "fetched_at": 0})
        game._track_cache.clear()
        game._artist_cache.clear()
        game._year_cache.clear()
        game._intro_clips.clear()
        game._intro_clip_keys.clear()

    clear()
    yield
    clear()


@pytest.fixture
def make_user(db):
    """Insert a user and return {id, username, email, role, token, headers}."""
    counter = {"n": 0}

    def _make(username: str | None = None, role: str = "user", email: str | None = None, google_id: str | None = None):
        counter["n"] += 1
        username = username or f"user{counter['n']}"
        email = email or f"{username}@example.com"
        db.execute(
            "INSERT INTO users (username, email, role, google_id) VALUES (%s, %s, %s, %s)",
            (username, email, role, google_id),
        )
        user_id = db.lastrowid
        token = auth.create_token(user_id, username, role)
        return {
            "id": user_id,
            "username": username,
            "email": email,
            "role": role,
            "token": token,
            "headers": {"Authorization": f"Bearer {token}"},
        }

    return _make


@pytest.fixture
def befriend(db):
    """Make two users accepted friends directly in the database. Returns the friendship id."""
    def _befriend(a: dict, b: dict) -> int:
        db.execute(
            "INSERT INTO friendships (sender_id, receiver_id, status) VALUES (%s, %s, 'accepted')",
            (a["id"], b["id"]),
        )
        return db.lastrowid

    return _befriend
