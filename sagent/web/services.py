"""Application services.

Everything that actually does work lives here: running a conversation,
distilling skills, reading sessions. HTTP handlers only translate requests
into calls and results into JSON — that boundary is what keeps the web layer
from turning into a god object.
"""

from __future__ import annotations

import json
import re
import threading
import time
import uuid
from typing import Any

from ..agent.core import Agent, AgentConfig
from ..agent.session import Session
from ..config import load_app_config, load_settings, save_app_config, user_data_dir
from ..council.engine import CouncilEngine
from ..council.templates import build_room, generic_mock_script
from ..events import Event, EventLog
from ..flow.demo import build_demo as build_flow_demo
from ..flow.engine import FlowEngine
from ..flow.templates import build_simple_flow
from ..providers import PRESETS, get_provider
from ..providers.base import ChatResponse, Message
from ..providers.mock import MockProvider
from ..roles import Role, RoleStore, apply_roles, role_or_default
from ..skills import SkillStore, build_distill_prompt, parse_distilled
from ..tools.builtin import build_default_registry
from . import runtime

SESSION_ID = re.compile(r"^s_[0-9a-f]{8}$")
MIN_TURNS_TO_DISTILL = 3
MIN_TOOLS_TO_DISTILL = 2


def skill_store() -> SkillStore:
    return SkillStore(user_data_dir() / "skills")


# --------------------------------------------------------------- conversation


def start_conversation(
    message: str,
    provider_name: str | None,
    session_id: str | None,
    role_id: str | None = None,
) -> str:
    task_id, task = runtime.create()
    threading.Thread(
        target=_run_conversation,
        args=(task, message, provider_name, session_id, role_id),
        daemon=True,
    ).start()
    return task_id


def _forward(task: "runtime.Task", event: Event) -> None:
    """EventLog -> Task stream. Sequence numbers are assigned by the task."""
    task.emit(
        event.type.value,
        event.payload,
        tokens_in=event.tokens_in,
        tokens_out=event.tokens_out,
    )


def _run_conversation(
    task: runtime.Task,
    message: str,
    provider_name: str | None,
    session_id: str | None,
    role_id: str | None = None,
) -> None:
    resolved = provider_name or load_app_config().provider or "mock"
    try:
        provider = get_provider(resolved)
    except Exception as exc:  # noqa: BLE001 - surfaced to the user verbatim
        task.emit("error", {"message": str(exc)})
        task.emit("done")
        return

    settings = load_settings()
    settings.ensure_dirs()

    existing = None
    if session_id and SESSION_ID.match(session_id):
        path = settings.sessions_dir / f"{session_id}.json"
        if path.exists():
            existing = Session.load(path)

    log = EventLog(
        settings.data_dir / "events.jsonl",
        on_event=lambda event: _forward(task, event),
    )
    role = role_or_default(role_store(), role_id)

    agent = Agent(
        config=AgentConfig(
            name=role.name,
            model=resolved,
            system_prompt=role.system_prompt(),
            tools=role.tools,
        ),
        provider=provider,
        registry=build_default_registry(),
        workspace=settings.workspace,
        log=log,
        approver=task.make_approver(),
        data_dir=settings.sessions_dir,
        skills=skill_store(),
    )

    try:
        result = agent.run(message, existing)
        task.session_id = result.session_id
        task.emit(
            "result",
            {
                "output": result.output,
                "turns": result.turns,
                "tool_calls": result.tool_calls,
                "tokens": result.tokens_in + result.tokens_out,
                "stopped": result.stopped_reason,
                "session_id": result.session_id,
                "skills_used": result.skills_used,
            },
        )
        # only a run that actually finished counts as a learned skill;
        # a budget-exhausted attempt is not a success to imitate
        if (
            result.stopped_reason == "completed"
            and result.turns >= MIN_TURNS_TO_DISTILL
            and result.tool_calls >= MIN_TOOLS_TO_DISTILL
        ):
            threading.Thread(
                target=distill_skill,
                args=(resolved, message, result.tools_used, result.output),
                daemon=True,
            ).start()
    except Exception as exc:  # noqa: BLE001
        task.emit("error", {"message": f"{type(exc).__name__}: {exc}"})
    finally:
        task.emit("done")


# -------------------------------------------------------------------- council


def start_council(
    objective: str, provider_name: str | None, participants: list[str] | None = None,
    deliberation: bool = False,
) -> str:
    task_id, task = runtime.create()
    threading.Thread(
        target=_run_council,
        args=(task, objective, provider_name, participants, deliberation),
        daemon=True,
    ).start()
    return task_id


def _run_council(
    task: runtime.Task,
    objective: str,
    provider_name: str | None,
    participants: list[str] | None,
    deliberation: bool,
) -> None:
    resolved = provider_name or load_app_config().provider or "mock"

    try:
        settings = load_settings()
        settings.ensure_dirs()

        spec = build_room(
            objective,
            participants,
            settings.workspace,
            f"room_{uuid.uuid4().hex[:6]}",
        )
        spec.deliberation = deliberation

        if resolved == "mock":
            def factory(seat):  # noqa: ANN001
                def respond(messages):
                    if messages[0].content.startswith("你是独立复核席"):
                        return ChatResponse(content=json.dumps({
                            "approved": True,
                            "rationale": "模拟复核通过，用于演示事件和报告。",
                            "next_step": "切换真实模型后复核实际资料。",
                        }, ensure_ascii=False))
                    return ChatResponse(content=generic_mock_script(seat.name, rounds=1)[0])

                return MockProvider(script=[respond])
        else:

            def factory(seat):  # noqa: ANN001
                return get_provider(resolved)

        engine = CouncilEngine(
            spec=spec,
            registry=build_default_registry(),
            provider_factory=factory,
            approver=task.make_approver(),
            root=settings.rooms_dir,
            on_event=lambda event: _forward(task, event),
        )
        result = engine.run()
        task.emit(
            "council.result",
            {
                "room_id": result.room_id,
                "achieved": result.achieved,
                "rounds": len(result.rounds),
                "tokens": result.tokens_in,
                "stopped": result.stopped_reason,
                "report": result.report_path,
                "minutes": engine.store.report_path.read_text(encoding="utf-8"),
                "subgoals": [{"desc": s.desc, "done": s.done} for s in result.subgoals],
            },
        )
    except Exception as exc:  # noqa: BLE001 - surfaced to the user verbatim
        task.emit("error", {"message": f"{type(exc).__name__}: {exc}"})
    finally:
        task.emit("done")


# ----------------------------------------------------------------------- flow


def start_flow(objective: str, provider_name: str | None) -> str:
    task_id, task = runtime.create()
    threading.Thread(
        target=_run_flow, args=(task, objective, provider_name), daemon=True
    ).start()
    return task_id


def _run_flow(task: runtime.Task, objective: str, provider_name: str | None) -> None:
    resolved = provider_name or load_app_config().provider or "mock"

    try:
        settings = load_settings()
        settings.ensure_dirs()
        flow_id = f"flow_{uuid.uuid4().hex[:6]}"

        if resolved == "mock":
            # the scripted demo only makes sense for its own objective
            spec, scripts = build_flow_demo(settings.workspace)
            spec.flow_id = flow_id
            spec.objective = objective
            providers = {
                actor_id: MockProvider(script=list(items))
                for actor_id, items in scripts.items()
            }

            def factory(actor):  # noqa: ANN001
                return providers.get(actor.id) or MockProvider()
        else:
            spec = build_simple_flow(objective, settings.workspace, flow_id)

            def factory(actor):  # noqa: ANN001
                return get_provider(resolved)

        apply_roles(spec.actors, role_store())

        engine = FlowEngine(
            spec=spec,
            registry=build_default_registry(),
            provider_factory=factory,
            approver=task.make_approver(),
            root=settings.data_dir / "flows",
            on_event=lambda event: _forward(task, event),
        )
        result = engine.run()
        task.emit(
            "flow.result",
            {
                "flow_id": result.flow_id,
                "status": str(result.status),
                "stopped": result.stopped_reason,
                "tokens": result.tokens,
                "elapsed": result.elapsed_seconds,
                "report": result.report_path,
                "nodes": {k: str(v) for k, v in result.node_states.items()},
            },
        )
    except Exception as exc:  # noqa: BLE001 - surfaced verbatim
        task.emit("error", {"message": f"{type(exc).__name__}: {exc}"})
    finally:
        task.emit("done")


# -------------------------------------------------------------------- roles


def role_store() -> RoleStore:
    return RoleStore()


def list_roles() -> list[dict[str, Any]]:
    return [role.model_dump() for role in role_store().all()]


def create_role(name: str, persona: str, tools: list[str], contract: str) -> dict[str, Any]:
    return role_store().create(name, persona, tools, contract).model_dump()


def update_role(
    role_id: str, name: str, persona: str, tools: list[str], contract: str
) -> dict[str, Any] | None:
    store = role_store()
    existing = store.get(role_id)
    if existing is None:
        return None

    updated = Role(
        id=role_id,
        name=name,
        persona=persona,
        tools=list(dict.fromkeys(tools)),
        output_contract=contract,
        version=existing.version + 1,
        created=existing.created or time.strftime("%Y-%m-%d"),
    )
    return store.save(updated).model_dump()


def delete_role(role_id: str) -> bool:
    return role_store().delete(role_id)


# -------------------------------------------------------------------- skills


def distill_skill(provider_name: str, task: str, tools: list[str], output: str) -> None:
    """Turn a successful run into a reusable skill. Best effort, never raises."""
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
        skill_store().save(name, when, body, tools)
    except Exception:  # noqa: BLE001 - distillation must never break a conversation
        return


def list_skills() -> list[dict[str, Any]]:
    return [
        {
            "name": skill.name,
            "when": skill.when,
            "tools": skill.tools,
            "uses": skill.uses,
            "created": skill.created,
        }
        for skill in skill_store().all()
    ]


# ------------------------------------------------------------------- sessions


def list_sessions() -> list[dict[str, Any]]:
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


def read_session(session_id: str) -> dict[str, Any] | None:
    if not SESSION_ID.match(session_id):
        return None
    path = load_settings().sessions_dir / f"{session_id}.json"
    if not path.exists():
        return None

    data = json.loads(path.read_text(encoding="utf-8"))
    messages = [
        {"role": m.get("role"), "content": m.get("content", "")}
        for m in data.get("messages", [])
        if m.get("role") in ("user", "assistant") and m.get("content")
    ]
    return {"id": data.get("id"), "turns": data.get("turns", 0), "messages": messages}


# ------------------------------------------------------------------- settings


def read_settings() -> dict[str, Any]:
    from ..config import mask_secret

    config = load_app_config()
    return {
        "provider": config.provider,
        "models": config.models,
        "keys": {name: mask_secret(config.keys.get(name, "")) for name in PRESETS},
        "configured": {name: bool(config.keys.get(name)) for name in PRESETS},
        "providers": list(PRESETS),
        "defaults": {name: cfg["model"] for name, cfg in PRESETS.items()},
    }


def write_settings(
    provider: str | None, keys: dict[str, str] | None, models: dict[str, str] | None
) -> None:
    config = load_app_config()

    if provider:
        config.provider = provider

    for name, value in (keys or {}).items():
        if name not in PRESETS:
            continue
        value = value.strip()
        if not value:
            continue  # empty string means "leave unchanged"
        if value == "__clear__":
            config.keys.pop(name, None)
        else:
            config.keys[name] = value

    for name, value in (models or {}).items():
        if name not in PRESETS:
            continue
        value = value.strip()
        if value:
            config.models[name] = value
        else:
            config.models.pop(name, None)

    save_app_config(config)
