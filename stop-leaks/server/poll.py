"""The long poll: LISTEN, look, and only then wait."""

import asyncio
import json
import logging
import time
from dataclasses import dataclass
from typing import Annotated, Literal

import asyncpg
from pydantic import BaseModel, Field
from starlette.responses import Response

from . import config, db

log = logging.getLogger("stop-leaks")

State = Literal["unregistered", "listening", "interrupted", "silent", "ended"]


class PollRequest(BaseModel):
    # As given in the previous response. Without one: the whole log, at once.
    cursor: Annotated[int, Field(ge=0, le=2**53)] | None = None
    # The state the client is showing. If it is wrong, the answer comes at once.
    state: State | None = None
    # Answer no later than this, in server time (epoch ms), even without news.
    until_ms: Annotated[int, Field(ge=0, le=10**14)] | None = None


# ---- looking ----

@dataclass
class Snapshot:
    body: dict
    news: bool
    state: State
    stale_in: float | None = None  # seconds until the listener counts as silent
    until_in: float | None = None


def _state_of(row) -> tuple[State, float | None]:
    if row["ended_at"]:
        return "ended", None
    left = config.STALE_SECONDS - row["age"]
    if left <= 0:
        return "silent", None
    return ("listening" if row["listening"] else "interrupted"), left


async def look(conn: asyncpg.Connection, session: str, q: PollRequest) -> Snapshot:
    # One snapshot for both queries, or the cursor could pass over a change of
    # status made between them.
    async with conn.transaction(isolation="repeatable_read", readonly=True):
        s = await conn.fetchrow("""
            SELECT *, extract(epoch FROM clock_timestamp() - last_seen)::float8 AS age,
              (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now_ms,
              (extract(epoch FROM last_seen) * 1000)::bigint AS last_seen_ms,
              (extract(epoch FROM since) * 1000)::bigint AS since_ms
            FROM noise_sessions WHERE id = $1""", session)
        if s is None:
            # Perhaps mistyped, perhaps a listener that has no network yet.
            # Registering notifies, so this can be waited for like anything else.
            body = {"cursor": 0, "reset": True, "more": False, "status": {"state": "unregistered"}, "records": []}
            return Snapshot(body, q.state != "unregistered", "unregistered")
        reset = q.cursor is None or q.cursor > s["seq"]
        after = 0 if reset else q.cursor
        rows = await conn.fetch("""
            SELECT id, seq, kind, start_ms, end_ms, start_known, end_known, reason, deleted, record
            FROM noise_records WHERE session = $1 AND seq > $2 ORDER BY seq LIMIT $3""", session, after, config.PAGE)

    state, stale_in = _state_of(s)
    more = len(rows) == config.PAGE
    body = {
        "cursor": rows[-1]["seq"] if more else s["seq"],
        "reset": reset,  # forget any records you had
        "more": more,  # there is another page: ask again
        "now_ms": s["now_ms"],
        "status": {
            "state": state,
            "reason": s["reason"],
            "since_ms": s["since_ms"],
            "last_seen_ms": s["last_seen_ms"],
            "started_ms": s["started_ms"],
            "clock_offset_ms": s["clock_offset_ms"],
        },
        "records": [dict(r) | {"id": str(r["id"]), "record": json.loads(r["record"])} for r in rows],
    }
    # There is never anything to wait for once it has ended.
    news = reset or bool(rows) or s["status_seq"] > after or state == "ended" or (q.state is not None and q.state != state)
    return Snapshot(body, news, state, stale_in, None if q.until_ms is None else (q.until_ms - s["now_ms"]) / 1000)


# ---- waiting ----

class Listener:
    """A connection of our own that LISTENs, and notes what it hears."""

    def __init__(self, conn: asyncpg.Connection):
        self.conn = conn
        self.woken = asyncio.Event()
        self.forget()

    def forget(self) -> None:
        self.woken.clear()
        self.changed = False
        self.heard_at = 0.0  # when the listener last reported, without news

    @classmethod
    async def open(cls, session: str) -> "Listener":
        conn = await db.connect(db.direct_url())
        self = cls(conn)
        try:
            conn.add_termination_listener(lambda _: self.woken.set())
            await conn.add_listener(db.channel(session), self._notified)
        except BaseException:
            conn.terminate()
            raise
        return self

    def _notified(self, _conn, _pid, _channel, payload: str) -> None:
        if payload == "heard":
            self.heard_at = time.monotonic()
        else:
            self.changed = True
        self.woken.set()

    async def wait(self, seen: Snapshot, deadline: float) -> None:
        """Returns when it is worth looking again."""
        looked_at = time.monotonic()
        if seen.until_in is not None:
            deadline = min(deadline, looked_at + seen.until_in)
        while not self.changed and not self.conn.is_closed():
            wake_at = deadline
            if seen.stale_in is not None:
                stale_at = self.heard_at + config.STALE_SECONDS if self.heard_at else looked_at + seen.stale_in
                wake_at = min(wake_at, stale_at)
            elif self.heard_at:
                return  # it was silent, and has spoken
            try:
                async with asyncio.timeout_at(asyncio.get_running_loop().time() + wake_at - time.monotonic()):
                    await self.woken.wait()
            except TimeoutError:
                return
            self.woken.clear()


async def wait_for_news(session: str, q: PollRequest, on_wait) -> dict:
    """Calls on_wait() once it is clear that the answer will take a while."""
    deadline = time.monotonic() + config.POLL_SECONDS
    listener: Listener | None = None
    losses = 0
    try:
        while True:
            try:
                if listener is None:
                    listener = await Listener.open(session)
                # From here on nothing can be missed: a change either shows up
                # in look(), or wakes us after it.
                listener.forget()
                seen = await look(listener.conn, session, q)
            except db.LOST as e:
                # Neon drops connections when it suspends. Listen again, and
                # look again for what was missed, but not for ever.
                losses += 1
                log.warning("listener lost (%d): %s: %s", losses, type(e).__name__, e)
                if listener:
                    listener.conn.terminate()
                    listener = None
                if losses > 3:
                    raise
                await asyncio.sleep(0.5 * losses)
                continue
            if seen.news or time.monotonic() >= deadline or (seen.until_in is not None and seen.until_in <= 0):
                return seen.body
            await on_wait()
            await listener.wait(seen, deadline)
    finally:
        if listener:
            await db.close(listener.conn)


# ---- answering ----

class PollResponse(Response):
    """One JSON object. If it is not ready at once, the headers go first, and a
    space every so often until it is (JSON may start with blanks). That keeps
    proxies and routers from dropping an idle connection, and lets the monitor
    tell a quiet connection from a dead one.

    The status is 200 by then, so later trouble is reported as {"error": ...}.
    """

    def __init__(self, session: str, query: PollRequest):
        super().__init__()
        self.session = session
        self.query = query

    async def __call__(self, scope, receive, send) -> None:
        begun = asyncio.Event()

        async def begin():
            if not begun.is_set():
                begun.set()
                await start(200)
                await send({"type": "http.response.body", "body": b" ", "more_body": True})

        async def start(status: int):
            headers = [(b"content-type", b"application/json"), (b"cache-control", b"no-store, no-transform"), (b"x-accel-buffering", b"no")]
            await send({"type": "http.response.start", "status": status, "headers": headers})

        async def answer() -> tuple[int, dict]:
            try:
                async with db.reporting():
                    return 200, await wait_for_news(self.session, self.query, begin)
            except db.Unavailable as e:
                return 503, {"error": str(e)}
            except Exception:
                log.exception("poll failed")
                return 500, {"error": "internal error"}

        async def gone():
            while (await receive())["type"] != "http.disconnect":
                pass

        async def keep_alive():
            await begun.wait()
            while True:
                await asyncio.sleep(config.KEEPALIVE_SECONDS)
                await send({"type": "http.response.body", "body": b" ", "more_body": True})

        answering = asyncio.create_task(answer())
        others = [asyncio.create_task(gone()), asyncio.create_task(keep_alive())]
        try:
            await asyncio.wait([answering, *others], return_when=asyncio.FIRST_COMPLETED)
        finally:
            # If the client left, this also ends the wait and its connection.
            for task in others + ([] if answering.done() else [answering]):
                task.cancel()
            await asyncio.gather(answering, *others, return_exceptions=True)
        if answering.cancelled():
            return
        status, body = answering.result()
        if not begun.is_set():
            await start(status)
        await send({"type": "http.response.body", "body": json.dumps(body).encode()})
