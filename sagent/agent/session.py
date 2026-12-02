"""Session state — small enough to serialize, complete enough to resume."""

from __future__ import annotations

import json
import uuid
from pathlib import Path

from pydantic import BaseModel, Field

from ..providers.base import Message


class Session(BaseModel):
    id: str = Field(default_factory=lambda: f"s_{uuid.uuid4().hex[:8]}")
    messages: list[Message] = Field(default_factory=list)
    turns: int = 0
    tokens_in: int = 0
    tokens_out: int = 0
    open: bool = True

    @property
    def last_assistant_text(self) -> str:
        for msg in reversed(self.messages):
            if msg.role == "assistant" and msg.content.strip():
                return msg.content
        return ""

    def save(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(self.model_dump_json(indent=2), encoding="utf-8")

    @classmethod
    def load(cls, path: Path) -> "Session":
        return cls.model_validate(json.loads(path.read_text(encoding="utf-8")))
