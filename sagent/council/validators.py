"""Creation-time checks.

A room that cannot converge should be rejected before it burns any credits.
These rules are cheap and catch the most common way a room is set up wrong.
"""

from __future__ import annotations

from .models import RoomSpec

ACCEPTANCE_MARKERS = (
    "完成",
    "通过",
    "生成",
    "修复",
    "实现",
    "替换",
    "删除",
    "新增",
    "输出",
    "跑通",
    "整理",
)


def validate_room(spec: RoomSpec) -> list[str]:
    problems: list[str] = []

    if not any(marker in spec.objective for marker in ACCEPTANCE_MARKERS):
        problems.append(
            "objective 缺少可验收的动词（完成/通过/生成/修复/替换…），"
            "像「优化一下项目」这种无法判定是否达成"
        )

    if len(spec.objective) < 6:
        problems.append("objective 太短，无法判断要做什么")

    if not any("write_file" in s.tools or "run_shell" in s.tools for s in spec.seats):
        problems.append("没有任何席位具备写权限，会议室会变成「只说不做」")

    try:
        verifier = spec.seat(spec.verifier_seat)
    except KeyError:
        problems.append(f"verifier_seat={spec.verifier_seat!r} 不在席位列表里")
        verifier = None

    if verifier is not None and any(t in verifier.tools for t in ("write_file", "run_shell")):
        problems.append("验收席位拥有写权限，会变成自己改自己验收")

    if len(spec.seats) < 2:
        problems.append("至少需要两个席位，否则没有分歧可裁决")

    if not any(
        any(k in s.persona for k in ("质疑", "反", "挑", "保守", "挑刺")) for s in spec.seats
    ):
        problems.append("没有席位带有质疑倾向，容易互相附和")

    return problems


def assert_valid(spec: RoomSpec) -> None:
    problems = validate_room(spec)
    if problems:
        bullets = "\n".join(f"  - {p}" for p in problems)
        raise ValueError(f"会议室配置不合法：\n{bullets}")
