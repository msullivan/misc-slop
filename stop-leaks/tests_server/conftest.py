"""Needs a real Postgres, 13 or later, that the tests may create a database in:

  TEST_PG=postgresql://user@127.0.0.1:5433/postgres uv run pytest tests_server

The server runs as its own process, with short time limits.
"""

import asyncio
import os
import pathlib
import socket
import subprocess
import sys
import time
import uuid
from secrets import choice, token_urlsafe

import asyncpg
import httpx
import pytest

ROOT = pathlib.Path(__file__).parent.parent
DB = "stop_leaks_test"
POLL, STALE = 4.0, 2.0

if not os.environ.get("TEST_PG"):
    pytest.exit("set TEST_PG, see tests_server/conftest.py", 2)
ADMIN = os.environ["TEST_PG"]
URL = ADMIN.rsplit("/", 1)[0] + "/" + DB


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_server(**env):
    port = free_port()
    env = {k: v for k, v in (os.environ | {
        "DATABASE_URL": URL, "DATABASE_URL_UNPOOLED": URL, "PYTHONDONTWRITEBYTECODE": "1",
        "POLL_SECONDS": str(POLL), "STALE_SECONDS": str(STALE), "KEEPALIVE_SECONDS": "0.5",
    } | env).items() if v is not None}
    process = subprocess.Popen([sys.executable, "-m", "uvicorn", "server.dev:app", "--port", str(port), "--log-level", "warning"], cwd=ROOT, env=env)
    base = f"http://127.0.0.1:{port}"
    for _ in range(100):
        try:
            httpx.get(base + "/api/poll")
            break
        except httpx.TransportError:
            time.sleep(0.1)
    return process, base


@pytest.fixture(scope="session")
def database():
    async def make():
        conn = await asyncpg.connect(ADMIN)
        await conn.execute(f"DROP DATABASE IF EXISTS {DB} WITH (FORCE)")
        await conn.execute(f"CREATE DATABASE {DB}")
        await conn.close()
    asyncio.run(make())
    # The documented way, twice, because it must be safe to repeat.
    for _ in range(2):
        subprocess.run(["psql", URL, "-q", "-v", "ON_ERROR_STOP=1", "-1", "-f", ROOT / "server/schema.sql"], check=True)
    return URL


@pytest.fixture(scope="session")
def server(database):
    process, base = start_server()
    yield base
    process.terminate()
    process.wait()


class Session:
    """A listener, and whoever reads its session."""

    def __init__(self, base, id=None, token=None):
        self.id = id or "".join(choice("0123456789ABCDEFGHJKMNPQRSTVWXYZ") for _ in range(10))
        self.token = token or token_urlsafe(32)
        self.reader = httpx.AsyncClient(base_url=base, headers={"X-Session": self.id}, timeout=30)
        self.writer = httpx.AsyncClient(base_url=base, headers={"X-Session": self.id, "Authorization": f"Bearer {self.token}"}, timeout=30)
        self.rev = 0

    async def register(self):
        now = int(time.time() * 1000)
        r = await self.writer.post("/api/session", json={"started_ms": now, "sent_ms": now})
        r.raise_for_status()
        return r.status_code

    async def sync(self, *records, status=None):
        body = {"records": list(records)}
        if status is not None:
            body["status"] = status
        r = await self.writer.post("/api/sync", json=body)
        r.raise_for_status()
        return r.json()

    def status(self, listening=True, reason=None, ended=False, rev=None):
        self.rev += 1
        return {"rev": self.rev if rev is None else rev, "sent_ms": int(time.time() * 1000), "ended": ended, "listening": listening, "reason": reason}

    def stopped(self):
        return self.status(listening=False, reason="stopped", ended=True)

    async def poll(self, **params):
        r = await self.reader.get("/api/poll", params=params)
        r.raise_for_status()
        return r.json()

    async def timed_poll(self, **params):
        t = time.monotonic()
        body = await self.poll(**params)
        return body, time.monotonic() - t

    async def close(self):
        await self.reader.aclose()
        await self.writer.aclose()


def noise(id=None, rev=1, end=None, **more):
    return {
        "id": id or str(uuid.uuid4()), "rev": rev, "kind": "noise", "start_ms": 1_800_000_000_000,
        "end_ms": end, "start_known": True, "end_known": None if end is None else True, "record": {"level": 9.5},
    } | more


@pytest.fixture
async def conn(database):
    conn = await asyncpg.connect(database)
    yield conn
    await conn.close()


@pytest.fixture
async def new(server):
    """Makes unregistered sessions."""
    made = []

    def make(**given):
        made.append(Session(server, **given))
        return made[-1]

    yield make
    for s in made:
        await s.close()


@pytest.fixture
async def s(new):
    """A session that is listening, as of now."""
    s = new()
    await s.register()
    await s.sync(status=s.status())
    return s


async def backends(conn):
    """Connections other than our own."""
    return await conn.fetchval("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()")


async def listening(conn, count=1):
    """Waits until that many polls are LISTENing with nothing left to do."""
    for _ in range(200):
        n = await conn.fetchval("""SELECT count(*) FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle' AND query LIKE 'COMMIT%'""")
        if n >= count:
            await asyncio.sleep(0.05)
            return
        await asyncio.sleep(0.02)
    raise AssertionError("no poll is waiting")
