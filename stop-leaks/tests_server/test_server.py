import asyncio
import json
import random
import time
import uuid

import httpx
import pytest

from conftest import POLL, STALE, Session, backends, listening, noise, start_server

pytestmark = pytest.mark.anyio


@pytest.fixture(scope="session")
def anyio_backend():
    return "asyncio"


def ids(body):
    return [r["id"] for r in body["records"]]


async def up_to_date(s, state="listening"):
    """What a monitor would send next."""
    body = await s.poll()
    assert body["status"]["state"] == state
    return {"cursor": body["cursor"], "state": state}


# ---- waking up ----

async def test_first_poll_answers_at_once(s):
    r = noise()
    await s.sync(r)
    body, took = await s.timed_poll()
    assert took < 1 and body["reset"] and ids(body) == [r["id"]] and body["status"]["state"] == "listening"


async def test_wakes_quickly(s, conn):
    at = await up_to_date(s)
    delays = []
    for _ in range(20):
        waiting = asyncio.create_task(s.poll(**at))
        await listening(conn)
        r = noise()
        t = time.monotonic()
        await s.sync(r, status=s.status())
        body = await waiting
        delays.append(time.monotonic() - t)
        assert ids(body) == [r["id"]] and not body["reset"]
        at["cursor"] = body["cursor"]
    delays.sort()
    print(f"\nPOST sent to poll answered: median {delays[10] * 1000:.0f} ms, worst {delays[-1] * 1000:.0f} ms")
    assert delays[-1] < 0.5


async def test_several_monitors_wake(s, conn):
    at = await up_to_date(s)
    polls = [asyncio.create_task(s.poll(**at)) for _ in range(3)]
    await listening(conn, 3)
    await s.sync(noise())
    assert all(len(b["records"]) == 1 for b in await asyncio.gather(*polls))


async def test_event_between_listen_and_query(s, conn):
    """Holds the poll's query up after its LISTEN, and commits an event meanwhile."""
    at = await up_to_date(s)
    tx = conn.transaction()
    await tx.start()
    await conn.execute("LOCK TABLE noise_sessions IN ACCESS EXCLUSIVE MODE")
    t = time.monotonic()
    waiting = asyncio.create_task(s.poll(**at))
    for _ in range(200):
        await conn.execute("SELECT pg_stat_clear_snapshot()")
        if await conn.fetchval("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FROM noise_sessions%'"):
            break
        await asyncio.sleep(0.02)
    else:
        raise AssertionError("the poll never reached its query")
    await conn.execute("""INSERT INTO noise_records (session, id, seq, rev, kind, start_ms, record)
        VALUES ($1, gen_random_uuid(), $2, 1, 'noise', 1, '{}')""", s.id, at["cursor"] + 1)
    await conn.execute("UPDATE noise_sessions SET seq = seq + 1 WHERE id = $1", s.id)
    await conn.execute("SELECT pg_notify($1, 'changed')", f"noise_{s.id}")
    await tx.commit()
    assert len((await waiting)["records"]) == 1
    assert time.monotonic() - t < 1.5


async def test_event_just_after_query(s):
    """Many events at random moments around the start of a poll: none may be slow."""
    at = await up_to_date(s)
    for _ in range(60):
        waiting = asyncio.create_task(s.timed_poll(**at))
        await asyncio.sleep(random.uniform(0, 0.04))
        r = noise()
        await s.sync(r, status=s.status())
        body, took = await waiting
        assert ids(body) == [r["id"]] and took < 1
        at["cursor"] = body["cursor"]


# ---- answers without news ----

async def keep_listening(s):
    while True:
        await asyncio.sleep(1)
        await s.sync(status=s.status())


@pytest.fixture
async def heartbeats(s):
    task = asyncio.create_task(keep_listening(s))
    yield
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)


async def test_timeout_and_heartbeats(s, conn, heartbeats):
    """Heartbeats put silence off, but are not news."""
    at = await up_to_date(s)
    body, took = await s.timed_poll(**at)
    assert POLL - 0.1 < took < POLL + 1
    assert body["cursor"] == at["cursor"] and body["records"] == [] and body["status"]["state"] == "listening"


async def test_keeps_the_connection_alive(s, heartbeats):
    at = await up_to_date(s)
    times = []
    t = time.monotonic()
    async with s.reader.stream("GET", "/api/poll", params=at) as r:
        assert time.monotonic() - t < 0.5  # headers do not wait for news
        data = b""
        async for chunk in r.aiter_raw():
            times.append(time.monotonic())
            data += chunk
    assert len(times) >= 7 and max(b - a for a, b in zip(times, times[1:])) < 0.8
    assert json.loads(data)["cursor"] == at["cursor"]


async def test_until(s):
    at = await up_to_date(s)
    until = (await s.poll())["now_ms"] + 1000
    body, took = await s.timed_poll(**at, until_ms=until)
    assert 0.8 < took < 1.4 and body["now_ms"] >= until


async def test_silence_is_news(s):
    at = await up_to_date(s)
    body, took = await s.timed_poll(**at)
    assert STALE - 0.3 < took < STALE + 0.5 and body["status"]["state"] == "silent"
    # Known silence is not news again, but hearing from the listener is,
    # although its status has not changed.
    waiting = asyncio.create_task(s.timed_poll(cursor=body["cursor"], state="silent"))
    await asyncio.sleep(1)
    await s.sync(status=s.status())
    body, took = await waiting
    assert 0.9 < took < 1.5 and body["status"]["state"] == "listening"


async def test_wrong_idea_of_state_is_corrected_at_once(s):
    await s.sync(status=s.status(listening=False, reason="mic-muted"))
    body, took = await s.timed_poll(cursor=(await s.poll())["cursor"], state="listening")
    assert took < 0.5 and body["status"]["state"] == "interrupted" and body["status"]["reason"] == "mic-muted"


# ---- sessions ----

async def test_registering_twice(new):
    a = new()
    assert await a.register() == 201
    assert await a.register() == 200
    thief = new(id=a.id)
    with pytest.raises(httpx.HTTPStatusError, match="409"):
        await thief.register()
    with pytest.raises(httpx.HTTPStatusError, match="403"):
        await thief.sync(noise())
    await a.sync(noise())


async def test_registering_twice_at_once(new):
    a = new()
    b = new(id=a.id, token=a.token)
    assert sorted(await asyncio.gather(a.register(), b.register())) == [200, 201]


async def test_id_alone_cannot_write(s, conn):
    for path, body in (("/api/session", {"started_ms": 1, "sent_ms": 1}), ("/api/sync", {"records": [noise()]}), ("/api/sync", {"status": s.stopped()})):
        for auth, expected in ((None, 401), (f"Bearer {s.id}", 401), (f"Bearer {s.id * 4}", 409 if "session" in path else 403), (f"Basic {s.token}", 401), (s.token, 401), ("Bearer", 401)):
            r = await s.reader.post(path, json=body, headers={"Authorization": auth} if auth else {})
            assert r.status_code == expected, (path, auth)
    body = await s.poll()
    assert body["records"] == [] and body["status"]["state"] == "listening"


async def test_write_token_is_stored_only_as_a_hash(s, conn):
    row = await conn.fetchrow("SELECT * FROM noise_sessions WHERE id = $1", s.id)
    assert len(row["write_hash"]) == 32 and s.token not in repr(row)


async def test_sessions_are_separate(new, s, conn):
    other = new()
    await other.register()
    await other.sync(status=other.status())
    shared = str(uuid.uuid4())
    await other.sync(noise(shared, 5, end=7))
    at = await up_to_date(s)
    waiting = asyncio.create_task(s.timed_poll(**at))
    await listening(conn)
    for _ in range(5):
        await other.sync(noise(), status=other.status())
    await other.sync(status=other.stopped())
    assert not waiting.done()
    # The same record id in another session is another record.
    await s.sync(noise(shared, 1), status=s.status())
    body, _ = await waiting
    assert ids(body) == [shared] and body["records"][0]["end_ms"] is None
    body = await other.poll()
    assert len(body["records"]) == 6 and body["records"][0]["end_ms"] == 7 and body["status"]["state"] == "ended"


async def test_monitor_waits_for_a_session_to_be_registered(new, conn):
    s = new()
    body, took = await s.timed_poll()
    assert took < 0.5 and body["status"] == {"state": "unregistered"}
    # Not answered at once again, or the monitor would spin.
    waiting = asyncio.create_task(s.timed_poll(cursor=body["cursor"], state="unregistered"))
    await listening(conn)
    await asyncio.sleep(1)
    with pytest.raises(httpx.HTTPStatusError, match="404"):
        await s.sync(noise())
    assert not waiting.done()
    await s.register()
    body, took = await waiting
    assert 1 < took < 2 and body["status"]["state"] == "interrupted" and body["status"]["reason"] == "starting"


async def test_ended_session(s, conn):
    at = await up_to_date(s)
    waiting = asyncio.create_task(s.poll(**at))
    await listening(conn)
    late = noise()
    await s.sync(late, status=s.stopped())
    body = await waiting
    assert ids(body) == [late["id"]] and body["status"]["state"] == "ended"
    # There is nothing to wait for, so nobody is kept waiting.
    for params in ({}, {"cursor": body["cursor"], "state": "ended"}):
        again, took = await s.timed_poll(**params)
        assert took < 0.5 and again["status"]["state"] == "ended"
    # The end is final, and is not mistaken for silence.
    await s.sync(status=s.status())
    await asyncio.sleep(STALE + 0.2)
    body = await s.poll()
    assert body["status"]["state"] == "ended" and len(body["records"]) == 1


@pytest.mark.parametrize("id, ok", [("{0}-{1}", True), ("{0} {1}", True), ("{0}{1}", True), ("{0}", False), ("", False), ("{0}-{1}0", False), ("{0}-ABCDU", False), ("'; --", False)])
async def test_ways_to_type_an_id(s, server, id, ok):
    typed = id.format(s.id[:5], s.id[5:])
    for typed in (typed, typed.lower()):
        r = httpx.get(server + "/api/poll", headers={"X-Session": typed})
        assert (r.status_code, r.json().get("status", {}).get("state")) == ((200, "listening") if ok else (400, None))


async def test_lookalike_letters(new, server):
    s = new(id="10ABC10XYZ")
    await s.register()
    r = httpx.get(server + "/api/poll", headers={"X-Session": "lo-abc-iO-xyz"})
    assert r.json()["status"]["state"] == "interrupted"


# ---- trouble ----

KILL = "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()"


async def test_dropped_listener_listens_again(s, conn):
    waiting = asyncio.create_task(s.timed_poll(**await up_to_date(s)))
    await listening(conn)
    assert await conn.fetchval(KILL) == 1
    await asyncio.sleep(0.05)
    r = noise()
    await s.sync(r)  # while nobody is listening
    body, took = await waiting
    assert ids(body) == [r["id"]] and took < 1.5
    assert await backends(conn) == 0


async def test_listener_dropped_again_and_again_gives_up(s, conn, heartbeats):
    waiting = asyncio.create_task(s.timed_poll(**await up_to_date(s)))
    await listening(conn)
    polls = KILL + " AND query NOT LIKE '%UPDATE%'"
    t = time.monotonic()
    while not waiting.done() and time.monotonic() - t < 10:
        await conn.fetchval(polls)
        await asyncio.sleep(0.02)
    body, took = await waiting
    assert took < POLL + 4  # no hang
    assert body.get("error") == "the database cannot be reached"


async def test_client_leaving_ends_the_wait(s, conn):
    at = await up_to_date(s)
    for how_soon in (0.005, 0.02, 0.3):
        waiting = asyncio.create_task(s.poll(**at))
        await asyncio.sleep(how_soon)
        waiting.cancel()
        await asyncio.gather(waiting, return_exceptions=True)
    await asyncio.sleep(0.6)
    assert await backends(conn) == 0


async def test_database_down():
    process, base = start_server(DATABASE_URL="postgresql://x@127.0.0.1:1/x", DATABASE_URL_UNPOOLED=None)
    s = Session(base)
    try:
        r = await s.writer.post("/api/sync", json={"records": [noise()]})
        assert r.status_code == 503 and r.json() == {"error": "the database cannot be reached"}
        t = time.monotonic()
        r = await s.reader.get("/api/poll")
        assert r.status_code == 503 and 1 < time.monotonic() - t < 6
    finally:
        await s.close()
        process.terminate()


@pytest.mark.parametrize("url, says", [("postgresql://x@ep-a-pooler.example.invalid/x", "DATABASE_URL_UNPOOLED"), (None, "DATABASE_URL")])
async def test_misconfigured_database(url, says):
    process, base = start_server(DATABASE_URL=url, DATABASE_URL_UNPOOLED=None)
    try:
        r = httpx.get(base + "/api/poll", headers={"X-Session": "0123456789"})
        assert r.status_code == 503 and says in r.json()["error"]
    finally:
        process.terminate()


async def test_accepts_the_parameters_neon_adds(database):
    process, base = start_server(DATABASE_URL_UNPOOLED=database + "?sslmode=prefer&channel_binding=prefer")
    try:
        r = httpx.get(base + "/api/poll", headers={"X-Session": "0123456789"})
        assert r.status_code == 200
    finally:
        process.terminate()


# ---- records ----

async def rows(conn, s):
    return {str(r["id"]): r for r in await conn.fetch("SELECT * FROM noise_records WHERE session = $1", s.id)}


async def test_retries_and_late_arrivals(s, conn):
    id = str(uuid.uuid4())
    opened, closed = noise(id, 1), noise(id, 2, end=1_800_000_060_000)
    assert (await s.sync(opened))["stored"] == 1
    before = (await s.poll())["cursor"]
    assert (await s.sync(opened))["stored"] == 0
    assert (await s.poll())["cursor"] == before  # a retry is not news
    await s.sync(closed)
    after = (await s.poll())["cursor"]
    assert after > before  # a change to an old record is
    await s.sync(opened)
    await s.sync(closed)
    row = (await rows(conn, s))[id]
    assert row["end_ms"] == 1_800_000_060_000 and row["rev"] == 2
    assert (await s.poll())["cursor"] == after


async def test_close_before_open(s, conn):
    for batches in ([[2], [1]], [[2, 1]], [[1, 2]]):
        id = str(uuid.uuid4())
        for batch in batches:
            await s.sync(*(noise(id, rev, end=5 if rev == 2 else None) for rev in batch))
        assert (await rows(conn, s))[id]["end_ms"] == 5


async def test_old_status_does_not_replace_new(s):
    await s.sync(status=s.status(rev=10, listening=False, reason="mic-muted"))
    await s.sync(status=s.status(rev=9))
    assert (await s.poll())["status"]["state"] == "interrupted"


async def test_taking_a_record_back(s):
    kept, gone = noise(), noise()
    await s.sync(kept, gone)
    cursor = (await s.poll())["cursor"]
    await s.sync(gone | {"rev": 2, "deleted": True})
    assert [(r["id"], r["deleted"]) for r in (await s.poll(cursor=cursor))["records"]] == [(gone["id"], True)]


async def test_keeps_the_original_record(s):
    original = {"id": "x", "level": 7.25, "text": "naïve \U0001f6bd", "list": [1, None]}
    await s.sync(noise(record=original))
    assert (await s.poll())["records"][0]["record"] == original


async def test_impossible_cursor_starts_over(s):
    await s.sync(noise())
    body, took = await s.timed_poll(cursor=999999)
    assert body["reset"] and len(body["records"]) == 1 and took < 0.5


async def test_pages_and_the_limit_on_records(s, conn):
    sent = [noise() for _ in range(450)]
    for i in range(0, 450, 50):
        await s.sync(*sent[i:i + 50])
    got, at = [], {}
    for more in (True, True, False):
        body = await s.poll(**at)
        got += ids(body)
        at = {"cursor": body["cursor"]}
        assert body["more"] == more
    assert got == [r["id"] for r in sent]

    await conn.execute("UPDATE noise_sessions SET records = 1999 WHERE id = $1", s.id)
    extra = [noise(), noise()]
    assert (await s.sync(*extra))["stored"] == 1
    assert (await s.sync(noise()))["stored"] == 0
    assert (await s.sync(noise(sent[0]["id"], 2, end=9), status=s.status()))["stored"] == 1


async def test_concurrent_writers_and_the_cursor(new, s, conn):
    """Ten writers at once, some holding their transactions open for a while.
    A reader that only follows the cursor must end up with the final state."""
    await conn.execute("""
        CREATE OR REPLACE FUNCTION dawdle() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN PERFORM pg_sleep(random() * 0.02); RETURN NULL; END $$;
        CREATE OR REPLACE TRIGGER dawdle AFTER INSERT OR UPDATE ON noise_records EXECUTE FUNCTION dawdle()""")
    cursor = (await s.poll())["cursor"]
    seen, order = {}, []
    done = False

    async def read():
        nonlocal cursor
        while True:
            finished = done
            body = await s.poll(cursor=cursor, **({"until_ms": 1} if finished else {}))
            assert not body["reset"]
            for r in body["records"]:
                seen[r["id"]] = r["end_ms"]
                order.append(r["seq"])
            cursor = body["cursor"]
            if finished and not body["records"]:
                return

    async def write(n):
        writer = new(id=s.id, token=s.token)
        for i in range(15):
            id = str(uuid.uuid4())
            await writer.sync(noise(id, 1), noise(), status=writer.status(rev=100 * i + n, listening=random.random() < 0.5))
            await writer.sync(noise(id, 2, end=n))

    reader = asyncio.create_task(read())
    try:
        await asyncio.gather(*(write(n) for n in range(10)))
        done = True
        await reader
    finally:
        await conn.execute("DROP TRIGGER dawdle ON noise_records; DROP FUNCTION dawdle")
    assert seen == {id: r["end_ms"] for id, r in (await rows(conn, s)).items()} and len(seen) == 300
    assert order == sorted(order)


# ---- refusing ----

async def test_no_undocumented_routes(server):
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert httpx.get(server + path).status_code == 404


async def test_bad_input(s, conn):
    async def post(body, path="/api/sync"):
        return (await s.writer.post(path, content=body if isinstance(body, bytes) else json.dumps(body))).status_code

    assert await post(b"not json") == 400
    assert await post(b"[" * 100_000) == 400
    assert await post(b" " * 200_000) == 413
    assert await post({"records": [noise() for _ in range(51)]}) == 422
    for bad in ({"id": "7"}, {"kind": "party"}, {"rev": -1}, {"rev": 2**60}, {"start_ms": 1.5}, {"start_ms": None}, {"end_known": "no"},
                {"reason": "a\0b"}, {"reason": "x" * 201}, {"record": {"x": "y" * 1100}}, {"record": {"a": "\0"}}, {"record": {"a": "\ud800"}}, {"record": {"a": float("nan")}}, {"record": None}):
        assert await post({"records": [noise() | bad]}) == 422, bad
    assert await post({"status": {"rev": 1}}) == 422
    assert await post({"started_ms": "soon"}, "/api/session") == 422
    assert await rows(conn, s) == {}
    for bad in ({"cursor": "x"}, {"cursor": -1}, {"cursor": 2**70}, {"state": "fine"}, {"until_ms": "1' OR 1=1"}):
        assert (await s.reader.get("/api/poll", params=bad)).status_code == 422
