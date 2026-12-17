"""For running locally: the API plus the pages, which Vercel serves by itself.

uv run uvicorn server.dev:app --port 8001
"""

from pathlib import Path

from fastapi.staticfiles import StaticFiles

from server.app import app

app.mount("/", StaticFiles(directory=Path(__file__).parent.parent / "public", html=True))
