"""Room persistence.

Layout:
    <root>/<room_id>/
        room.json          immutable spec
        events.jsonl       append-only history
        checkpoint.json    minimal resume state
        artifacts/         the only thing that counts as evidence
        report.md          closing report
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

from ..events import Event, EventLog
from .models import RoomSpec


class RoomStore:
    def __init__(
        self, root: Path, room_id: str, on_event: Callable[[Event], None] | None = None
    ) -> None:
        self.dir = root / room_id
        self.artifacts = self.dir / "artifacts"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.artifacts.mkdir(parents=True, exist_ok=True)
        self.log = EventLog(self.dir / "events.jsonl", on_event=on_event)

    @property
    def spec_path(self) -> Path:
        return self.dir / "room.json"

    @property
    def checkpoint_path(self) -> Path:
        return self.dir / "checkpoint.json"

    @property
    def report_path(self) -> Path:
        return self.dir / "report.md"

    def save_spec(self, spec: RoomSpec) -> None:
        self.spec_path.write_text(spec.model_dump_json(indent=2), encoding="utf-8")

    def snapshot(self) -> dict[str, str]:
        """Hash every artifact. Two different snapshots mean the room moved."""
        result: dict[str, str] = {}
        for path in sorted(self.artifacts.rglob("*")):
            if path.is_file():
                rel = path.relative_to(self.artifacts).as_posix()
                result[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
        return result

    def changed_files(self, before: dict[str, str], after: dict[str, str]) -> list[str]:
        keys = set(before) | set(after)
        return sorted(k for k in keys if before.get(k) != after.get(k))

    def save_checkpoint(self, data: dict[str, Any]) -> None:
        self.checkpoint_path.write_text(
            json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
        )

    def load_checkpoint(self) -> dict[str, Any] | None:
        if not self.checkpoint_path.exists():
            return None
        return json.loads(self.checkpoint_path.read_text(encoding="utf-8"))

    def write_report(self, text: str) -> Path:
        self.report_path.write_text(text, encoding="utf-8")
        return self.report_path
