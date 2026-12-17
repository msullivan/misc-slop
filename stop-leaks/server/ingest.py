"""Storing what the listener sends."""

import hmac
import json
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, Field, StrictBool, StrictInt, field_validator

from . import config, db
from .auth import Writer

Millis = Annotated[StrictInt, Field(ge=0, le=10**14)]
Revision = Annotated[StrictInt, Field(ge=0, le=2**53)]
Reason = Annotated[str, Field(max_length=200)]


def _no_nul(text: str | None) -> str | None:
    if text and "\0" in text:
        raise ValueError("contains a NUL character")  # Postgres cannot store it
    return text


class Record(BaseModel):
    id: UUID
    rev: Revision  # higher wins, so retries and late arrivals are harmless
    kind: Literal["noise", "gap", "note"]
    start_ms: Millis
    end_ms: Millis | None = None
    start_known: StrictBool | None = None
    end_known: StrictBool | None = None
    reason: Reason | None = None
    deleted: StrictBool = False
    record: dict[str, Any]

    _reason = field_validator("reason")(_no_nul)

    @field_validator("record")
    @classmethod
    def _storable(cls, value):
        text = json.dumps(value, allow_nan=False)
        if len(text) > config.MAX_RECORD_BYTES:
            raise ValueError(f"longer than {config.MAX_RECORD_BYTES} bytes")
        if "\\u0000" in text:
            raise ValueError("contains a NUL character")
        # Lone surrogates are legal in JSON text but not in jsonb.
        json.dumps(value, ensure_ascii=False).encode()
        return value


class Status(BaseModel):
    rev: Revision
    sent_ms: Millis  # device clock, to work out how far off it is
    ended: StrictBool = False  # the user pressed stop
    listening: StrictBool
    reason: Reason | None = None

    _reason = field_validator("reason")(_no_nul)


class Batch(BaseModel):
    status: Status | None = None
    records: list[Record] = Field(default=[], max_length=config.MAX_BATCH)


class Registration(BaseModel):
    started_ms: Millis
    sent_ms: Millis


async def register(who: Writer, new: Registration) -> bool:
    """Returns whether it was new."""
    async with db.reporting(), db.pooled() as conn, conn.transaction():
        created = await conn.fetchval("""
            INSERT INTO noise_sessions (id, write_hash, started_ms, clock_offset_ms)
            VALUES ($1, $2, $3, (extract(epoch FROM clock_timestamp()) * 1000)::bigint - $4)
            ON CONFLICT DO NOTHING RETURNING true""",
            who.session, who.hash, new.started_ms, new.sent_ms)
        if created:
            # A monitor may already be waiting for this session.
            await conn.execute("SELECT pg_notify($1, 'changed')", db.channel(who.session))
            return True
        known = await conn.fetchval("SELECT write_hash FROM noise_sessions WHERE id = $1", who.session)
        if not hmac.compare_digest(known, who.hash):
            raise HTTPException(409, "this session id is taken")
        return False


STORE_RECORDS = """
    INSERT INTO noise_records AS old
      (session, id, seq, rev, kind, start_ms, end_ms, start_known, end_known, reason, deleted, record)
    SELECT $3, id, $2 + n, rev, kind, start_ms, end_ms, start_known, end_known, reason, deleted, record
    FROM ROWS FROM (jsonb_to_recordset($1::jsonb) AS (
      id uuid, rev bigint, kind text, start_ms bigint, end_ms bigint,
      start_known boolean, end_known boolean, reason text, deleted boolean, record jsonb
    )) WITH ORDINALITY AS new (id, rev, kind, start_ms, end_ms, start_known, end_known, reason, deleted, record, n)
    -- A full session takes no new records, but still closes the ones it has.
    WHERE n <= $4 OR EXISTS (SELECT FROM noise_records WHERE session = $3 AND id = new.id)
    ON CONFLICT (session, id) DO UPDATE SET
      (seq, rev, kind, start_ms, end_ms, start_known, end_known, reason, deleted, record, updated_at) =
      (excluded.seq, excluded.rev, excluded.kind, excluded.start_ms, excluded.end_ms,
       excluded.start_known, excluded.end_known, excluded.reason, excluded.deleted, excluded.record, now())
    WHERE excluded.rev > old.rev
    RETURNING seq, xmax = 0 AS is_new
"""

STORE_STATUS = """
    UPDATE noise_sessions SET
      status_seq = CASE WHEN $2 THEN $3 ELSE status_seq END,
      since = CASE WHEN $2 THEN clock_timestamp() ELSE since END,
      status_rev = $4, listening = $5, reason = $6,
      ended_at = CASE WHEN $7 THEN clock_timestamp() END,
      last_seen = clock_timestamp(),
      clock_offset_ms = (extract(epoch FROM clock_timestamp()) * 1000)::bigint - $8
    WHERE id = $1
"""


async def store(who: Writer, batch: Batch) -> dict:
    newest: dict[UUID, Record] = {}
    for r in batch.records:
        if r.id not in newest or r.rev > newest[r.id].rev:
            newest[r.id] = r

    async with db.reporting(), db.pooled() as conn, conn.transaction():
        # Queue up behind any other writer. See schema.sql.
        session = await conn.fetchrow("SELECT * FROM noise_sessions WHERE id = $1 FOR UPDATE", who.session)
        if session is None:
            raise HTTPException(404, "no such session: register it first")
        if not hmac.compare_digest(session["write_hash"], who.hash):
            raise HTTPException(403, "wrong write token")
        before = seq = session["seq"]

        changed = []
        if newest:
            rows = json.dumps([r.model_dump(mode="json") for r in newest.values()])
            room = config.MAX_RECORDS - session["records"]
            changed = await conn.fetch(STORE_RECORDS, rows, seq, who.session, room)
            seq = max([seq, *(r["seq"] for r in changed)])

        # Records may still arrive after the end, but the end is final.
        s = batch.status
        heard = s is not None and s.rev > session["status_rev"] and session["ended_at"] is None
        if heard:
            news = s.ended or (session["listening"], session["reason"]) != (s.listening, s.reason)
            seq += news
            await conn.execute(STORE_STATUS, who.session, news, seq, s.rev, s.listening, s.reason, s.ended, s.sent_ms)

        if seq != before:
            added = sum(r["is_new"] for r in changed)
            await conn.execute("UPDATE noise_sessions SET seq = $2, records = records + $3 WHERE id = $1", who.session, seq, added)
        if seq != before or heard:
            # Delivered on commit. 'heard' only puts off the moment at which
            # waiting polls give the listener up for dead.
            await conn.execute("SELECT pg_notify($1, $2)", db.channel(who.session), "changed" if seq != before else "heard")
    return {"ok": True, "stored": len(changed)}
