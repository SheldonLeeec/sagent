"""Local web client.

The browser is the UI; everything else is the same agent core the CLI uses.
Requests are streamed over SSE so the user watches tools run instead of
staring at a spinner.
"""

from __future__ import annotations

import json
import queue
import re
import threading
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from ..agent.core import Agent, AgentConfig
from ..agent.session import Session
from ..config import (
    load_app_config,
    load_dotenv,
    load_settings,
    mask_secret,
    save_app_config,
    user_data_dir,
)
from ..events import Event, EventLog
from ..providers import PRESETS, get_provider
from ..providers.base import Message
from ..skills import SkillStore, build_distill_prompt, parse_distilled
from ..tools.builtin import build_default_registry
from ..tools.registry import ToolSpec

STATIC_DIR = Path(__file__).parent / "static"
APPROVAL_TIMEOUT = 300
SESSION_ID = re.compile(r"^s_[0-9a-f]{8}$")

app = FastAPI(title="Sagent", docs_url=None, redoc_url=None)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


class Task:
    def __init__(self) -> None:
        self.queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self.gates: dict[str, threading.Event] = {}
        self.gate_meta: dict[str, dict[str, Any]] = {}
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

        meta = {
            "gate_id": gate_id,
            "tool": spec.name,
            "args": args,
            "risk": str(spec.risk),
            "description": spec.description,
        }
        # kept outside the queue too, so a reloaded page can still find it
        task.gate_meta[gate_id] = meta
        task.queue.put({"type": "gate.requested", "payload": meta})

        answered = event.wait(timeout=APPROVAL_TIMEOUT)
        if not answered:
            task.queue.put({"type": "gate.timeout", "payload": {"gate_id": gate_id}})
            task.gates.pop(gate_id, None)
            task.gate_meta.pop(gate_id, None)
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


class SettingsPayload(BaseModel):
    provider: str | None = None
    keys: dict[str, str] | None = None
    models: dict[str, str] | None = None


@app.get("/api/settings")
def read_settings() -> dict[str, Any]:
    config = load_app_config()
    return {
        "provider": config.provider,
        "models": config.models,
        "keys": {name: mask_secret(config.keys.get(name, "")) for name in PRESETS},
        "configured": {name: bool(config.keys.get(name)) for name in PRESETS},
        "providers": list(PRESETS),
        "defaults": {name: cfg["model"] for name, cfg in PRESETS.items()},
    }


@app.put("/api/settings")
def write_settings(payload: SettingsPayload) -> dict[str, bool]:
    config = load_app_config()

    if payload.provider:
        config.provider = payload.provider

    for name, value in (payload.keys or {}).items():
        if name not in PRESETS:
            continue
        value = value.strip()
        if not value:
            continue  # empty string means "leave unchanged"
        if value == "__clear__":
            config.keys.pop(name, None)
        else:
            config.keys[name] = value

    for name, value in (payload.models or {}).items():
        if name not in PRESETS:
            continue
        value = value.strip()
        if value:
            config.models[name] = value
        else:
            config.models.pop(name, None)

    save_app_config(config)
    return {"ok": True}


def _distill_skill(provider_name: str, task: str, tools: list[str], output: str) -> None:
    """Turn a successful run into a reusable skill. Best effort, never blocks."""
    try:
        provider = get_provider(provider_name)
        response = provider.chat(
            [
                Message.system("你在整理可复用的操作经验。只输出要求的 markdown，不要多余的话。"),
                Message.user(build_distill_prompt(task, tools, output)),
            ]
        )
        parsed = parse_distilled(response.content)
        if not parsed:
            return
        name, when, body = parsed
        store = SkillStore(user_data_dir() / "skills")
        store.save(name, when, body, tools)
    except Exception:  # noqa: BLE001 - distillation must never break a conversation
        return


@app.get("/api/skills")
def list_skills() -> list[dict[str, Any]]:
    settings = load_settings()
    store = SkillStore(user_data_dir() / "skills")
    return [
        {
            "name": skill.name,
            "when": skill.when,
            "tools": skill.tools,
            "uses": skill.uses,
            "created": skill.created,
        }
        for skill in store.all()
    ]


@app.get("/api/sessions")
def list_sessions() -> list[dict[str, Any]]:
    """Recent conversations, newest first. Titles come from the first user message."""
    settings = load_settings()
    if not settings.sessions_dir.exists():
        return []

    files = sorted(
        settings.sessions_dir.glob("s_*.json"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )[:40]

    items: list[dict[str, Any]] = []
    for path in files:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        messages = data.get("messages") or []
        first = next((m.get("content", "") for m in messages if m.get("role") == "user"), "")
        items.append(
            {
                "id": data.get("id", path.stem),
                "title": (first or "未命名对话")[:48],
                "turns": data.get("turns", 0),
                "mtime": path.stat().st_mtime,
            }
        )
    return items


@app.get("/api/sessions/{session_id}")
def read_session(session_id: str) -> dict[str, Any]:
    if not SESSION_ID.match(session_id):
        raise HTTPException(status_code=400, detail="bad session id")

    settings = load_settings()
    path = settings.sessions_dir / f"{session_id}.json"
    if not path.exists():
        raise HTTPException(status_code=404, detail="session not found")

    data = json.loads(path.read_text(encoding="utf-8"))
    messages = [
        {"role": m.get("role"), "content": m.get("content", "")}
        for m in data.get("messages", [])
        if m.get("role") in ("user", "assistant") and m.get("content")
    ]
    return {"id": data.get("id"), "turns": data.get("turns", 0), "messages": messages}


class ChatRequest(BaseModel):
    message: str
    provider: str | None = None
    session_id: str | None = None


@app.post("/api/chat")
def start_chat(request: ChatRequest) -> dict[str, str]:
    task_id = uuid.uuid4().hex[:8]
    task = Task()
    TASKS[task_id] = task

    def run() -> None:
        provider_name = request.provider or load_app_config().provider or "mock"
        try:
            provider = get_provider(provider_name)
        except Exception as exc:  # noqa: BLE001 - shown to the user verbatim
            task.queue.put({"type": "error", "payload": {"message": str(exc)}})
            task.queue.put({"type": "done", "payload": {}})
            return

        settings = load_settings()
        settings.ensure_dirs()
        skill_store = SkillStore(user_data_dir() / "skills")

        existing = None
        if request.session_id and SESSION_ID.match(request.session_id):
            path = settings.sessions_dir / f"{request.session_id}.json"
            if path.exists():
                existing = Session.load(path)

        log = EventLog(
            settings.data_dir / "events.jsonl",
            on_event=lambda event: task.queue.put(_to_client(event)),
        )
        agent = Agent(
            config=AgentConfig(model=provider_name),
            provider=provider,
            registry=build_default_registry(),
            workspace=settings.workspace,
            log=log,
            approver=_make_approver(task),
            data_dir=settings.sessions_dir,
            skills=skill_store,
        )

        try:
            result = agent.run(request.message, existing)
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
                        "skills_used": result.skills_used,
                    },
                }
            )

            # only bother distilling when the run was actually non-trivial
            if result.turns >= 3 and result.tool_calls >= 2:
                threading.Thread(
                    target=_distill_skill,
                    args=(provider_name, request.message, result.tools_used, result.output),
                    daemon=True,
                ).start()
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


@app.get("/api/gates")
def pending_gates() -> list[dict[str, Any]]:
    """Approvals still waiting. Lets a reloaded page recover its prompt."""
    items: list[dict[str, Any]] = []
    for task_id, task in TASKS.items():
        for meta in task.gate_meta.values():
            items.append({**meta, "task_id": task_id})
    return items


class Approval(BaseModel):
    gate_id: str
    allow: bool


@app.post("/api/approve")
def approve(request: Approval) -> dict[str, bool]:
    for task in TASKS.values():
        if request.gate_id in task.gates:
            task.answers[request.gate_id] = request.allow
            task.gate_meta.pop(request.gate_id, None)
            task.gates.pop(request.gate_id).set()
            return {"ok": True}
    return {"ok": False}
