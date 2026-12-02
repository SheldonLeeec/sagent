"""Flow persistence.

<root>/<flow_id>/
    flow.json       the spec, so a run can be understood later
    events.jsonl    append-only history
    artifacts/      files the flow produced
    report.md       closing report
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

from ..events import Event, EventLog
from .models import FlowSpec


class FlowStore:
    def __init__(
        self, root: Path, flow_id: str, on_event: Callable[[Event], None] | None = None
    ) -> None:
        self.dir = root / flow_id
        self.artifacts = self.dir / "artifacts"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.artifacts.mkdir(parents=True, exist_ok=True)
        self.log = EventLog(self.dir / "events.jsonl", on_event=on_event)

    @property
    def spec_path(self) -> Path:
        return self.dir / "flow.json"

    @property
    def report_path(self) -> Path:
        return self.dir / "report.md"

    def save_spec(self, spec: FlowSpec) -> None:
        self.spec_path.write_text(spec.model_dump_json(indent=2), encoding="utf-8")

    def write_report(self, text: str) -> Path:
        self.report_path.write_text(text, encoding="utf-8")
        return self.report_path
