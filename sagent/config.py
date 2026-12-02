"""Runtime settings.

Every field has a default so the thing runs without any configuration.
Real deployments override via environment variables later.
"""

from __future__ import annotations

import os
from pathlib import Path

from pydantic import BaseModel, Field


def load_dotenv(path: Path | None = None) -> None:
    """Read KEY=value lines from .env into os.environ.

    Deliberately dependency-free. Existing environment variables win, so
    `DEEPSEEK_API_KEY=xxx sagent chat ...` still overrides the file.
    """
    target = path or Path.cwd() / ".env"
    if not target.exists():
        return
    for line in target.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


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


class AppConfig(BaseModel):
    """User-facing configuration, edited from the app's settings panel.

    Deliberately separate from .env: keys are entered in the UI, stored under
    .sagent/ (git-ignored), and never echoed back in full.
    """

    provider: str = "mock"
    keys: dict[str, str] = Field(default_factory=dict)
    models: dict[str, str] = Field(default_factory=dict)


def user_data_dir() -> Path:
    """Config and skills live per-user, so every project and the packaged
    build share the same API keys and learned skills."""
    return Path.home() / ".sagent"


def app_config_path() -> Path:
    return user_data_dir() / "config.json"


def load_app_config() -> AppConfig:
    path = app_config_path()
    if not path.exists():
        return AppConfig()
    try:
        return AppConfig.model_validate_json(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001 - a broken config should not brick the app
        return AppConfig()


def save_app_config(config: AppConfig) -> None:
    path = app_config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(config.model_dump_json(indent=2), encoding="utf-8")


def mask_secret(value: str) -> str:
    if not value:
        return ""
    if len(value) <= 10:
        return "已设置"
    return f"{value[:4]}…{value[-4:]}"
