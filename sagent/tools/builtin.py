"""Built-in tools. Small on purpose — each one is a capability the model can lean on."""

from __future__ import annotations

import subprocess
from pathlib import Path

from .guards import default_guards
from .registry import RiskLevel, ToolContext, ToolRegistry, ToolSpec

MAX_READ_CHARS = 20_000
MAX_SHELL_CHARS = 12_000


def _resolve(raw: str, ctx: ToolContext) -> Path:
    path = Path(raw)
    if not path.is_absolute():
        path = ctx.workspace / path
    path = path.resolve()
    if not ctx.allow_outside:
        try:
            path.relative_to(ctx.workspace.resolve())
        except ValueError as exc:
            raise PermissionError(f"path outside workspace: {path}") from exc
    return path


def read_file(args: dict, ctx: ToolContext) -> str:
    path = _resolve(args["path"], ctx)
    if not path.is_file():
        raise FileNotFoundError(f"not a file: {path}")
    text = path.read_text(encoding="utf-8", errors="replace")
    if len(text) > MAX_READ_CHARS:
        head = text[: MAX_READ_CHARS // 2]
        tail = text[-MAX_READ_CHARS // 2 :]
        return f"{head}\n\n... [{len(text) - MAX_READ_CHARS} chars truncated] ...\n\n{tail}"
    return text


def list_dir(args: dict, ctx: ToolContext) -> str:
    path = _resolve(args.get("path", "."), ctx)
    if not path.is_dir():
        raise NotADirectoryError(f"not a directory: {path}")
    limit = int(args.get("limit", 200))
    entries = sorted(path.iterdir(), key=lambda p: (p.is_file(), p.name.lower()))[:limit]
    lines = [f"{'dir ' if p.is_dir() else 'file'}  {p.name}" for p in entries]
    return "\n".join(lines) or "(empty)"


def write_file(args: dict, ctx: ToolContext) -> str:
    path = _resolve(args["path"], ctx)
    content = args.get("content", "")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return f"wrote {len(content)} chars to {path.relative_to(ctx.workspace.resolve())}"


def run_shell(args: dict, ctx: ToolContext) -> str:
    command = args["command"]
    timeout = int(args.get("timeout", 60))
    proc = subprocess.run(
        command,
        shell=True,
        cwd=ctx.workspace,
        capture_output=True,
        text=True,
        timeout=timeout,
        errors="replace",
    )
    out = (proc.stdout or "") + (("\n[stderr]\n" + proc.stderr) if proc.stderr else "")
    out = out.strip()
    if len(out) > MAX_SHELL_CHARS:
        out = out[:MAX_SHELL_CHARS] + "\n... [truncated]"
    if proc.returncode != 0:
        raise RuntimeError(f"exit {proc.returncode}\n{out}")
    return out or "(no output)"


def build_default_registry() -> ToolRegistry:
    registry = ToolRegistry()

    registry.register(
        ToolSpec(
            name="read_file",
            description="Read a UTF-8 text file inside the workspace.",
            risk=RiskLevel.L0_READ,
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Relative or absolute path"}
                },
                "required": ["path"],
            },
        ),
        read_file,
    )

    registry.register(
        ToolSpec(
            name="list_dir",
            description="List entries of a directory inside the workspace.",
            risk=RiskLevel.L0_READ,
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string", "default": "."},
                    "limit": {"type": "integer", "default": 200},
                },
            },
        ),
        list_dir,
    )

    registry.register(
        ToolSpec(
            name="write_file",
            description="Create or overwrite a text file inside the workspace.",
            risk=RiskLevel.L1_WRITE,
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "content": {"type": "string"},
                },
                "required": ["path", "content"],
            },
        ),
        write_file,
    )

    registry.register(
        ToolSpec(
            name="run_shell",
            description="Run a shell command in the workspace. Requires approval.",
            risk=RiskLevel.L2_DESTRUCTIVE,
            parameters={
                "type": "object",
                "properties": {
                    "command": {"type": "string"},
                    "timeout": {"type": "integer", "default": 60},
                },
                "required": ["command"],
            },
        ),
        run_shell,
    )

    # guards sit in front of every call, regardless of which mode issued it
    for guard in default_guards():
        registry.add_guard(guard)

    return registry
