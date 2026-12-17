"""API for stop-leaks. See SERVER.md.

pyproject.toml names `app` here as the entrypoint for Vercel, which serves
public/ without our help.
To run it locally with the pages as well: uvicorn server.dev:app
"""

import json
from typing import Annotated

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel, ValidationError

from server import config, db, ingest
from server.auth import Writer, session_id, writer
from server.poll import PollRequest, PollResponse

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

NO_STORE = {"Cache-Control": "no-store"}


@app.exception_handler(HTTPException)
async def refuse(request: Request, exc: HTTPException):
    return JSONResponse({"error": exc.detail}, exc.status_code, NO_STORE | (exc.headers or {}))


@app.exception_handler(db.Unavailable)
async def unavailable(request: Request, exc: db.Unavailable):
    return JSONResponse({"error": str(exc)}, 503, NO_STORE)


async def read_body[T: BaseModel](request: Request, model: type[T]) -> T:
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > config.MAX_BODY_BYTES:
            raise HTTPException(413, "body too large")
    try:
        return model.model_validate(json.loads(body))
    except ValidationError as e:
        # Say where, but do not echo the input.
        where = [".".join(map(str, err["loc"])) + ": " + err["msg"] for err in e.errors()[:5]]
        raise HTTPException(422, "; ".join(where)) from None
    except (ValueError, RecursionError):
        raise HTTPException(400, "not valid JSON") from None


@app.post("/api/session")
async def session(request: Request, who: Annotated[Writer, Depends(writer)]):
    """Registers a session the listener made up. Repeating it does no harm."""
    created = await ingest.register(who, await read_body(request, ingest.Registration))
    return JSONResponse({"ok": True}, 201 if created else 200, NO_STORE)


@app.post("/api/sync")
async def sync(request: Request, who: Annotated[Writer, Depends(writer)]):
    """From the listener: changed records and/or whether it is listening."""
    return JSONResponse(await ingest.store(who, await read_body(request, ingest.Batch)), headers=NO_STORE)


@app.get("/api/poll")
async def poll(session: Annotated[str, Depends(session_id)], query: Annotated[PollRequest, Query()]):
    """For monitors: what changed since `cursor`, waiting until something does."""
    return PollResponse(session, query)


# The address people type. Browsers carry the #session over a redirect.
@app.get("/monitor")
async def monitor():
    return RedirectResponse("/monitor.html")
