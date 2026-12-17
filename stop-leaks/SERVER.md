# stop-leaks server

Takes events from the listening page and passes them to monitor pages, which
wait on a long poll that Postgres `NOTIFY` wakes. FastAPI and asyncpg on Vercel,
with Neon. There is no login: each recording has a link, and whoever has the
link can watch it.

## Environment

| variable | needed | meaning |
|---|---|---|
| `DATABASE_URL` | yes | pooled connection, used for writes |
| `DATABASE_URL_UNPOOLED` | yes | direct connection, used by the long poll. `LISTEN` hears nothing through the pooler, and the server refuses to try |
| `POLL_SECONDS` | no | longest wait of a poll, default 240, at most 270 |
| `STALE_SECONDS` | no | silence after which the iPad counts as gone, default 150 |
| `KEEPALIVE_SECONDS` | no | a space is sent this often on a waiting poll, default 25 |

Vercel's Neon integration sets the first two. No secrets of our own.

## Deploying

1. Apply the schema. It is safe to repeat:
   `psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -1 -f server/schema.sql`
2. Deploy this directory as the Vercel project `stop-leaks` (`vercel deploy`,
   then `vercel deploy --prod`). `vercel.json` sets the function to 300 s, the
   Hobby maximum, in `iad1` beside the database. `pyproject.toml` names `app` in
   `server/app.py` as the entrypoint, and Vercel serves `public/` itself.
3. Check: `curl -i -H 'X-Session: 0123456789' https://<host>/api/poll` should
   answer at once with `"state": "unregistered"`. Then start a recording and
   open its link.

Production, preview and development share the one database.

To run it locally: `DATABASE_URL=... uv run uvicorn server.dev:app --port 8001`.

## Connecting the listening page

In `public/js/app.js`, add the imports, and replace the two lines that create
the database and the store:

```js
import { Sync } from '../sync.js';
import { showShare } from '../share.js';

const database = new Database();
const saved = await database.load();
store = new Store(database, saved);
const sync = new Sync({
  saved: saved.get('sync'),
  save: (state) => database.set('sync', state),
  onchange: () => {
    $('share').hidden = !sync.session;
    showShare($('share'), sync.session);
  },
});
// Before `new Recorder`, like the page's own subscription.
store.subscribe((change, detail) => sync.change(change, detail));
```

That is all. `sync.js` follows the page's own events: `session-start` makes a
session id and a write token on the device and registers them when there is a
network, `session-resume` carries on with the same ones, `session-stop` ends the
session, and `listening` / `not-listening` become its status. `sync.session` is
`{ id, text, link, startedAt }` while a recording is on, and `sync.info` says
whether sending works. The page's introduction says that nothing is sent
anywhere, which should be changed.

## API

The session id goes in the `X-Session` header, never in the address.

- `POST /api/session`, `Authorization: Bearer <write token>`,
  `{ started_ms, sent_ms }`. 201, or 200 if it exists, or 409 if the id exists
  with another token.
- `POST /api/sync`, same headers, `{ status?, records? }`. Status is
  `{ rev, sent_ms, listening, reason, ended }`. A record is `{ id, rev, kind,
  start_ms, end_ms, start_known, end_known, reason, deleted, record }`, where
  `record` is the page's own object. The higher `rev` wins, so retries and late
  arrivals do no harm. At most 50 records a request, 1 KB each, 2000 a session.
- `GET /api/poll?cursor=&state=&until_ms=`. Answers at once if anything is newer
  than `cursor` or the state differs from `state`, otherwise when that becomes
  true, at `until_ms` (server time), or after `POLL_SECONDS`. Gives `{ cursor,
  reset, more, now_ms, status, records }`. `status.state` is `unregistered`,
  `listening`, `interrupted`, `silent` or `ended`.

## Tests

They need a Postgres to create databases in, and for the last one Chrome and a
global Playwright:

```
TEST_PG=postgresql://user@host:port/postgres uv run pytest tests_server
node --test tests_server/*.test.js
TEST_PG=... uv run node tests_server/e2e.mjs
```

## Not yet seen working on Vercel and Neon

- That Vercel passes on the blanks sent during a wait, and tells the function
  when a monitor leaves. If it does not, polls still end at `POLL_SECONDS`.
- Neon closing the direct connection when it suspends. The server listens again
  up to three times, then answers with an error and the monitor backs off.
- A monitor left open holds a function instance, and Hobby includes 360 GB-hours
  of memory a month, which is about 180 hours of watching. The monitor stops by
  itself when a recording ends, or after 6 hours without hearing from the iPad.
