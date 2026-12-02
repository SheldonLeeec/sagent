"""HTTP surface.

Each handler does three things only: parse the request, call a service,
serialize the result. If you find yourself starting a thread or writing a file
here, it belongs in services.py instead.
"""

from __future__ import annotations

import json
import queue
from typing import Any

from fastapi import APIRouter, HTTPException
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


@router.post("/api/chat")
def start_chat(request: ChatRequest) -> dict[str, str]:
    task_id = services.start_conversation(request.message, request.provider, request.session_id)
    return {"task_id": task_id}


@router.get("/api/stream/{task_id}")
def stream(task_id: str) -> StreamingResponse:
    task = runtime.TASKS.get(task_id)

    def generate():
        if task is None:
            yield 'data: {"type":"error","payload":{"message":"unknown task"}}\n\n'
            return
        while True:
            try:
                item = task.queue.get(timeout=SSE_KEEPALIVE_SECONDS)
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


# ------------------------------------------------------------------- council


class CouncilRequest(BaseModel):
    objective: str
    provider: str | None = None


@router.post("/api/council/start")
def start_council(request: CouncilRequest) -> dict[str, str]:
    task_id = services.start_council(request.objective, request.provider)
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
