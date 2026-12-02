"""Flow tests — the machine, not the intelligence."""

from __future__ import annotations

from pathlib import Path

import pytest

from sagent.flow.demo import build_demo
from sagent.flow.engine import FlowEngine
from sagent.flow.models import ActorSpec, Budget, FlowSpec, NodeKind, NodeSpec
from sagent.flow.validators import validate_flow
from sagent.providers.mock import MockProvider
from sagent.tools.builtin import build_default_registry
from sagent.tools.registry import ToolContext


def _run_demo(tmp_path: Path):
    spec, scripts = build_demo(tmp_path)
    providers = {aid: MockProvider(script=list(items)) for aid, items in scripts.items()}

    def factory(actor):
        return providers.get(actor.id) or MockProvider()

    engine = FlowEngine(
        spec=spec,
        registry=build_default_registry(),
        provider_factory=factory,
        root=tmp_path / ".sagent" / "flows",
    )
    return engine.run()


def test_demo_flow_reaches_done(tmp_path: Path) -> None:
    result = _run_demo(tmp_path)
    assert result.status == "done", f"停在 {result.stopped_reason}"
    assert result.node_states["accept"] == "passed"


def test_rejection_returns_to_the_right_station(tmp_path: Path) -> None:
    result = _run_demo(tmp_path)
    impl_runs = [run for run in result.runs if run.node_id == "impl"]
    assert len(impl_runs) == 2, "第一次没产物应当被打回一次"
    assert impl_runs[0].gate.verdict == "fail"
    assert impl_runs[1].gate.verdict == "pass"


def test_parallel_reviews_all_run(tmp_path: Path) -> None:
    result = _run_demo(tmp_path)
    reviewed = {run.node_id for run in result.runs}
    assert {"check_content", "check_consistency", "check_layering"} <= reviewed


def test_report_and_artifact_written(tmp_path: Path) -> None:
    result = _run_demo(tmp_path)
    assert Path(result.report_path).exists()
    assert (tmp_path / ".sagent" / "flow_out" / "structure.md").exists()


# ------------------------------------------------------------------ validators


def _spec(**overrides) -> FlowSpec:
    base = dict(
        flow_id="t",
        objective="生成一份说明文档",
        workspace=Path("."),
        entry="a",
        actors=[ActorSpec(id="w", name="工人", persona="干活")],
        nodes=[
            NodeSpec(id="a", kind=NodeKind.EXECUTE, seat="w", on_pass="b"),
            NodeSpec(id="b", kind=NodeKind.REVIEW, seat="w"),
            NodeSpec(id="c", kind=NodeKind.ACCEPT, seat="w"),
        ],
        budget=Budget(),
    )
    base.update(overrides)
    return FlowSpec(**base)


def test_rejects_pass_cycle() -> None:
    spec = _spec(
        nodes=[
            NodeSpec(id="a", kind=NodeKind.EXECUTE, seat="w", on_pass="b"),
            NodeSpec(id="b", kind=NodeKind.REVIEW, seat="w", on_pass="a"),
            NodeSpec(id="c", kind=NodeKind.ACCEPT, seat="w"),
        ]
    )
    problems = validate_flow(spec)
    assert any("环" in p for p in problems)


def test_rejects_missing_accept() -> None:
    spec = _spec(
        nodes=[
            NodeSpec(id="a", kind=NodeKind.EXECUTE, seat="w", on_pass="b"),
            NodeSpec(id="b", kind=NodeKind.REVIEW, seat="w"),
        ]
    )
    problems = validate_flow(spec)
    assert any("accept" in p for p in problems)


def test_rejects_dangling_on_fail() -> None:
    spec = _spec(
        nodes=[
            NodeSpec(id="a", kind=NodeKind.EXECUTE, seat="w", on_pass="c", on_fail="ghost"),
            NodeSpec(id="b", kind=NodeKind.REVIEW, seat="w"),
            NodeSpec(id="c", kind=NodeKind.ACCEPT, seat="w"),
        ]
    )
    problems = validate_flow(spec)
    assert any("ghost" in p for p in problems)


# ---------------------------------------------------------------------- guards


def test_deletion_guard_blocks_recursive_rm(tmp_path: Path) -> None:
    registry = build_default_registry()
    ctx = ToolContext(workspace=tmp_path)

    result = registry.invoke("run_shell", {"command": "rm -rf /"}, ctx, approver=lambda *_: True)

    assert result.ok is False
    assert result.blocked_by == "deletion"


def test_scope_guard_blocks_outside_write(tmp_path: Path) -> None:
    registry = build_default_registry()
    ctx = ToolContext(workspace=tmp_path)

    result = registry.invoke(
        "write_file", {"path": "../../escape.txt", "content": "x"}, ctx, approver=lambda *_: True
    )

    assert result.ok is False
    assert result.blocked_by == "scope"


def test_guards_do_not_block_normal_commands(tmp_path: Path) -> None:
    registry = build_default_registry()
    ctx = ToolContext(workspace=tmp_path)

    result = registry.invoke("list_dir", {"path": "."}, ctx)

    assert result.ok is True
