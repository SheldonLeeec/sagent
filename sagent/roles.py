"""Roles: a reusable worker definition.

A role is persona + allowed tools + output contract. Built-ins are templates,
not hard-coded law: the moment a user edits one, it becomes their own file and
the built-in is shadowed.

Chat, council and flow all reference the same role, so behaviour does not
drift between modes — the "reviewer" you tuned in chat is the same reviewer
that sits in a meeting.
"""

from __future__ import annotations

import re
import time
from pathlib import Path

from pydantic import BaseModel, Field

from .config import user_data_dir

TOOL_READONLY = ["read_file", "list_dir"]
TOOL_WRITER = ["read_file", "list_dir", "write_file"]
TOOL_FULL = ["read_file", "list_dir", "write_file", "run_shell"]


class Role(BaseModel):
    id: str
    name: str
    persona: str
    tools: list[str] = Field(default_factory=lambda: list(TOOL_READONLY))
    output_contract: str = ""
    version: int = 1
    builtin: bool = False
    created: str = ""

    def system_prompt(self, extra: str = "") -> str:
        parts = [f"你是「{self.name}」。", f"你的人格与职责：{self.persona}"]
        if self.output_contract:
            parts.append(f"输出要求：{self.output_contract}")
        if extra.strip():
            parts.append(extra.strip())
        return "\n".join(parts)


BUILTIN_ROLES: tuple[Role, ...] = (
    Role(
        id="general",
        name="通用助手",
        persona="务实、直接，能动手就不空谈；不确定时先查再答。",
        tools=list(TOOL_FULL),
        output_contract="结论先行，再给依据。",
        builtin=True,
    ),
    Role(
        id="architect",
        name="架构师",
        persona="保守，优先考虑兼容性和可回滚，反对没有依据的改动。",
        tools=list(TOOL_READONLY),
        output_contract="必须给出方案、风险、回滚路径。",
        builtin=True,
    ),
    Role(
        id="implementer",
        name="实现者",
        persona="务实，只做必要改动，拒绝顺手重构。",
        tools=list(TOOL_WRITER),
        output_contract="只描述本轮要落地的改动，写完就停。",
        builtin=True,
    ),
    Role(
        id="reviewer",
        name="审查者",
        persona="挑刺，专门找边界问题和缺失项，默认假设实现者有疏漏。",
        tools=list(TOOL_READONLY),
        output_contract="只输出问题清单，每条带文件或行号。",
        builtin=True,
    ),
)

_BUILTIN_BY_ID = {role.id: role for role in BUILTIN_ROLES}
_SLUG = re.compile(r"[^0-9a-zA-Z\u4e00-\u9fff]+")


def _slug(text: str) -> str:
    cleaned = _SLUG.sub("-", text).strip("-")[:40]
    return cleaned or "role"


class RoleStore:
    def __init__(self, root: Path | None = None) -> None:
        self.root = root or (user_data_dir() / "roles")
        self.root.mkdir(parents=True, exist_ok=True)

    # ------------------------------------------------------------- reading

    def _files(self) -> dict[str, Role]:
        found: dict[str, Role] = {}
        for path in sorted(self.root.glob("*.json")):
            try:
                role = Role.model_validate_json(path.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001 - a broken role file should not break the app
                continue
            found[role.id] = role
        return found

    def all(self) -> list[Role]:
        stored = self._files()
        merged: list[Role] = []
        for role in BUILTIN_ROLES:
            merged.append(stored.pop(role.id, role))
        merged.extend(sorted(stored.values(), key=lambda r: r.created, reverse=True))
        return merged

    def get(self, role_id: str) -> Role | None:
        stored = self._files()
        if role_id in stored:
            return stored[role_id]
        return _BUILTIN_BY_ID.get(role_id)

    # ------------------------------------------------------------- writing

    def save(self, role: Role) -> Role:
        existing = self.get(role.id)
        role.builtin = False
        role.created = role.created or time.strftime("%Y-%m-%d")
        if existing is not None and existing.version >= role.version:
            role.version = existing.version + 1
        else:
            role.version = max(role.version, 1)

        path = self.root / f"{_slug(role.id)}.json"
        path.write_text(role.model_dump_json(indent=2), encoding="utf-8")
        return role

    def create(self, name: str, persona: str, tools: list[str], contract: str = "") -> Role:
        base = _slug(name)
        taken = {role.id for role in self.all()}
        role_id = base
        suffix = 2
        while role_id in taken:
            role_id = f"{base}-{suffix}"
            suffix += 1

        role = Role(
            id=role_id,
            name=name,
            persona=persona,
            tools=list(dict.fromkeys(tools)),
            output_contract=contract,
            created=time.strftime("%Y-%m-%d"),
        )
        return self.save(role)

    def delete(self, role_id: str) -> bool:
        if role_id in _BUILTIN_BY_ID:
            # built-ins can be reset, not removed
            path = self.root / f"{_slug(role_id)}.json"
            if path.exists():
                path.unlink()
                return True
            return False

        path = self.root / f"{_slug(role_id)}.json"
        if path.exists():
            path.unlink()
            return True
        return False


def role_or_default(store: RoleStore, role_id: str | None) -> Role:
    if role_id:
        role = store.get(role_id)
        if role is not None:
            return role
    return _BUILTIN_BY_ID["general"]


def apply_roles(entities: list, store: RoleStore) -> None:
    """Expand role references into the entities that use them.

    Council seats and flow actors are different types, so this works by
    duck typing: anything with `role_id`, `persona` and `tools` qualifies.
    Expansion happens once, before the run, which keeps the spec
    self-contained afterwards (a session keeps the role version it started
    with, even if the role is edited later).
    """
    for entity in entities:
        role_id = getattr(entity, "role_id", None)
        if not role_id:
            continue
        role = store.get(role_id)
        if role is None:
            continue

        entity.persona = role.persona
        entity.tools = list(role.tools)
        if getattr(entity, "output_contract", None) is not None and role.output_contract:
            entity.output_contract = role.output_contract
