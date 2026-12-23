import logging
import os
import sys
from contextvars import ContextVar

# Request ID of the HTTP request being handled ("-" outside of a request).
request_id_var: ContextVar[str] = ContextVar("request_id", default="-")

LOG_FORMAT = "%(asctime)s %(levelname)s %(name)s [%(request_id)s] %(message)s"


class RequestIdFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        record.request_id = request_id_var.get()
        return True


def setup_logging() -> None:
    """Configure the root logger to write to stdout (Render captures it).

    The level comes from LOG_LEVEL (default INFO). Safe to call more than once.
    """
    level_name = os.getenv("LOG_LEVEL", "INFO").upper()
    level = getattr(logging, level_name, logging.INFO)

    root = logging.getLogger()
    root.setLevel(level)

    if not any(getattr(h, "_oido_handler", False) for h in root.handlers):
        handler = logging.StreamHandler(sys.stdout)
        handler.setFormatter(logging.Formatter(LOG_FORMAT))
        handler.addFilter(RequestIdFilter())
        handler._oido_handler = True
        root.addHandler(handler)

    # uvicorn already logs each request; our middleware does it with request ID.
    logging.getLogger("uvicorn.access").setLevel(logging.WARNING)
    # httpx logs every outgoing request (Deezer, ACRCloud) at INFO.
    logging.getLogger("httpx").setLevel(logging.WARNING)
