"""Frozen entry point for the packaged desktop build.

PyInstaller needs a plain script it can follow; `uvicorn.run("module:app")`
would import by string and miss the bundle.
"""

from __future__ import annotations

import os
import sys

import uvicorn

from sagent.config import load_dotenv
from sagent.web.server import app


def main() -> None:
    port = int(os.environ.get("SAGENT_PORT", "8765"))
    load_dotenv()
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    main()
