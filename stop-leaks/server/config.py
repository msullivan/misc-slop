import os

# How long a poll may wait. Vercel ends a function at 300 s on the Hobby plan,
# and connecting to a sleeping database needs some of that.
POLL_SECONDS = min(270.0, float(os.environ.get("POLL_SECONDS", 240)))
# The listener reports once a minute. Silent for longer than this: presumed dead.
STALE_SECONDS = float(os.environ.get("STALE_SECONDS", 150))
# A space is sent this often while a poll waits. See poll.py.
KEEPALIVE_SECONDS = float(os.environ.get("KEEPALIVE_SECONDS", 25))

PAGE = 200  # records in one poll response

MAX_BODY_BYTES = 128 * 1024
MAX_BATCH = 50
MAX_RECORD_BYTES = 1024  # real ones are about 250
MAX_RECORDS = 2000  # in a session
