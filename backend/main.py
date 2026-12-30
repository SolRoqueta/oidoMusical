import os
import re
import time
import uuid
import logging
from contextlib import asynccontextmanager

from dotenv import load_dotenv

# Load .env once, before importing modules that read env vars at import time.
# Real environment variables (e.g. Render) take precedence over .env.
load_dotenv()

from fastapi import FastAPI, UploadFile, File, HTTPException, Depends, Request  # noqa: E402  (imports after load_dotenv/setup_logging on purpose)
from fastapi.middleware.cors import CORSMiddleware

from logging_config import setup_logging, request_id_var

setup_logging()
logger = logging.getLogger("oido.main")

from database import init_db, get_connection
from auth import router as auth_router, get_current_user
from history import router as history_router
from admin import router as admin_router
from game import router as game_router
from social import router as social_router
import recognition
from profile_extras import router as profile_router
from posts import router as posts_router
from top_songs import router as top_songs_router
from daily import router as daily_router
from post_comments import router as post_comments_router
from reports import router as reports_router, admin_router as admin_reports_router
from notifications import router as notifications_router
import achievements
from league import router as league_router
from tournaments import router as tournaments_router
from stats import router as stats_router

@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    yield


app = FastAPI(title="OidoMusical API", lifespan=lifespan)

FRONTEND_URL = os.getenv("FRONTEND_URL", "http://localhost:5173")
allowed_origins = [origin.strip() for origin in FRONTEND_URL.split(",")]

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Request-ID"],
)

_REQUEST_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")

@app.middleware("http")
async def request_context(request: Request, call_next):
    request_id = request.headers.get("X-Request-ID", "")
    if not _REQUEST_ID_RE.fullmatch(request_id):
        request_id = uuid.uuid4().hex[:12]
    token = request_id_var.set(request_id)
    start = time.perf_counter()
    try:
        response = await call_next(request)
    except Exception:
        duration_ms = (time.perf_counter() - start) * 1000
        logger.exception("%s %s -> 500 (%.0f ms)", request.method, request.url.path, duration_ms)
        raise
    else:
        duration_ms = (time.perf_counter() - start) * 1000
        logger.info("%s %s -> %s (%.0f ms)", request.method, request.url.path, response.status_code, duration_ms)
        response.headers["X-Request-ID"] = request_id
        return response
    finally:
        request_id_var.reset(token)


app.include_router(auth_router)
app.include_router(history_router)
app.include_router(admin_router)
app.include_router(game_router)
app.include_router(social_router)
app.include_router(profile_router)
app.include_router(posts_router)
app.include_router(top_songs_router)
app.include_router(daily_router)
app.include_router(post_comments_router)
app.include_router(reports_router)
app.include_router(admin_reports_router)
app.include_router(notifications_router)
app.include_router(achievements.router)
app.include_router(league_router)
app.include_router(tournaments_router)
app.include_router(stats_router)


MAX_AUDIO_BYTES = 5 * 1024 * 1024  # 5 MB


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/recognize")
async def recognize_audio(audio: UploadFile = File(...), user: dict = Depends(get_current_user)):
    if not recognition.is_configured():
        logger.error("ACR_ACCESS_KEY / ACR_ACCESS_SECRET are not configured")
        raise HTTPException(status_code=503, detail="El reconocimiento de canciones no está configurado en el servidor")

    # Read at most one byte past the limit so an oversized upload is not loaded entirely.
    content = await audio.read(MAX_AUDIO_BYTES + 1)
    if len(content) > MAX_AUDIO_BYTES:
        raise HTTPException(status_code=413, detail="El archivo de audio es demasiado grande (máximo 5 MB)")
    if len(content) == 0:
        raise HTTPException(status_code=400, detail="El archivo de audio está vacío")

    content_type = audio.content_type or "application/octet-stream"
    logger.debug("Audio received: %d bytes, content_type=%s, filename=%s", len(content), content_type, audio.filename)

    try:
        songs = await recognition.identify(content, audio.filename or "audio", content_type, user["id"])
    except recognition.RecognitionNotConfigured:
        raise HTTPException(status_code=503, detail="El reconocimiento de canciones no está configurado en el servidor")
    except recognition.AudioSilent:
        raise HTTPException(status_code=400, detail=recognition.SILENT_MESSAGE)
    except recognition.AudioTooShort:
        raise HTTPException(status_code=400, detail=recognition.TOO_SHORT_MESSAGE)
    except recognition.RecognitionLimitReached as e:
        raise HTTPException(status_code=429, detail=str(e))
    except recognition.RecognitionError as e:
        raise HTTPException(status_code=500, detail=f"Error al contactar ACRCloud: {str(e)}")

    if not songs:
        return {
            "found": False,
            "message": "No se encontraron coincidencias",
            "songs": [],
        }

    # Log the kept results to search_log (matches below the min score are not logged)
    logged = False
    conn = None
    try:
        conn = get_connection()
        cursor = conn.cursor()
        # search_id groups the rows of this search; match_rank 0 is its best match.
        search_id = uuid.uuid4().hex
        by_score = sorted(range(len(songs)), key=lambda i: songs[i]["score"], reverse=True)
        rank = {i: r for r, i in enumerate(by_score)}
        for i, s in enumerate(songs):
            cursor.execute(
                "INSERT INTO search_log (user_id, title, artist, album, spotify_url, youtube_url, score, search_id, match_rank) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
                (user["id"], s["title"], s["artist"], s["album"], s["spotifyUrl"], s["youtubeUrl"], s["score"],
                 search_id, min(rank[i], 127)),
            )
        conn.commit()
        cursor.close()
        logged = True
    except Exception:
        logger.exception("search_log insert failed for user_id=%s", user["id"])
    finally:
        if conn is not None:
            conn.close()

    # A humming match (scores up to 1) may complete the "Afinado" achievement.
    hummed = max(s["score"] for s in songs) <= achievements.HUMMING_MAX_SCORE
    unlocked = await achievements.check_safely(user["id"]) if logged and hummed else []
    return {
        "found": True,
        "message": f"Se encontraron {len(songs)} resultado(s)",
        "songs": songs,
        "achievements": unlocked,
    }
