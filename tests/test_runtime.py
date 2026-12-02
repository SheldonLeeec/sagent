"""Runtime behaviour: event history, resume, and approvals.

These are the two things an external review flagged as broken, so they get
their own tests rather than being buried in an integration run.
"""

from __future__ import annotations

import threading
import time
from pathlib import Path

from sagent.tools.builtin import build_default_registry
from sagent.tools.registry import ToolContext
from sagent.web.runtime import Task


def test_events_get_sequence_numbers() -> None:
    task = Task()
    task.emit("a")
    task.emit("b", {"x": 1})

    assert [item["seq"] for item in task.history] == [1, 2]
    assert task.history[1]["payload"] == {"x": 1}


def test_subscribe_replays_from_cursor() -> None:
    task = Task()
    task.emit("a")
    task.emit("b")
    task.emit("c")

    backlog, channel, finished = task.subscribe(1)

    assert [item["type"] for item in backlog] == ["b", "c"]
    assert finished is False
    task.unsubscribe(channel)


def test_subscribe_after_done_returns_everything_and_marks_finished() -> None:
    task = Task()
    task.emit("a")
    task.emit("done")

    backlog, _channel, finished = task.subscribe(0)

    assert finished is True
    assert [item["type"] for item in backlog] == ["a", "done"]


def test_two_subscribers_both_receive_events() -> None:
    """The old single-queue design split events between clients."""
    task = Task()
    _backlog_a, channel_a, _ = task.subscribe()
    _backlog_b, channel_b, _ = task.subscribe()

    task.emit("x")

    assert channel_a.get(timeout=1)["type"] == "x"
    assert channel_b.get(timeout=1)["type"] == "x"


def test_approver_allows_when_human_agrees(tmp_path: Path) -> None:
    task = Task()

    def approve_when_asked() -> None:
        for _ in range(200):
            pending = task.pending_gates()
            if pending:
                task.resolve(pending[0]["gate_id"], True)
                return
            time.sleep(0.01)

    threading.Thread(target=approve_when_asked, daemon=True).start()

    registry = build_default_registry()
    result = registry.invoke(
        "run_shell",
        {"command": "echo ok"},
        ToolContext(workspace=tmp_path),
        approver=task.make_approver(),
    )

    assert result.ok is True, result.error
    assert "ok" in result.output


def test_approver_denies_without_a_human(tmp_path: Path) -> None:
    task = Task(approval_timeout=1)

    registry = build_default_registry()
    result = registry.invoke(
        "run_shell",
        {"command": "echo ok"},
        ToolContext(workspace=tmp_path),
        approver=task.make_approver(),
    )

    assert result.ok is False
    assert result.denied is True
