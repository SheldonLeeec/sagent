"""Creation-time checks.

Only structural problems are rejected. What the user wants to discuss is
their business — a meeting can be about "看看这个项目怎么样", and judging
whether that is "acceptance-grade" is not the validator's call.

What is left are the conditions under which a room simply cannot run: no
seats, no writer, a verifier that can rewrite what it verifies.
"""

from __future__ import annotations

from .models import RoomSpec


def validate_room(spec: RoomSpec) -> list[str]:
    problems: list[str] = []

    if len(spec.objective.strip()) < 2:
        problems.append("objective 是空的，会议室不知道该讨论什么")

    if len(spec.seats) < 2:
        problems.append("至少需要两个席位，否则没有分歧可裁决")

    try:
        verifier = spec.seat(spec.verifier_seat)
    except KeyError:
        problems.append(f"verifier_seat={spec.verifier_seat!r} 不在席位列表里")
        verifier = None

    if verifier is not None and any(t in verifier.tools for t in ("write_file", "run_shell")):
        problems.append("验收席位拥有写权限，会变成自己改自己验收")

    return problems


def assert_valid(spec: RoomSpec) -> None:
    problems = validate_room(spec)
    if problems:
        bullets = "\n".join(f"  - {p}" for p in problems)
        raise ValueError(f"会议室配置不合法：\n{bullets}")
