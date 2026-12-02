"""Smoke tests — verify the machine turns, not the intelligence."""

from __future__ import annotations

from pathlib import Path

import pytest

from sagent.council.demo import build_demo
from sagent.council.engine import CouncilEngine
from sagent.council.models import Budget, RoomSpec, SeatSpec
from sagent.council.validators import validate_room
from sagent.providers.mock import MockProvider
from sagent.tools.builtin import build_default_registry


def _engine(tmp_path: Path) -> tuple[CouncilEngine, RoomSpec]:
    spec, scripts = build_demo(tmp_path)

    def factory(seat) -> MockProvider:
        return MockProvider(script=list(scripts.get(seat.id, [])))

    engine = CouncilEngine(
        spec=spec,
        registry=build_default_registry(),
        provider_factory=factory,
        root=tmp_path / ".sagent" / "rooms",
    )
    return engine, spec


def test_demo_room_runs_and_writes_report(tmp_path: Path) -> None:
    engine, spec = _engine(tmp_path)
    result = engine.run()

    assert result.rounds, "房间至少应该跑一轮"
    assert result.achieved, f"演示房间应当达成，实际停在 {result.stopped_reason}"

    report = tmp_path / ".sagent" / "rooms" / spec.room_id / "report.md"
    assert report.exists()

    artifacts = tmp_path / ".sagent" / "rooms" / spec.room_id / "artifacts"
    assert any(artifacts.iterdir()), "每轮都应该落一个产物文件"


def test_progress_is_zero_without_artifact_change(tmp_path: Path) -> None:
    engine, _ = _engine(tmp_path)
    assert engine._score(verified=True, changed=[]).delta == 0


def test_rejects_room_without_writer() -> None:
    spec = RoomSpec(
        room_id="bad",
        objective="完成一件具体的事",
        workspace=Path("."),
        seats=[
            SeatSpec(id="a", name="甲", persona="保守", tools=["read_file"]),
            SeatSpec(id="b", name="乙", persona="挑刺", tools=["read_file"]),
        ],
        verifier_seat="b",
        budget=Budget(),
    )
    problems = validate_room(spec)
    assert any("写权限" in p for p in problems)


def test_rejects_vague_objective() -> None:
    spec = RoomSpec(
        room_id="bad2",
        objective="优化一下项目",
        workspace=Path("."),
        seats=[
            SeatSpec(id="a", name="甲", persona="保守", tools=["write_file"]),
            SeatSpec(id="b", name="乙", persona="挑刺", tools=["read_file"]),
        ],
        verifier_seat="b",
        budget=Budget(),
    )
    problems = validate_room(spec)
    assert any("可验收" in p for p in problems)


def test_verifier_cannot_write() -> None:
    spec = RoomSpec(
        room_id="bad3",
        objective="完成登录模块的改造",
        workspace=Path("."),
        seats=[
            SeatSpec(id="a", name="甲", persona="保守", tools=["write_file"]),
            SeatSpec(id="b", name="乙", persona="挑刺", tools=["write_file", "read_file"]),
        ],
        verifier_seat="b",
        budget=Budget(),
    )
    problems = validate_room(spec)
    assert any("自己改自己验收" in p for p in problems)
