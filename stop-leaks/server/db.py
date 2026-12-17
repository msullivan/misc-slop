"""Connections. One per request and no pool: between requests a serverless
instance can be frozen, which leaves pooled connections dead.
"""

import asyncio
import logging
import os
from contextlib import asynccontextmanager
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import asyncpg

log = logging.getLogger("stop-leaks")


class Unavailable(Exception):
    """The message is shown to clients, so it must not contain secrets."""


# What a lost, refused or sleeping database looks like.
LOST = (
    OSError,
    TimeoutError,
    asyncpg.InterfaceError,
    asyncpg.PostgresConnectionError,
    asyncpg.OperatorInterventionError,  # shut down, or starting up
    asyncpg.InsufficientResourcesError,  # too many connections
)


def _env(*names: str) -> str | None:
    return next((os.environ[n] for n in names if os.environ.get(n)), None)


def pooled_url() -> str:
    url = _env("DATABASE_URL", "POSTGRES_URL") or _env("DATABASE_URL_UNPOOLED", "POSTGRES_URL_NON_POOLING")
    if not url:
        raise Unavailable("no database configured: set DATABASE_URL")
    return url


def direct_url() -> str:
    """LISTEN through Neon's pooler would seem to work and never hear anything."""
    url = _env("DATABASE_URL_UNPOOLED", "POSTGRES_URL_NON_POOLING") or pooled_url()
    if "-pooler." in url:
        raise Unavailable("polling needs a direct database connection: set DATABASE_URL_UNPOOLED")
    return url


def _clean(url: str) -> str:
    # Neon adds channel_binding, which asyncpg would pass on as a server
    # setting, and the connection would be refused.
    parts = urlsplit(url)
    query = [(k, v) for k, v in parse_qsl(parts.query) if k != "channel_binding"]
    return urlunsplit(parts._replace(query=urlencode(query)))


async def connect(url: str) -> asyncpg.Connection:
    # statement_cache_size=0: named prepared statements do not mix with a
    # transaction-mode pooler, and a connection used once gains nothing by them.
    return await asyncpg.connect(_clean(url), statement_cache_size=0, timeout=15, command_timeout=10)


def channel(session: str) -> str:
    return f"noise_{session}"  # session is a canonical id, see auth.py


async def close(conn: asyncpg.Connection) -> None:
    """Never hangs and never raises, whatever state the connection is in."""
    try:
        await conn.close(timeout=2)
    except asyncio.CancelledError:
        conn.terminate()
        raise
    except Exception:
        conn.terminate()


@asynccontextmanager
async def pooled():
    conn = await connect(pooled_url())
    try:
        yield conn
    finally:
        await close(conn)


@asynccontextmanager
async def reporting():
    """Turns database trouble into Unavailable."""
    try:
        yield
    except asyncpg.UndefinedTableError:
        raise Unavailable("the database has no tables yet: apply server/schema.sql") from None
    except LOST as e:
        log.warning("database: %s: %s", type(e).__name__, e)
        raise Unavailable("the database cannot be reached") from None
    except asyncpg.PostgresError as e:
        log.error("database: %s: %s", type(e).__name__, e)
        raise Unavailable("the database refused the request") from None
