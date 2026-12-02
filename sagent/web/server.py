"""Local web client.

The browser is the UI; everything else is the same agent core the CLI uses.
Requests are streamed over SSE so the user watches tools run instead of
staring at a spinner.
"""

from __future__ import annotations

import json
import queue
import threading
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from ..agent.core import Agent, AgentConfig
from ..config import load_dotenv, load_settings
from ..events import Event, EventLog
from ..providers import get_provider
from ..tools.builtin import build_default_registry
from ..tools.registry import ToolSpec

STATIC_DIR = Path(__file__).parent / "static"
APPROVAL_TIMEOUT = 300

app = FastAPI(title="Sagent", docs_url=None, redoc_url=None)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


class Task:
    def __init__(self) -> None:
        self.queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self.gates: dict[str, threading.Event] = {}
        self.answers: dict[str, bool] = {}
        self.session_id: str = ""


TASKS: dict[str, Task] = {}


def _to_client(event: Event) -> dict[str, Any]:
    return {
        "type": event.type.value,
        "payload": event.payload,
        "tokens_in": event.tokens_in,
        "tokens_out": event.tokens_out,
    }


def _make_approver(task: Task):
    def approver(spec: ToolSpec, args: dict[str, Any]) -> bool:
        gate_id = uuid.uuid4().hex[:8]
        event = threading.Event()
        task.gates[gate_id] = event
        task.queue.put(
            {
                "type": "gate.requested",
                "payload": {
                    "gate_id": gate_id,
                    "tool": spec.name,
                    "args": args,
                    "risk": str(spec.risk),
                    "description": spec.description,
                },
            }
        )
        answered = event.wait(timeout=APPROVAL_TIMEOUT)
        if not answered:
            task.queue.put({"type": "gate.timeout", "payload": {"gate_id": gate_id}})
            task.gates.pop(gate_id, None)
            return False
        return task.answers.pop(gate_id, False)

    return approver


# ----------------------------------------------------------------- routes


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


class ChatRequest(BaseModel):
    message: str
    provider: str = "mock"


@app.post("/api/chat")
def start_chat(request: ChatRequest) -> dict[str, str]:
    task_id = uuid.uuid4().hex[:8]
    task = Task()
    TASKS[task_id] = task

    def run() -> None:
        try:
            provider = get_provider(request.provider)
        except Exception as exc:  # noqa: BLE001 - shown to the user verbatim
            task.queue.put({"type": "error", "payload": {"message": str(exc)}})
            task.queue.put({"type": "done", "payload": {}})
            return

        settings = load_settings()
        settings.ensure_dirs()

        log = EventLog(
            settings.data_dir / "events.jsonl",
            on_event=lambda event: task.queue.put(_to_client(event)),
        )
        agent = Agent(
            config=AgentConfig(model=request.provider),
            provider=provider,
            registry=build_default_registry(),
            workspace=settings.workspace,
            log=log,
            approver=_make_approver(task),
            data_dir=settings.sessions_dir,
        )

        try:
            result = agent.run(request.message)
            task.session_id = result.session_id
            task.queue.put(
                {
                    "type": "result",
                    "payload": {
                        "output": result.output,
                        "turns": result.turns,
                        "tool_calls": result.tool_calls,
                        "tokens": result.tokens_in + result.tokens_out,
                        "stopped": result.stopped_reason,
                        "session_id": result.session_id,
                    },
                }
            )
        except Exception as exc:  # noqa: BLE001
            task.queue.put({"type": "error", "payload": {"message": f"{type(exc).__name__}: {exc}"}})
        finally:
            task.queue.put({"type": "done", "payload": {}})

    threading.Thread(target=run, daemon=True).start()
    return {"task_id": task_id}


@app.get("/api/stream/{task_id}")
def stream(task_id: str) -> StreamingResponse:
    task = TASKS.get(task_id)

    def generate():
        if task is None:
            yield 'data: {"type":"error","payload":{"message":"unknown task"}}\n\n'
            return
        while True:
            try:
                item = task.queue.get(timeout=20)
            except queue.Empty:
                yield ": keep-alive\n\n"
                continue
            yield "data: " + json.dumps(item, ensure_ascii=False, default=str) + "\n\n"
            if item.get("type") == "done":
                break

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


class Approval(BaseModel):
    gate_id: str
    allow: bool


@app.post("/api/approve")
def approve(request: Approval) -> dict[str, bool]:
    for task in TASKS.values():
        if request.gate_id in task.gates:
            task.answers[request.gate_id] = request.allow
            task.gates.pop(request.gate_id).set()
            return {"ok": True}
    return {"ok": False}
