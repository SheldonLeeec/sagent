"""Runtime settings.

Every field has a default so the thing runs without any configuration.
Real deployments override via environment variables later.
"""

from __future__ import annotations

from pathlib import Path

from pydantic import BaseModel, Field


class Settings(BaseModel):
    workspace: Path = Field(default_factory=Path.cwd)
    data_dir: Path = Field(default_factory=lambda: Path.cwd() / ".sagent")

    default_model: str = "mock"

    # single agent
    max_turns: int = 40
    max_tokens_per_turn: int = 8000

    @property
    def rooms_dir(self) -> Path:
        return self.data_dir / "rooms"

    @property
    def sessions_dir(self) -> Path:
        return self.data_dir / "sessions"

    def ensure_dirs(self) -> None:
        self.rooms_dir.mkdir(parents=True, exist_ok=True)
        self.sessions_dir.mkdir(parents=True, exist_ok=True)


def load_settings(**overrides) -> Settings:
    return Settings(**overrides)
