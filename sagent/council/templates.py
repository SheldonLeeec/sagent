"""Build a room from the roles the user picked.

The meeting is no longer three hard-coded seats: whoever is chosen sits at the
table, with whatever persona they currently have. One structural rule stays —
a verifier must not be able to rewrite what it verifies, so if every chosen
role can write, the last seat is demoted to read-only for that round.
"""

from __future__ import annotations

import json
from pathlib import Path

from ..roles import RoleStore, role_or_default
from .models import Budget, RoomSpec, SeatSpec

DEFAULT_ROLES = ("architect", "implementer", "reviewer")
MAX_SEATS = 5
WRITE_TOOLS = {"write_file", "run_shell"}


def build_room(
    objective: str,
    role_ids: list[str] | None,
    workspace: Path,
    room_id: str,
) -> RoomSpec:
    store = RoleStore()
    chosen = [rid for rid in (role_ids or []) if rid][:MAX_SEATS] or list(DEFAULT_ROLES)

    seats: list[SeatSpec] = []
    used: set[str] = set()

    for index, role_id in enumerate(chosen):
        role = role_or_default(store, role_id)
        seat_id = role.id
        if seat_id in used:
            seat_id = f"{role.id}-{index + 1}"
        used.add(seat_id)

        seats.append(
            SeatSpec(
                id=seat_id,
                name=role.name,
                persona=role.persona,
                tools=list(role.tools),
                output_contract=role.output_contract or None,
                role_id=role.id,
            )
        )

    if len(seats) < 2:
        fallback = role_or_default(store, "reviewer")
        seat_id = "reviewer" if "reviewer" not in used else "reviewer-2"
        seats.append(
            SeatSpec(
                id=seat_id,
                name=fallback.name,
                persona=fallback.persona,
                tools=list(fallback.tools),
                output_contract=fallback.output_contract or None,
                role_id=fallback.id,
            )
        )

    read_only = [seat for seat in seats if not (WRITE_TOOLS & set(seat.tools))]
    verifier = next((seat for seat in read_only if seat.role_id == "reviewer"), None)
    if verifier is None and read_only:
        verifier = read_only[0]
    if verifier is None:
        last = seats[-1]
        last.tools = [tool for tool in last.tools if tool not in WRITE_TOOLS]
        last.persona = f"{last.persona}（本轮作为验收者，只读）"
        verifier = last

    return RoomSpec(
        room_id=room_id,
        objective=objective,
        workspace=workspace,
        seats=seats,
        verifier_seat=verifier.id,
        budget=Budget(max_rounds=8, max_tokens=400_000, max_minutes=20, max_credits=200),
    )


def generic_mock_script(seat_name: str, rounds: int = 10) -> list[str]:
    """Enough plausible proposals for any seat, so a mock room can run
    regardless of who the user picked."""
    claim = f"{seat_name}认为应当先确认现状再下结论"
    proposal = json.dumps({
        "claim": "模拟提案 · " + claim,
        "evidence": ["演示数据：这里只验证会议流程"],
        "risks": ["模拟输出无法支持实际决策"],
        "next_step": "切换真实模型并提供可核对的资料",
        "confidence": 72,
    }, ensure_ascii=False)
    return [proposal] * rounds
