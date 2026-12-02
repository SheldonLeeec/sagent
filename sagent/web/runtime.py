"""In-process task runtime.

A task owns its event history, its subscribers, and any approvals waiting for
a human.

History is what makes reconnect work. Before this, every event went into one
queue: two clients split the stream between them, and a client that dropped
lost whatever it missed. Now every event gets a sequence number, the history
stays on the task, and a client can ask for everything after its cursor.
"""

from __future__ import annotations

import queue
import threading
import uuid
from typing import Any

from ..tools.registry import Approver, ToolSpec

APPROVAL_TIMEOUT = 300


class Task:
    def __init__(self, approval_timeout: int = APPROVAL_TIMEOUT) -> None:
        self.history: list[dict[str, Any]] = []
        self.subscribers: list[queue.Queue[dict[str, Any]]] = []
        self.done = False
        self.session_id = ""
        self.approval_timeout = approval_timeout

        self.gates: dict[str, threading.Event] = {}
        self.gate_meta: dict[str, dict[str, Any]] = {}
        self.answers: dict[str, bool] = {}
        self._lock = threading.Lock()

    # --------------------------------------------------------------- events

    def emit(
        self,
        type_: str,
        payload: dict[str, Any] | None = None,
        tokens_in: int = 0,
        tokens_out: int = 0,
    ) -> None:
        with self._lock:
            item = {
                "seq": len(self.history) + 1,
                "type": type_,
                "payload": payload or {},
                "tokens_in": tokens_in,
                "tokens_out": tokens_out,
            }
            self.history.append(item)
            if type_ == "done":
                self.done = True
            for channel in self.subscribers:
                channel.put(item)

    def subscribe(
        self, since: int = 0
    ) -> tuple[list[dict[str, Any]], queue.Queue[dict[str, Any]], bool]:
        """Replay from the cursor, then keep listening. Returns (backlog, channel, finished)."""
        with self._lock:
            backlog = self.history[max(0, since) :]
            finished = self.done
            channel: queue.Queue[dict[str, Any]] = queue.Queue()
            if not finished:
                self.subscribers.append(channel)
        return backlog, channel, finished

    def unsubscribe(self, channel: queue.Queue[dict[str, Any]]) -> None:
        with self._lock:
            if channel in self.subscribers:
                self.subscribers.remove(channel)

    def snapshot(self, since: int = 0) -> tuple[list[dict[str, Any]], bool]:
        with self._lock:
            return self.history[max(0, since) :], self.done

    # ------------------------------------------------------------ approvals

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
        # kept outside the stream too, so a reloaded page can find it again
        self.gate_meta[gate_id] = meta
        self.emit("gate.requested", meta)
        return gate_id

    def wait_gate(self, gate_id: str, timeout: int | None = None) -> bool:
        event = self.gates.get(gate_id)
        if event is None:
            return False

        wait_seconds = self.approval_timeout if timeout is None else timeout
        if not event.wait(timeout=wait_seconds):
            self.emit("gate.timeout", {"gate_id": gate_id})
            self.gates.pop(gate_id, None)
            self.gate_meta.pop(gate_id, None)
            return False
        return self.answers.pop(gate_id, False)

    def resolve(self, gate_id: str, allow: bool) -> bool:
        with self._lock:
            if gate_id not in self.gates:
                return False
            self.answers[gate_id] = allow
            self.gate_meta.pop(gate_id, None)
            event = self.gates.pop(gate_id)
        event.set()
        return True

    def pending_gates(self) -> list[dict[str, Any]]:
        with self._lock:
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
