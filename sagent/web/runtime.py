"""In-process task runtime.

One task per conversation turn. A task owns its SSE queue, its session id, and
any approvals waiting for a human. No HTTP, no model calls — so anything that
needs to test approvals can drive this directly.
"""

from __future__ import annotations

import queue
import threading
import uuid
from typing import Any

from ..tools.registry import Approver, ToolSpec

APPROVAL_TIMEOUT = 300


class Task:
    def __init__(self) -> None:
        self.queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self.gates: dict[str, threading.Event] = {}
        self.gate_meta: dict[str, dict[str, Any]] = {}
        self.answers: dict[str, bool] = {}
        self.session_id: str = ""

    def emit(self, type_: str, payload: dict[str, Any] | None = None) -> None:
        self.queue.put({"type": type_, "payload": payload or {}})

    # ---------------------------------------------------------- approvals

    def open_gate(self, spec: ToolSpec, args: dict[str, Any]) -> str:
        gate_id = uuid.uuid4().hex[:8]
        self.gates[gate_id] = threading.Event()

        meta = {
            "gate_id": gate_id,
            "tool": spec.name,
            "args": args,
            "risk": str(spec.risk),
            "description": spec.description,
        }
        # kept outside the queue too, so a reloaded page can find it again
        self.gate_meta[gate_id] = meta
        self.emit("gate.requested", meta)
        return gate_id

    def wait_gate(self, gate_id: str, timeout: int = APPROVAL_TIMEOUT) -> bool:
        event = self.gates.get(gate_id)
        if event is None:
            return False

        if not event.wait(timeout=timeout):
            self.emit("gate.timeout", {"gate_id": gate_id})
            self.gates.pop(gate_id, None)
            self.gate_meta.pop(gate_id, None)
            return False
        return self.answers.pop(gate_id, False)

    def resolve(self, gate_id: str, allow: bool) -> bool:
        if gate_id not in self.gates:
            return False
        self.answers[gate_id] = allow
        self.gate_meta.pop(gate_id, None)
        self.gates.pop(gate_id).set()
        return True

    def pending_gates(self) -> list[dict[str, Any]]:
        return list(self.gate_meta.values())

    def make_approver(self) -> Approver:
        def approver(spec: ToolSpec, args: dict[str, Any]) -> bool:
            return self.wait_gate(self.open_gate(spec, args))

        return approver


TASKS: dict[str, Task] = {}


def create() -> tuple[str, Task]:
    task_id = uuid.uuid4().hex[:8]
    task = Task()
    TASKS[task_id] = task
    return task_id, task


def find_gate(gate_id: str) -> Task | None:
    for task in TASKS.values():
        if gate_id in task.gates:
            return task
    return None
