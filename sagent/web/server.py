"""App assembly: static files and the router. Nothing else lives here.

Layering, for whoever reads this next:
    routes.py    HTTP only — parse, delegate, serialize
    services.py  the actual work (conversations, skills, settings)
    runtime.py   in-process task state and approvals
"""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .routes import router

STATIC_DIR = Path(__file__).parent / "static"

app = FastAPI(title="Sagent", docs_url=None, redoc_url=None)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
app.include_router(router)


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")
