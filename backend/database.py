import os
import logging

from mysql.connector import pooling, errors as mysql_errors
from dotenv import load_dotenv

load_dotenv()

db_config = {
    "pool_name": "oido_pool",
    "pool_size": 5,
    "host": os.getenv("DB_HOST", "localhost"),
    "port": int(os.getenv("DB_PORT", "3306")),
    "user": os.getenv("DB_USER", "root"),
    "password": os.getenv("DB_PASSWORD", ""),
    "database": os.getenv("DB_NAME", "oido_musical"),
}

# Enable SSL for cloud databases (TiDB Serverless, etc.)
if os.getenv("DB_SSL", "").lower() in ("true", "1", "yes"):
    import certifi
    db_config["use_pure"] = True
    db_config["ssl_ca"] = certifi.where()
    db_config["ssl_verify_cert"] = True
    db_config["ssl_verify_identity"] = True

logger = logging.getLogger("oido.database")

# MySQL error 1060: "Duplicate column name" (the migration already ran).
ER_DUP_FIELDNAME = 1060

pool = pooling.MySQLConnectionPool(**db_config)


def get_connection():
    return pool.get_connection()


def _add_column(conn, cursor, table: str, column: str, definition: str) -> bool:
    """ALTER TABLE ... ADD COLUMN unless the column already exists. Returns True if it was added."""
    try:
        # TiDB rejects some ADD COLUMN definitions (e.g. UNIQUE) before checking for 1060,
        # so look the column up first.
        cursor.execute(
            "SELECT COUNT(*) FROM information_schema.COLUMNS"
            " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = %s AND COLUMN_NAME = %s",
            (table, column),
        )
        if cursor.fetchone()[0]:
            return False
        cursor.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
        conn.commit()
        logger.info("Migration: added column %s.%s", table, column)
        return True
    except mysql_errors.Error as e:
        if e.errno == ER_DUP_FIELDNAME:
            return False
        logger.exception("Migration failed: add column %s.%s", table, column)
        raise


def _widen_varchar(conn, cursor, table: str, column: str, length: int, constraints: str) -> bool:
    """ALTER TABLE ... MODIFY COLUMN to VARCHAR(length) when the column is shorter. Returns True if it changed.

    Checking information_schema first keeps the migration a no-op on every later start.
    Widening a VARCHAR keeps its indexes, in MySQL and in TiDB. The current character set
    and collation are restated: MODIFY would otherwise reset them to the table default,
    and TiDB rejects that collation change.
    """
    try:
        cursor.execute(
            "SELECT CHARACTER_MAXIMUM_LENGTH, CHARACTER_SET_NAME, COLLATION_NAME FROM information_schema.COLUMNS"
            " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = %s AND COLUMN_NAME = %s",
            (table, column),
        )
        row = cursor.fetchone()
        if not row or row[0] is None or row[0] >= length:
            return False
        _, charset, collation = row
        definition = f"VARCHAR({length})"
        if charset:
            definition += f" CHARACTER SET {charset}"
        if collation:
            definition += f" COLLATE {collation}"
        definition += f" {constraints}"
        cursor.execute(f"ALTER TABLE {table} MODIFY COLUMN {column} {definition}")
        conn.commit()
        logger.info("Migration: widened %s.%s to %s", table, column, definition)
        return True
    except mysql_errors.Error:
        logger.exception("Migration failed: widen column %s.%s", table, column)
        raise


def init_db():
    conn = get_connection()
    cursor = conn.cursor()
    try:
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS users (
                id INT AUTO_INCREMENT PRIMARY KEY,
                username VARCHAR(50) UNIQUE NOT NULL,
                email VARCHAR(255) UNIQUE NOT NULL,
                password_hash VARCHAR(255) DEFAULT NULL,
                google_id VARCHAR(255) UNIQUE,
                role VARCHAR(20) NOT NULL DEFAULT 'user',
                avatar VARCHAR(20) NOT NULL DEFAULT 'default',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        """)
        # Add columns / migrate if table already exists
        for col, definition in [
            ("role", "VARCHAR(20) NOT NULL DEFAULT 'user'"),
            ("avatar", "VARCHAR(20) NOT NULL DEFAULT 'default'"),
        ]:
            _add_column(conn, cursor, "users", col, definition)
        # Emails can be up to 254 characters (RFC 5321); the column used to be VARCHAR(100) (#32).
        _widen_varchar(conn, cursor, "users", "email", 255, "NOT NULL")
        # Animal avatars were retired (#64): move those users to the default avatar.
        cursor.execute(
            "UPDATE users SET avatar = 'default' WHERE avatar IN "
            "('cat', 'dog', 'fox', 'panda', 'owl', 'rabbit', 'bear', 'koala', 'penguin')"
        )
        conn.commit()
        if _add_column(conn, cursor, "users", "google_id", "VARCHAR(255)"):
            cursor.execute("CREATE UNIQUE INDEX google_id ON users (google_id)")
            conn.commit()
        # Make password_hash nullable for existing tables
        try:
            cursor.execute("ALTER TABLE users MODIFY COLUMN password_hash VARCHAR(255) DEFAULT NULL")
            conn.commit()
        except mysql_errors.Error:
            logger.warning("Migration: could not make users.password_hash nullable", exc_info=True)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS search_history (
                id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NOT NULL,
                title VARCHAR(255) NOT NULL,
                artist VARCHAR(255) NOT NULL,
                album VARCHAR(255) DEFAULT '',
                spotify_url VARCHAR(500) DEFAULT '',
                youtube_url VARCHAR(500) DEFAULT '',
                hidden TINYINT(1) NOT NULL DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                UNIQUE KEY unique_user_song (user_id, title, artist)
            )
        """)
        # Add hidden column if table already exists without it
        _add_column(conn, cursor, "search_history", "hidden", "TINYINT(1) NOT NULL DEFAULT 0")
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS search_log (
                id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NOT NULL,
                title VARCHAR(255) NOT NULL,
                artist VARCHAR(255) NOT NULL,
                album VARCHAR(255) DEFAULT '',
                spotify_url VARCHAR(500) DEFAULT '',
                youtube_url VARCHAR(500) DEFAULT '',
                score FLOAT DEFAULT 0,
                search_id VARCHAR(32) DEFAULT NULL,
                match_rank TINYINT DEFAULT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                INDEX idx_search_log_rank_created (match_rank, created_at)
            )
        """)
        # One /recognize call writes one row per candidate: search_id groups them and
        # match_rank orders them by score (0 = best match), for the top songs of the day.
        # Older rows keep NULL and are left out of the top.
        _add_column(conn, cursor, "search_log", "search_id", "VARCHAR(32) DEFAULT NULL")
        if _add_column(conn, cursor, "search_log", "match_rank", "TINYINT DEFAULT NULL"):
            cursor.execute("CREATE INDEX idx_search_log_rank_created ON search_log (match_rank, created_at)")
            conn.commit()
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS friendships (
                id INT AUTO_INCREMENT PRIMARY KEY,
                sender_id INT NOT NULL,
                receiver_id INT NOT NULL,
                status ENUM('pending', 'accepted') NOT NULL DEFAULT 'pending',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE,
                FOREIGN KEY (receiver_id) REFERENCES users(id) ON DELETE CASCADE,
                UNIQUE KEY unique_friendship (sender_id, receiver_id)
            )
        """)
        # Optional profile extras (one row per user, created on first save). Kept out of
        # `users` so existing databases only need a CREATE TABLE, not an ALTER.
        # The favorites are JSON arrays of {id, name/title, ...} copied from Deezer.
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS user_profiles (
                user_id INT PRIMARY KEY,
                bio VARCHAR(160) DEFAULT NULL,
                favorite_genres JSON DEFAULT NULL,
                favorite_songs JSON DEFAULT NULL,
                favorite_artists JSON DEFAULT NULL,
                spotify_url VARCHAR(255) DEFAULT NULL,
                youtube_music_url VARCHAR(255) DEFAULT NULL,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            )
        """)
        # Posts in the friends feed. `type` is 'song' (or 'game', #54); `payload` holds the
        # song or game data as JSON (see posts.py). New table, so CREATE TABLE is enough.
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS posts (
                id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NOT NULL,
                type VARCHAR(10) NOT NULL,
                payload JSON NOT NULL,
                comment VARCHAR(280) DEFAULT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                INDEX idx_posts_user_created (user_id, created_at),
                INDEX idx_posts_created (created_at)
            )
        """)
        # Friends' comments on posts (moderated, see post_comments.py).
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS post_comments (
                id INT AUTO_INCREMENT PRIMARY KEY,
                post_id INT NOT NULL,
                user_id INT NOT NULL,
                body VARCHAR(300) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                INDEX idx_post_comments_post (post_id, created_at)
            )
        """)
        # Reports on posts and comments (target_type + target_id, no FK: two target tables).
        # status: 'pending' until an admin dismisses them; deleting the content deletes them.
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS reports (
                id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NOT NULL,
                target_type VARCHAR(10) NOT NULL,
                target_id INT NOT NULL,
                reason VARCHAR(20) NOT NULL,
                status VARCHAR(10) NOT NULL DEFAULT 'pending',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                UNIQUE KEY unique_report (user_id, target_type, target_id),
                INDEX idx_reports_target (target_type, target_id, status)
            )
        """)
        # One reaction per user per post (heart, fire, laugh, note; see posts.REACTIONS).
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS post_reactions (
                post_id INT NOT NULL,
                user_id INT NOT NULL,
                reaction VARCHAR(10) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (post_id, user_id),
                FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            )
        """)
        # How each player did in a finished game, recorded by the server (see game.py), so
        # a "game" post (#54) can't show a made-up result. One row per player per game:
        # solo (score = songs guessed, best_streak) or a room (score = points, place among
        # `players`). `game_key` groups the rows of one room game. `posted` marks a row that
        # was already published, so each result is posted at most once.
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS game_results (
                id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NOT NULL,
                mode VARCHAR(10) NOT NULL,
                variant VARCHAR(16) NOT NULL DEFAULT 'normal',
                game_key VARCHAR(32) DEFAULT NULL,
                score INT NOT NULL DEFAULT 0,
                rounds INT NOT NULL DEFAULT 0,
                place INT DEFAULT NULL,
                players INT NOT NULL DEFAULT 1,
                best_streak INT DEFAULT NULL,
                league_score INT DEFAULT NULL,
                posted TINYINT(1) NOT NULL DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                INDEX idx_game_results_user_created (user_id, created_at),
                INDEX idx_game_results_game (game_key)
            )
        """)
        # Each right answer in a game (#84), for the achievements (see achievements.py):
        # how it was answered (typed / hum), the Deezer track, the genre the player picked
        # for that round (NULL for "all genres" and post songs) and the seconds since the
        # song started (NULL for songs whose answer was known: a post's song, a challenge).
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS game_hits (
                id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NOT NULL,
                mode VARCHAR(10) NOT NULL,
                method VARCHAR(5) NOT NULL,
                track_id BIGINT DEFAULT NULL,
                genre_id INT DEFAULT NULL,
                genre VARCHAR(50) DEFAULT NULL,
                seconds FLOAT DEFAULT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                INDEX idx_game_hits_user_genre (user_id, genre_id)
            )
        """)
        # Unlocked achievements (#84), one per user and code; `label` is a genre's name
        # for genre_<id>, `posted` marks one already published to the feed.
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS user_achievements (
                id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NOT NULL,
                code VARCHAR(30) NOT NULL,
                label VARCHAR(50) DEFAULT NULL,
                posted TINYINT(1) NOT NULL DEFAULT 0,
                unlocked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                UNIQUE KEY unique_user_achievement (user_id, code)
            )
        """)
        # Solo hits that count for the league (#85): rounds of a post's song (#58) don't,
        # since the song is known in advance. NULL in rows saved before it existed.
        _add_column(conn, cursor, "game_results", "league_score", "INT DEFAULT NULL")
        # Game variant (#80): normal, intro, artist, decade or sudden_death (rooms only)
        _add_column(conn, cursor, "game_results", "variant", "VARCHAR(16) NOT NULL DEFAULT 'normal'")
        # The navbar bell (#82): see notifications.py for the types and their payloads.
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS notifications (
                id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NOT NULL,
                type VARCHAR(20) NOT NULL,
                payload JSON NOT NULL,
                read_at TIMESTAMP NULL DEFAULT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                INDEX idx_notifications_user_id (user_id, id),
                INDEX idx_notifications_user_unread (user_id, read_at)
            )
        """)
        # Decisions of the claude moderation provider (see moderation.py), for the admin
        # panel to review false positives. decision: ok, blocked, unchecked (Claude failed
        # and the text went through) or rejected (Claude failed, fail-closed). text_excerpt
        # is NULL for "ok"; rows older than 30 days are purged (moderation.LOG_RETENTION_DAYS).
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS moderation_log (
                id INT AUTO_INCREMENT PRIMARY KEY,
                field VARCHAR(20) NOT NULL,
                text_hash CHAR(64) NOT NULL,
                text_excerpt VARCHAR(200) DEFAULT NULL,
                category VARCHAR(20) DEFAULT NULL,
                decision VARCHAR(10) NOT NULL,
                provider VARCHAR(20) NOT NULL,
                latency_ms INT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_moderation_log_created (created_at)
            )
        """)
        # Desafío del día (#78): the song of each day (Argentina time), stored the first
        # time it's asked for, and each player's game of that day (one per user per day).
        # marks: one letter per answer, x = wrong, s = skipped, o = right (see daily.py).
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS daily_songs (
                day DATE PRIMARY KEY,
                track_id BIGINT NOT NULL,
                title VARCHAR(255) NOT NULL,
                artist VARCHAR(255) NOT NULL,
                album VARCHAR(255) NOT NULL DEFAULT '',
                cover VARCHAR(500) NOT NULL DEFAULT '',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS daily_results (
                id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NOT NULL,
                day DATE NOT NULL,
                attempts TINYINT NOT NULL DEFAULT 0,
                marks VARCHAR(5) NOT NULL DEFAULT '',
                solved TINYINT(1) NOT NULL DEFAULT 0,
                finished TINYINT(1) NOT NULL DEFAULT 0,
                seconds_used TINYINT DEFAULT NULL,
                posted TINYINT(1) NOT NULL DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                finished_at TIMESTAMP NULL DEFAULT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                UNIQUE KEY unique_user_day (user_id, day),
                INDEX idx_daily_results_day (day, finished)
            )
        """)
        # Liga semanal (#85, see league.py): the weeks already closed (one row each, so
        # only one request closes a week) and who won each one (the weekly badge).
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS league_weeks (
                week_start DATE PRIMARY KEY,
                closed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS league_wins (
                user_id INT NOT NULL,
                week_start DATE NOT NULL,
                points INT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (user_id, week_start),
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                INDEX idx_league_wins_week (week_start)
            )
        """)
        # Torneos entre amigos (#81, see tournaments.py). tournaments.status: pending |
        # active | finished | cancelled; champion_id is the 🏆 on the profile, `posted`
        # marks it published. tournament_players.status: invited | accepted | declined;
        # `seed` is set at the start. tournament_matches: one per bracket slot (round_no
        # from 1, slot from 0), status waiting | ready | done; reason: played | coin |
        # forfeit | deadline; room_id is the match's in-memory room; player*_seen marks who
        # opened it (for the deadline).
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS tournaments (
                id INT AUTO_INCREMENT PRIMARY KEY,
                creator_id INT NOT NULL,
                size TINYINT NOT NULL,
                status VARCHAR(10) NOT NULL DEFAULT 'pending',
                champion_id INT DEFAULT NULL,
                posted TINYINT(1) NOT NULL DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                started_at TIMESTAMP NULL DEFAULT NULL,
                finished_at TIMESTAMP NULL DEFAULT NULL,
                FOREIGN KEY (creator_id) REFERENCES users(id) ON DELETE CASCADE,
                FOREIGN KEY (champion_id) REFERENCES users(id) ON DELETE SET NULL,
                INDEX idx_tournaments_champion (champion_id)
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS tournament_players (
                tournament_id INT NOT NULL,
                user_id INT NOT NULL,
                status VARCHAR(10) NOT NULL DEFAULT 'invited',
                seed TINYINT DEFAULT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (tournament_id, user_id),
                FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
                INDEX idx_tournament_players_user (user_id)
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS tournament_matches (
                id INT AUTO_INCREMENT PRIMARY KEY,
                tournament_id INT NOT NULL,
                round_no TINYINT NOT NULL,
                slot TINYINT NOT NULL,
                player1_id INT DEFAULT NULL,
                player2_id INT DEFAULT NULL,
                winner_id INT DEFAULT NULL,
                status VARCHAR(10) NOT NULL DEFAULT 'waiting',
                reason VARCHAR(10) DEFAULT NULL,
                room_id VARCHAR(16) DEFAULT NULL,
                player1_seen TINYINT(1) NOT NULL DEFAULT 0,
                player2_seen TINYINT(1) NOT NULL DEFAULT 0,
                deadline_at TIMESTAMP NULL DEFAULT NULL,
                finished_at TIMESTAMP NULL DEFAULT NULL,
                FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE,
                FOREIGN KEY (player1_id) REFERENCES users(id) ON DELETE SET NULL,
                FOREIGN KEY (player2_id) REFERENCES users(id) ON DELETE SET NULL,
                FOREIGN KEY (winner_id) REFERENCES users(id) ON DELETE SET NULL,
                UNIQUE KEY unique_tournament_slot (tournament_id, round_no, slot),
                INDEX idx_tournament_matches_status (status, deadline_at)
            )
        """)
        # ACRCloud calls per user per Argentine hour (see recognition.py), for the usage
        # limits and the admin panel. `day` leads the key so a whole day sums from it.
        # No FK: a deleted user's calls still count toward the app's daily limit.
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS recognition_usage (
                day DATE NOT NULL,
                user_id INT NOT NULL,
                hour TINYINT NOT NULL,
                count INT NOT NULL DEFAULT 0,
                PRIMARY KEY (day, user_id, hour)
            )
        """)
        conn.commit()
        cursor.close()
    finally:
        conn.close()
