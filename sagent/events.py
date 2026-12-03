"""Append-only event log.

Everything that happens — a model call, a tool invocation, a gate decision —
becomes one line here. State is always reconstructible from this file, which
is what makes resume-after-crash possible.
"""

from __future__ import annotations

import json
import time
from collections.abc import Callable
from enum import StrEnum
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field


class EventType(StrEnum):
    # agent
    SESSION_STARTED = "session.started"
    TURN_STARTED = "turn.started"
    MODEL_RESPONDED = "model.responded"
    TOOL_REQUESTED = "tool.requested"
    TOOL_COMPLETED = "tool.completed"
    TOOL_FAILED = "tool.failed"
    GATE_REQUESTED = "gate.requested"
    GATE_RESOLVED = "gate.resolved"
    SESSION_CLOSED = "session.closed"

    # council
    ROOM_CREATED = "room.created"
    ROUND_STARTED = "round.started"
    AGENDA_SET = "agenda.set"
    TURN_THINKING = "turn.thinking"
    TURN_SPOKEN = "turn.spoken"
    TURN_REJECTED = "turn.rejected"
    REVIEW_COMPLETED = "review.completed"
    DECISION_MADE = "decision.made"
    ARTIFACT_CHANGED = "artifact.changed"
    VERIFY_PASSED = "verify.passed"
    VERIFY_FAILED = "verify.failed"
    PROGRESS_SCORED = "progress.scored"
    BUDGET_WARNING = "budget.warning"
    CIRCUIT_TRIPPED = "circuit.tripped"
    ROOM_CLOSED = "room.closed"
    ROOM_ABORTED = "room.aborted"

    # flow
    FLOW_STARTED = "flow.started"
    NODE_STARTED = "node.started"
    NODE_PASSED = "node.passed"
    NODE_FAILED = "node.failed"
    NODE_ESCALATED = "node.escalated"
    GATE_OPENED = "gate.opened"
    GATE_CLOSED = "gate.closed"
    POLICE_TRIPPED = "police.tripped"
    FLOW_FINISHED = "flow.finished"
    FLOW_ABORTED = "flow.aborted"


class Event(BaseModel):
    seq: int
    ts: float = Field(default_factory=time.time)
    scope: str
    type: EventType
    payload: dict[str, Any] = Field(default_factory=dict)
    tokens_in: int = 0
    tokens_out: int = 0
    credits: int = 0


class EventLog:
    """Append-only JSONL writer plus reader.

    `on_event` lets a UI subscribe to the stream without tailing the file.
    """

    def __init__(self, path: Path, on_event: Callable[[Event], None] | None = None) -> None:
        self.path = path
        self._seq = 0
        self._on_event = on_event

    def append(
        self,
        scope: str,
        type: EventType,
        tokens_in: int = 0,
        tokens_out: int = 0,
        credits: int = 0,
        **payload: Any,
    ) -> Event:
        self._seq += 1
        event = Event(
            seq=self._seq,
            scope=scope,
            type=type,
            payload=payload,
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            credits=credits,
        )
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("a", encoding="utf-8") as fh:
            fh.write(event.model_dump_json() + "\n")
        if self._on_event is not None:
            self._on_event(event)
        return event

    def read(self) -> list[Event]:
        if not self.path.exists():
            return []
        events: list[Event] = []
        for line in self.path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line:
                events.append(Event.model_validate_json(line))
        return events

    def resume(self) -> None:
        """Restore the sequence counter so new events never collide."""
        existing = self.read()
        self._seq = existing[-1].seq if existing else 0

    def totals(self) -> dict[str, int]:
        events = self.read()
        return {
            "tokens_in": sum(e.tokens_in for e in events),
            "tokens_out": sum(e.tokens_out for e in events),
            "credits": sum(e.credits for e in events),
        }


def dump(event: Event) -> str:
    return json.dumps(event.model_dump(mode="json"), ensure_ascii=False)
