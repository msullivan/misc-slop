"""Two credentials, both made up by the listener when a recording starts:

- The session id, which is in the link. It only allows reading. 50 bits, so it
  can be typed but not practically guessed.
- The write token. Long, kept by the listener, and stored here as a hash. It is
  random, so a plain SHA-256 is enough.
"""

import hashlib
import re
from dataclasses import dataclass
from typing import Annotated

from fastapi import Header, HTTPException

_ID = re.compile(r"[0-9A-HJKMNP-TV-Z]{10}")  # Crockford base32
_TOKEN = re.compile(r"[A-Za-z0-9_-]{32,128}")


def session_id(x_session: Annotated[str, Header()] = "") -> str:
    """The id in its canonical form, however it was typed."""
    id = re.sub(r"[\s-]", "", x_session).upper().translate(str.maketrans("ILO", "110"))
    if not _ID.fullmatch(id):
        raise HTTPException(400, "not a session id")
    return id


@dataclass
class Writer:
    session: str
    hash: bytes


def writer(x_session: Annotated[str, Header()] = "", authorization: Annotated[str, Header()] = "") -> Writer:
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not _TOKEN.fullmatch(token):
        raise HTTPException(401, "a write token is needed", {"WWW-Authenticate": "Bearer"})
    return Writer(session_id(x_session), hashlib.sha256(token.encode()).digest())
