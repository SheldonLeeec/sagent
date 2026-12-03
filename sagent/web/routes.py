"""HTTP surface.

Each handler does three things only: parse the request, call a service,
serialize the result. If you find yourself starting a thread or writing a file
here, it belongs in services.py instead.
"""

from __future__ import annotations

import json
import queue
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from . import runtime, services

router = APIRouter()

SSE_KEEPALIVE_SECONDS = 20


# ---------------------------------------------------------------------- chat


class ChatRequest(BaseModel):
    message: str
    provider: str | None = None
    session_id: str | None = None
    role_id: str | None = None


@router.post("/api/chat")
def start_chat(request: ChatRequest) -> dict[str, str]:
    task_id = services.start_conversation(
        request.message, request.provider, request.session_id, request.role_id
    )
    return {"task_id": task_id}


def _sse(item: dict[str, Any]) -> str:
    data = json.dumps(item, ensure_ascii=False, default=str)
    return f"id: {item.get('seq', 0)}\ndata: {data}\n\n"


@router.get("/api/stream/{task_id}")
def stream(task_id: str, request: Request, since: int = 0) -> StreamingResponse:
    task = runtime.TASKS.get(task_id)

    cursor = since
    header = request.headers.get("last-event-id")
    if header and header.strip().isdigit():
        cursor = int(header.strip())

    def generate():
        if task is None:
            yield 'data: {"type":"error","payload":{"message":"unknown task"}}\n\n'
            return

        backlog, channel, finished = task.subscribe(cursor)
        try:
            for item in backlog:
                yield _sse(item)
            if finished:
                return

            while True:
                try:
                    item = channel.get(timeout=SSE_KEEPALIVE_SECONDS)
                except queue.Empty:
                    yield ": keep-alive\n\n"
                    continue
                yield _sse(item)
                if item.get("type") == "done":
                    return
        finally:
            task.unsubscribe(channel)

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/api/tasks/{task_id}")
def task_state(task_id: str, since: int = 0) -> dict[str, Any]:
    """Full state of a task, for clients that connect late or reconnect."""
    task = runtime.TASKS.get(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="task not found")
    events, done = task.snapshot(since)
    return {
        "task_id": task_id,
        "done": done,
        "session_id": task.session_id,
        "events": events,
        "pending_gates": task.pending_gates(),
    }


# ------------------------------------------------------------------- council


class CouncilRequest(BaseModel):
    objective: str
    provider: str | None = None
    participants: list[str] | None = None
    deliberation: bool = False


@router.post("/api/council/start")
def start_council(request: CouncilRequest) -> dict[str, str]:
    task_id = services.start_council(
        request.objective, request.provider, request.participants, request.deliberation
    )
    return {"task_id": task_id}


# ---------------------------------------------------------------------- flow


class FlowRequest(BaseModel):
    objective: str
    provider: str | None = None


@router.post("/api/flow/start")
def start_flow(request: FlowRequest) -> dict[str, str]:
    task_id = services.start_flow(request.objective, request.provider)
    return {"task_id": task_id}


# ----------------------------------------------------------------- approvals


@router.get("/api/gates")
def pending_gates() -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for task_id, task in runtime.TASKS.items():
        for meta in task.pending_gates():
            items.append({**meta, "task_id": task_id})
    return items


class Approval(BaseModel):
    gate_id: str
    allow: bool


@router.post("/api/approve")
def approve(request: Approval) -> dict[str, bool]:
    task = runtime.find_gate(request.gate_id)
    if task is None:
        return {"ok": False}
    return {"ok": task.resolve(request.gate_id, request.allow)}


# --------------------------------------------------------------------- roles


@router.get("/api/roles")
def list_roles() -> list[dict[str, Any]]:
    return services.list_roles()


class RolePayload(BaseModel):
    name: str
    persona: str
    tools: list[str] = []
    output_contract: str = ""


@router.post("/api/roles")
def create_role(payload: RolePayload) -> dict[str, Any]:
    return services.create_role(
        payload.name, payload.persona, payload.tools, payload.output_contract
    )


@router.put("/api/roles/{role_id}")
def update_role(role_id: str, payload: RolePayload) -> dict[str, Any]:
    updated = services.update_role(
        role_id, payload.name, payload.persona, payload.tools, payload.output_contract
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="role not found")
    return updated


@router.delete("/api/roles/{role_id}")
def delete_role(role_id: str) -> dict[str, bool]:
    return {"ok": services.delete_role(role_id)}


# ------------------------------------------------------------------ sessions


@router.get("/api/sessions")
def list_sessions() -> list[dict[str, Any]]:
    return services.list_sessions()


@router.get("/api/sessions/{session_id}")
def read_session(session_id: str) -> dict[str, Any]:
    data = services.read_session(session_id)
    if data is None:
        raise HTTPException(status_code=404, detail="session not found")
    return data


# -------------------------------------------------------------------- skills


@router.get("/api/skills")
def list_skills() -> list[dict[str, Any]]:
    return services.list_skills()


# ------------------------------------------------------------------ settings


@router.get("/api/settings")
def read_settings() -> dict[str, Any]:
    return services.read_settings()


class SettingsPayload(BaseModel):
    provider: str | None = None
    keys: dict[str, str] | None = None
    models: dict[str, str] | None = None


@router.put("/api/settings")
def write_settings(payload: SettingsPayload) -> dict[str, bool]:
    services.write_settings(payload.provider, payload.keys, payload.models)
    return {"ok": True}


@router.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
