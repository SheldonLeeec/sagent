"""Tool registry with explicit risk levels.

The risk level is not decoration. It decides whether a call runs immediately,
waits for a human, or is refused outright:

    L0  read only            run
    L1  reversible write     run, record before-hash
    L2  destructive/external ask the approver
    L3  system level         ask + cooldown
    L4  forbidden            refuse, no approver can override
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import TYPE_CHECKING, Any

from pydantic import BaseModel, Field

if TYPE_CHECKING:
    from .guards import Guard


class RiskLevel(StrEnum):
    L0_READ = "L0"
    L1_WRITE = "L1"
    L2_DESTRUCTIVE = "L2"
    L3_SYSTEM = "L3"
    L4_FORBIDDEN = "L4"

    @property
    def needs_approval(self) -> bool:
        return self in (RiskLevel.L2_DESTRUCTIVE, RiskLevel.L3_SYSTEM)


class ToolContext(BaseModel):
    workspace: Path
    allow_outside: bool = False


class ToolSpec(BaseModel):
    name: str
    description: str
    parameters: dict[str, Any] = Field(default_factory=dict)
    risk: RiskLevel = RiskLevel.L0_READ


class ToolResult(BaseModel):
    ok: bool
    output: str = ""
    error: str = ""
    risk: RiskLevel = RiskLevel.L0_READ
    changed_files: list[str] = Field(default_factory=list)
    duration_ms: int = 0
    denied: bool = False
    blocked_by: str = ""

    def as_observation(self) -> str:
        if not self.ok:
            return f"ERROR: {self.error or 'tool failed'}"
        return self.output


Handler = Callable[[dict[str, Any], ToolContext], str]
Approver = Callable[[ToolSpec, dict[str, Any]], bool]


@dataclass
class Tool:
    spec: ToolSpec
    handler: Handler


class ToolRegistry:
    def __init__(self) -> None:
        self._tools: dict[str, Tool] = {}
        self._guards: list[Guard] = []

    def add_guard(self, guard: Guard) -> None:
        self._guards.append(guard)

    def guards(self) -> list[str]:
        return [guard.name for guard in self._guards]

    def register(self, spec: ToolSpec, handler: Handler) -> None:
        if spec.name in self._tools:
            raise ValueError(f"tool already registered: {spec.name}")
        self._tools[spec.name] = Tool(spec=spec, handler=handler)

    def get(self, name: str) -> Tool | None:
        return self._tools.get(name)

    def names(self) -> list[str]:
        return sorted(self._tools)

    def specs(self, allowed: list[str] | None = None) -> list[ToolSpec]:
        specs = [t.spec for t in self._tools.values()]
        if allowed is not None:
            allow = set(allowed)
            specs = [s for s in specs if s.name in allow]
        return sorted(specs, key=lambda s: s.name)

    def as_openai_tools(self, allowed: list[str] | None = None) -> list[dict[str, Any]]:
        return [
            {
                "type": "function",
                "function": {
                    "name": s.name,
                    "description": s.description,
                    "parameters": s.parameters,
                },
            }
            for s in self.specs(allowed)
        ]

    def invoke(
        self,
        name: str,
        arguments: dict[str, Any],
        ctx: ToolContext,
        allowed: list[str] | None = None,
        approver: Approver | None = None,
    ) -> ToolResult:
        started = time.perf_counter()
        tool = self.get(name)
        if tool is None:
            return ToolResult(ok=False, error=f"unknown tool: {name}")

        if allowed is not None and name not in allowed:
            return ToolResult(
                ok=False, error=f"tool {name!r} not permitted for this role", risk=tool.spec.risk
            )

        if tool.spec.risk is RiskLevel.L4_FORBIDDEN:
            return ToolResult(
                ok=False, error="refused: forbidden tool", risk=tool.spec.risk, denied=True
            )

        # guards run before approval: a clearly dangerous call is refused
        # outright rather than bothering the user with a pointless prompt
        for guard in self._guards:
            reason = guard.check(tool.spec, arguments, ctx)
            if reason:
                return ToolResult(
                    ok=False,
                    error=f"巡警拦截：{reason}",
                    risk=tool.spec.risk,
                    denied=True,
                    blocked_by=guard.name,
                )

        if tool.spec.risk.needs_approval:
            if approver is None or not approver(tool.spec, arguments):
                return ToolResult(
                    ok=False,
                    error=f"denied: {tool.spec.risk} action requires human approval",
                    risk=tool.spec.risk,
                    denied=True,
                )

        try:
            output = tool.handler(arguments, ctx)
            ok, error = True, ""
        except Exception as exc:  # noqa: BLE001 - surfaced to the model as observation
            output, ok, error = "", False, f"{type(exc).__name__}: {exc}"

        changed = [s for s in (arguments.get("path"),) if s and name == "write_file"]
        return ToolResult(
            ok=ok,
            output=output,
            error=error,
            risk=tool.spec.risk,
            changed_files=changed,
            duration_ms=int((time.perf_counter() - started) * 1000),
        )
