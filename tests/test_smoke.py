"""Smoke tests — verify the machine turns, not the intelligence."""

from __future__ import annotations

import json
from pathlib import Path

from sagent.council.demo import build_demo
from sagent.council.engine import CouncilEngine
from sagent.council.models import Budget, RoomSpec, SeatSpec
from sagent.council.validators import validate_room
from sagent.providers.mock import MockProvider, call_tool, reply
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


def test_allows_discussion_only_room() -> None:
    """Nobody can write — that is a discussion, not an error."""
    spec = RoomSpec(
        room_id="talk",
        objective="这个项目值得继续做吗",
        workspace=Path("."),
        seats=[
            SeatSpec(id="a", name="甲", persona="保守", tools=["read_file"]),
            SeatSpec(id="b", name="乙", persona="挑刺", tools=["read_file"]),
        ],
        verifier_seat="b",
        budget=Budget(),
    )
    problems = validate_room(spec)
    assert not problems, problems


def test_accepts_free_form_objective() -> None:
    """A meeting can be about anything — no verb whitelist, no "acceptance grade"."""
    spec = RoomSpec(
        room_id="ok2",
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
    assert not problems, problems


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


def test_deliberation_revises_rejected_proposals_without_writing(tmp_path: Path) -> None:
    spec, _ = build_demo(tmp_path)
    spec.deliberation = True
    spec.seats.extend(
        SeatSpec(id=f"expert_{i}", name=f"专家 {i}", persona="核对边界")
        for i in range(2)
    )
    events = []
    review_prompts = []
    proposal_prompts = []

    def propose(messages):
        proposal_prompts.append(messages[-1].content)
        return reply('{"claim":"先验证重名处理","evidence":["用户条件：已有同名文件"]}')

    def review(messages):
        review_prompts.append(json.loads(messages[-1].content))
        return reply(json.dumps({
            "approved": len(review_prompts) == 2,
            "rationale": "检查冲突条件",
            "next_step": "补写重名验收条件",
        }, ensure_ascii=False))

    providers = {
        seat.id: MockProvider(script=[propose, propose])
        for seat in spec.seats
    }
    providers["reviewer"] = MockProvider(script=[propose, review, propose, review])
    providers["implementer"] = MockProvider(script=[
        call_tool("write_file", path="forbidden.txt", content="must not write"),
        propose,
        propose,
    ])
    engine = CouncilEngine(
        spec, build_default_registry(), lambda seat: providers[seat.id], on_event=events.append
    )

    result = engine.run()

    assert result.achieved
    assert [record.verified for record in result.rounds] == [False, True]
    assert all(len(record.turns) == 5 for record in result.rounds)
    assert all(len(prompt["proposals"]) == 5 for prompt in review_prompts)
    assert review_prompts[0]["candidate"] != "reviewer"
    assert "补写重名验收条件" in proposal_prompts[-1]
    assert not (tmp_path / "forbidden.txt").exists()
    assert not list(engine.store.artifacts.iterdir())
    assert sum(event.type == "review.completed" for event in events) == 2
    assert "采纳结论" in Path(result.report_path).read_text(encoding="utf-8")


def test_deliberation_stops_before_another_seat_when_budget_is_spent(tmp_path: Path) -> None:
    spec, _ = build_demo(tmp_path)
    spec.deliberation = True
    spec.budget.max_tokens = 1
    provider = MockProvider(default_text='{"claim":"有建议","evidence":["资料：README.md"]}')
    engine = CouncilEngine(spec, build_default_registry(), lambda seat: provider)

    result = engine.run()

    assert result.stopped_reason == "tokens"
    assert not result.achieved
    assert len(provider.calls) == 1
    assert result.rounds[0].peer_review is None
