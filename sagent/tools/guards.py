"""Guards: checks that sit in front of every tool call.

They belong to the tool layer on purpose. Chat, council and flow all reach the
outside world through `ToolRegistry.invoke`, so one guard here covers every
mode. Putting them in each orchestrator would guarantee that the next
orchestrator forgets.

A guard returns a reason to block, or None to allow.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Protocol

from .registry import ToolContext, ToolSpec

_SIMPLE_SHELL = re.compile(r"^[^|&;<>]*$")


class Guard(Protocol):
    name: str

    def check(self, spec: ToolSpec, args: dict, ctx: ToolContext) -> str | None: ...


class DeletionGuard:
    """Blocks shell commands that can wipe out a lot in one go.

    Deliberately conservative: it looks for patterns that are almost never
    legitimate inside an agent working directory, and refuses them without
    trying to parse the whole shell grammar.
    """

    name = "deletion"

    PATTERNS: tuple[tuple[str, str], ...] = (
        (r"\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\b", "递归强制删除"),
        (r"\brmdir\s+/s\b", "递归删除目录"),
        (r"\bdel\s+/[sq]\b", "递归静默删除"),
        (r"\b(format|mkfs)\s+[a-zA-Z]:", "格式化磁盘"),
        (r"Remove-Item[^|]*-\s*Recurse", "递归删除"),
        (r"\bshred\b", "不可恢复擦除"),
        (r">\s*/dev/sd[a-z]", "覆写块设备"),
    )

    def __init__(self, extra_patterns: tuple[str, ...] = ()) -> None:
        self._compiled = [
            (re.compile(pattern, re.IGNORECASE), label) for pattern, label in self.PATTERNS
        ]
        self._compiled += [
            (re.compile(pattern, re.IGNORECASE), "自定义规则") for pattern in extra_patterns
        ]

    def check(self, spec: ToolSpec, args: dict, ctx: ToolContext) -> str | None:
        if spec.name != "run_shell":
            return None
        command = str(args.get("command", ""))
        for pattern, label in self._compiled:
            if pattern.search(command):
                return f"{label}（命中规则 {pattern.pattern[:40]}）"
        return None


class ScopeGuard:
    """Refuses any file operation outside the workspace."""

    name = "scope"

    def check(self, spec: ToolSpec, args: dict, ctx: ToolContext) -> str | None:
        raw = args.get("path")
        if not raw:
            return None

        target = Path(str(raw))
        if not target.is_absolute():
            target = ctx.workspace / target
        try:
            target.resolve().relative_to(ctx.workspace.resolve())
        except ValueError:
            return f"路径越界：{target}"
        return None


class NetworkGuard:
    """Flags outbound uploads issued through the shell.

    Not a security boundary — a tripwire. The point is that a human sees it
    before anything leaves the machine.
    """

    name = "network"

    PATTERNS: tuple[str, ...] = (
        r"curl\b[^|;]*(-d\b|--data|--upload-file|-F\b)",
        r"wget\b[^|;]*(--post-data|--post-file)",
        r"Invoke-WebRequest[^|;]*-Method\s+Post",
        r"Invoke-RestMethod[^|;]*-Method\s+Post",
    )

    def __init__(self) -> None:
        self._compiled = [re.compile(p, re.IGNORECASE) for p in self.PATTERNS]

    def check(self, spec: ToolSpec, args: dict, ctx: ToolContext) -> str | None:
        if spec.name != "run_shell":
            return None
        command = str(args.get("command", ""))
        for pattern in self._compiled:
            if pattern.search(command):
                return "疑似向外发送数据"
        return None


def default_guards() -> list[Guard]:
    return [ScopeGuard(), DeletionGuard(), NetworkGuard()]
