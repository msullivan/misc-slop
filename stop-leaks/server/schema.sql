-- Safe to apply again:
--   psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -1 -f server/schema.sql

-- One recording, from pressing start to pressing stop. Never deleted.
--
-- Whoever writes to a session locks its row first, and holds the lock until
-- commit. That makes seq increase in commit order: whoever can see seq N can
-- see everything up to N, and a monitor's cursor cannot pass over a change that
-- commits late. (A Postgres sequence would not give that.)
CREATE TABLE IF NOT EXISTS noise_sessions (
  id              text PRIMARY KEY,
  write_hash      bytea NOT NULL,  -- SHA-256 of the write token
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_ms      bigint NOT NULL, -- UTC epoch ms, device clock
  seq             bigint NOT NULL DEFAULT 1,
  records         integer NOT NULL DEFAULT 0,
  ended_at        timestamptz,     -- the user pressed stop, and that is final
  -- The listener, as it last described itself.
  status_seq      bigint NOT NULL DEFAULT 1, -- seq at the last change of listening, reason or ended_at
  status_rev      bigint NOT NULL DEFAULT -1,
  listening       boolean NOT NULL DEFAULT false,
  reason          text DEFAULT 'starting',   -- why not listening
  since           timestamptz NOT NULL DEFAULT now(),
  last_seen       timestamptz NOT NULL DEFAULT now(),
  clock_offset_ms bigint NOT NULL -- server clock minus device clock
);

CREATE TABLE IF NOT EXISTS noise_records (
  session     text NOT NULL REFERENCES noise_sessions,
  id          uuid NOT NULL,
  seq         bigint NOT NULL,  -- noise_sessions.seq at the last change
  rev         bigint NOT NULL,  -- from the device, higher is newer
  kind        text NOT NULL CHECK (kind IN ('noise', 'gap', 'note')),
  start_ms    bigint NOT NULL,  -- UTC epoch ms, device clock
  end_ms      bigint,           -- null while open
  start_known boolean,
  end_known   boolean,          -- false: still going on at end_ms, real end unknown
  reason      text,
  deleted     boolean NOT NULL DEFAULT false, -- the listener took it back: a false start
  record      jsonb NOT NULL,   -- as the listener page stores it
  received_at timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session, id)
);
CREATE INDEX IF NOT EXISTS noise_records_seq ON noise_records (session, seq);
