"""PG-13 moderation for text written by users (usernames, bios, comments).

Callers use a single entry point:

    ok, reason = check_text(text, "comment")   # reason: Spanish message for the user
    ensure_clean(text, "comment")              # same check, raises HTTPException(400)

The check is delegated to a provider chosen with MODERATION_PROVIDER:
- "wordlist" (default): blocked terms from moderation_terms.py, after normalizing
  disguises (accents, repeated letters, leetspeak, "p.u.t.o").

To add another provider (e.g. "claude": the word list first, then an LLM with the
PG-13 criteria for what the list cannot judge), write a class with
`check(text, field) -> category | None` and register it in PROVIDERS. Callers do not change.
"""

import os
import re
import logging
import unicodedata

from fastapi import HTTPException

from moderation_terms import TERMS, USERNAME_TERMS, CATEGORY_LABELS

logger = logging.getLogger("oido.moderation")

FIELD_LABELS = {
    "username": "El nombre de usuario",
    "bio": "La bio",
    "comment": "El comentario",
}

# Endings accepted after a "stems" root: put -> puta, putos, putito...
# Spanish only: English endings would turn "puts", "putting" or "putter" into "put" + ending.
STEM_SUFFIXES = frozenset({
    "a", "o", "e", "as", "os", "es", "ito", "ita", "itos", "itas", "azo", "aza", "ada", "ado",
    "adas", "ados", "ar", "arse", "ando", "acion", "ia", "ico", "ica", "ion",
})

_LEET = str.maketrans({"4": "a", "3": "e", "1": "i", "0": "o", "5": "s", "7": "t"})
_SYMBOLS = str.maketrans({"@": "a", "$": "s"})
_TOKEN_RE = re.compile(r"[a-z0-9]+")
_RUN4_RE = re.compile(r"(.)\1{3,}")
_RUN3_RE = re.compile(r"(.)\1{2,}")
_RUN2_RE = re.compile(r"(.)\1+")


def _strip_accents(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def _join_spelled_out(tokens: list[str]) -> list[str]:
    """Join runs of one-character tokens: "p u t o" / "p.u.t.0" -> "puto"."""
    out, run = [], []
    for tok in tokens + [""]:
        if len(tok) == 1:
            run.append(tok)
            continue
        if len(run) > 1:
            out.append("".join(run))
        else:
            out.extend(run)
        run = []
        if tok:
            out.append(tok)
    return out


def _forms(token: str) -> tuple[str, str, str]:
    """Spellings of a word: as written with runs of 4+ cut to three ("xxxx" -> "xxx"),
    repeated letters cut to two ("porrrro" -> "porro"), and cut to one ("puuuto" -> "puto").
    The one-letter form is only built for stretched words (a run of 3+), so real double
    letters stay ("rapped" is not "raped") and "porro" does not become the innocent "poro"."""
    if any(ch.isalpha() for ch in token):
        token = token.translate(_LEET)
    triple = _RUN4_RE.sub(r"\1\1\1", token)
    double = _RUN3_RE.sub(r"\1\1", token)
    single = _RUN2_RE.sub(r"\1", double) if double != token else double
    return triple, double, single


def normalize(text: str) -> list[tuple[str, str, str]]:
    """Text -> list of (triple, double, single) word forms. Exposed for the test script."""
    text = _strip_accents(text.lower()).translate(_SYMBOLS)
    tokens = _join_spelled_out(_TOKEN_RE.findall(text))
    return [_forms(tok) for tok in tokens]


class WordlistProvider:
    name = "wordlist"

    def __init__(self, terms: dict, username_terms: dict):
        self._categories = self._compile(terms)
        self._username_categories = self._compile(username_terms) + self._categories

    @staticmethod
    def _compile(terms: dict) -> list:
        return [
            (
                category,
                frozenset(entries.get("words", [])),
                tuple(entries.get("stems", [])),
                tuple(f" {p} " for p in entries.get("phrases", [])),
                tuple(entries.get("substrings", [])),
            )
            for category, entries in terms.items()
        ]

    def check(self, text: str, field: str) -> str | None:
        """Return the category of the first blocked term found, or None."""
        words = normalize(text)
        if not words:
            return None
        lines = [" " + " ".join(w[i] for w in words) + " " for i in (1, 2)]
        categories = self._username_categories if field == "username" else self._categories
        for category, exact, stems, phrases, substrings in categories:
            for word_forms in words:
                for form in set(word_forms):
                    if form in exact:
                        return category
                    if any(form.startswith(s) and form[len(s):] in STEM_SUFFIXES for s in stems):
                        return category
                    if any(s in form for s in substrings):
                        return category
            if any(p in line for p in phrases for line in lines):
                return category
        return None


PROVIDERS = {
    "wordlist": lambda: WordlistProvider(TERMS, USERNAME_TERMS),
}


def _load_provider():
    name = os.getenv("MODERATION_PROVIDER", "wordlist").strip().lower() or "wordlist"
    if name not in PROVIDERS:
        logger.warning("Unknown MODERATION_PROVIDER=%r, using 'wordlist'", name)
        name = "wordlist"
    return PROVIDERS[name]()


_provider = _load_provider()


def check_text(text: str | None, field: str) -> tuple[bool, str | None]:
    """Check a user-written text. Returns (True, None) or (False, message in Spanish).

    The message names the kind of content, never the word that matched.
    """
    if not text or not text.strip():
        return True, None
    category = _provider.check(text, field)
    if category is None:
        return True, None
    logger.info("Moderation blocked a %s (category=%s, provider=%s)", field, category, _provider.name)
    label = FIELD_LABELS.get(field, "El texto")
    kind = CATEGORY_LABELS.get(category, "contenido no apto, que no está permitido")
    return False, f"{label} tiene {kind}. Probá con otro texto."


def ensure_clean(text: str | None, field: str) -> None:
    """check_text that raises HTTPException(400) with the message when the text is blocked."""
    ok, reason = check_text(text, field)
    if not ok:
        raise HTTPException(status_code=400, detail=reason)
