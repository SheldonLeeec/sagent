"""Flow engine.

    entry -> node -> gate -> pass: next  |  fail: back to the culprit

Three rules keep this from turning into an expensive loop:

  * a rejection goes back to the station that caused it, never to the start
  * attempts are counted per node and never reset by restarting
  * every exit has a budget; exhaustion stops the flow and keeps the evidence

Parallel reviews are the only concurrency: a gate fans out to its reviewers,
waits for all of them, and passes only when every one of them passes.
"""

from __future__ import annotations

import json
import re
import threading
import time
from collections import defaultdict
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from ..agent.core import Agent, AgentConfig
from ..events import EventType
from ..providers.base import Provider
from ..tools.registry import Approver, ToolContext, ToolRegistry
from .models import (
    ActorSpec,
    FlowResult,
    FlowSpec,
    FlowStatus,
    Gate,
    NodeKind,
    NodeRun,
    NodeSpec,
    NodeState,
    Verdict,
)
from .store import FlowStore
from .validators import assert_valid

_JSON = re.compile(r"\{.*\}", re.S)
MAX_NOTES_CHARS = 2400

VERDICT_MAP = {"pass": Verdict.PASS, "fail": Verdict.FAIL, "escalate": Verdict.ESCALATE}

REVIEW_CONTRACT = """
输出必须是一个 JSON 对象，不要 markdown 代码块，不要解释：
{"verdict": "pass" | "fail", "reason": "一句话说清判定依据", "evidence": ["具体证据"]}
判断标准：只有确实满足要求才给 pass。找不到问题不等于没有问题。
"""


class FlowEngine:
    def __init__(
        self,
        spec: FlowSpec,
        registry: ToolRegistry,
        provider_factory: Callable[[ActorSpec], Provider],
        approver: Approver | None = None,
        root: Path | None = None,
        on_event: Callable[[object], None] | None = None,
    ) -> None:
        assert_valid(spec)
        self.spec = spec
        self.registry = registry
        self.provider_factory = provider_factory
        self.approver = approver
        self.root = root or (spec.workspace / ".sagent" / "flows")
        self.store = FlowStore(self.root, spec.flow_id, on_event=on_event)
        self.ctx = ToolContext(workspace=spec.workspace)

        self.attempts: dict[str, int] = defaultdict(int)
        self.node_states: dict[str, NodeState] = {
            node.id: NodeState.PENDING for node in spec.nodes
        }
        self.runs: list[NodeRun] = []
        self.notes: list[str] = []
        self.tokens = 0
        self.executions = 0
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ run

    def run(self) -> FlowResult:
        started = time.monotonic()
        self.store.save_spec(self.spec)
        self.store.log.resume()
        self._log(EventType.FLOW_STARTED, objective=self.spec.objective, entry=self.spec.entry)

        current: str | None = self.spec.entry
        stopped = "completed"

        while current:
            if self.executions >= self.spec.budget.max_nodes:
                stopped = "max_nodes"
                break
            if self.tokens >= self.spec.budget.max_tokens:
                stopped = "tokens"
                break
            if time.monotonic() - started > self.spec.budget.max_minutes * 60:
                stopped = "timeout"
                break

            node = self.spec.node(current)
            gate = self._execute_node(node)

            if gate.verdict is Verdict.PASS:
                self.node_states[node.id] = NodeState.PASSED
                self._log(
                    EventType.NODE_PASSED,
                    node=node.id,
                    kind=str(node.kind),
                    reason=gate.reason,
                )
                self._remember(node, gate)
                current = node.on_pass
                continue

            if gate.verdict is Verdict.FAIL:
                self.node_states[node.id] = NodeState.FAILED
                self.attempts[node.id] += 1
                limit = node.max_attempts or self.spec.budget.max_attempts_per_node
                self._log(
                    EventType.NODE_FAILED,
                    node=node.id,
                    attempt=self.attempts[node.id],
                    limit=limit,
                    reason=gate.reason,
                )

                if self.attempts[node.id] >= limit:
                    if node.escalate_to:
                        self.node_states[node.id] = NodeState.ESCALATED
                        self._log(
                            EventType.NODE_ESCALATED,
                            node=node.id,
                            escalated_to=node.escalate_to,
                            attempts=self.attempts[node.id],
                        )
                        self.attempts[node.id] = 0
                        current = node.escalate_to
                    else:
                        stopped = f"escalated:{node.id}"
                        break
                else:
                    current = node.on_fail or node.id
                continue

            stopped = f"human_gate:{node.id}"
            break
        else:
            current = None

        elapsed = time.monotonic() - started
        status = self._status(stopped, current)
        result = FlowResult(
            flow_id=self.spec.flow_id,
            objective=self.spec.objective,
            status=status,
            node_states=dict(self.node_states),
            runs=self.runs,
            tokens=self.tokens,
            elapsed_seconds=round(elapsed, 1),
            stopped_reason=stopped,
        )
        result.report_path = str(self.store.write_report(self._build_report(result)))

        self._log(
            EventType.FLOW_FINISHED if status is FlowStatus.DONE else EventType.FLOW_ABORTED,
            status=str(status),
            stopped=stopped,
            tokens=self.tokens,
        )
        return result

    def _status(self, stopped: str, current: str | None) -> FlowStatus:
        if stopped == "completed" and current is None:
            return FlowStatus.DONE
        if stopped in ("max_nodes", "tokens", "timeout"):
            return FlowStatus.PARTIAL
        return FlowStatus.FAILED

    # --------------------------------------------------------------- nodes

    def _execute_node(self, node: NodeSpec) -> Gate:
        if node.kind is NodeKind.GATE:
            return self._run_gate(node)
        if node.kind is NodeKind.COUNCIL:
            return self._run_council(node)
        return self._run_actor(node)

    def _run_actor(self, node: NodeSpec) -> Gate:
        if not node.seat:
            return Gate(verdict=Verdict.FAIL, reason=f"节点 {node.id} 没有指定执行者")

        actor = self.spec.actor(node.seat)
        started = time.perf_counter()
        self.node_states[node.id] = NodeState.RUNNING
        self._log(EventType.NODE_STARTED, node=node.id, kind=str(node.kind), seat=actor.id)

        provider = self.provider_factory(actor)
        agent = Agent(
            config=AgentConfig(
                name=actor.name,
                model=actor.model or "mock",
                system_prompt=self._system_prompt(node, actor),
                tools=actor.tools,
                max_turns=6,
            ),
            provider=provider,
            registry=self.registry,
            workspace=self.spec.workspace,
            log=self.store.log,
            approver=self.approver,
            data_dir=self.store.dir / "sessions",
        )

        try:
            result = agent.run(self._node_prompt(node))
        except Exception as exc:  # noqa: BLE001 - a crashed node is a failed node
            return Gate(verdict=Verdict.FAIL, reason=f"执行失败：{type(exc).__name__}: {exc}")

        with self._lock:
            self.tokens += result.tokens_in + result.tokens_out
            self.executions += 1

        gate = self._judge(node, result.output)
        self.runs.append(
            NodeRun(
                node_id=node.id,
                attempt=self.attempts[node.id] + 1,
                state=NodeState.PASSED if gate.verdict is Verdict.PASS else NodeState.FAILED,
                gate=gate,
                output=result.output[:1200],
                tokens=result.tokens_in + result.tokens_out,
                duration_ms=int((time.perf_counter() - started) * 1000),
                started_at=started,
            )
        )
        return gate

    def _run_gate(self, node: NodeSpec) -> Gate:
        self.node_states[node.id] = NodeState.RUNNING
        self._log(EventType.GATE_OPENED, node=node.id, parallel=list(node.parallel))

        if not node.parallel:
            return Gate(verdict=Verdict.FAIL, reason="gate 没有配置并行审查节点")

        with ThreadPoolExecutor(max_workers=len(node.parallel)) as pool:
            verdicts = list(
                pool.map(lambda nid: self._run_actor(self.spec.node(nid)), node.parallel)
            )

        failures = [v for v in verdicts if v.verdict is not Verdict.PASS]
        self._log(
            EventType.GATE_CLOSED,
            node=node.id,
            passed=len(verdicts) - len(failures),
            failed=len(failures),
        )

        if not failures:
            return Gate(
                verdict=Verdict.PASS,
                reason=f"{len(verdicts)} 项检查全部通过",
                evidence=[v.reason for v in verdicts][:5],
            )

        return Gate(
            verdict=Verdict.FAIL,
            reason="；".join(f"[{i}] {v.reason}" for i, v in enumerate(failures) if v.reason)[:400]
            or "检查未通过",
            evidence=[item for v in failures for item in v.evidence][:5],
        )

    def _run_council(self, node: NodeSpec) -> Gate:
        """A council node is a placeholder for now: it runs as a single actor.

        Wiring the real meeting room in requires passing a CouncilEngine
        factory down here; doing it lazily keeps the flow package free of a
        circular dependency on council.
        """
        return self._run_actor(node)

    # -------------------------------------------------------------- judging

    def _judge(self, node: NodeSpec, output: str) -> Gate:
        # planning stations are not judged: they either produced a description
        # or they crashed, and a crash already became a FAIL earlier
        if node.kind in (NodeKind.DISPATCH, NodeKind.DECOMPOSE, NodeKind.COUNCIL):
            text = (output or "").strip()
            if not text:
                return Gate(verdict=Verdict.FAIL, reason="没有产出任何内容")
            return Gate(verdict=Verdict.PASS, reason=text[:200])

        parsed = parse_gate(output)

        if node.kind is NodeKind.EXECUTE:
            missing = self._missing_artifacts(node)
            if missing:
                return Gate(
                    verdict=Verdict.FAIL,
                    reason=f"约定的产物没有生成：{', '.join(missing)}",
                    evidence=missing,
                )
            if parsed and parsed.verdict is Verdict.FAIL:
                return parsed
            return Gate(verdict=Verdict.PASS, reason="产物齐备")

        if parsed is None:
            return Gate(
                verdict=Verdict.FAIL,
                reason="没有给出可解析的判定（需要 JSON: verdict/reason/evidence）",
            )
        return parsed

    def _missing_artifacts(self, node: NodeSpec) -> list[str]:
        missing: list[str] = []
        for rel in node.requires_artifacts:
            path = Path(rel)
            if not path.is_absolute():
                path = self.spec.workspace / rel
            if not path.exists():
                missing.append(rel)
        return missing

    # -------------------------------------------------------------- prompts

    def _system_prompt(self, node: NodeSpec, actor: ActorSpec) -> str:
        base = (
            f"你是「{actor.name}」，在一套流水线里负责一个固定的工位。\n"
            f"你的人格与职责：{actor.persona}\n"
            f"当前工位类型：{node.kind}\n"
        )
        if node.kind in (NodeKind.REVIEW, NodeKind.GATE, NodeKind.ACCEPT):
            return base + REVIEW_CONTRACT
        return base + (
            "只做这个工位该做的事，不要越界替别的工位做决定。"
            "完成后用一两句话说明你做了什么、东西放在哪里。"
        )

    def _node_prompt(self, node: NodeSpec) -> str:
        parts = [f"总目标：{self.spec.objective}", f"当前工位：{node.id}", node.prompt]
        if self.notes:
            parts.append("上游已确认的结论：\n" + "\n".join(self.notes))
        return "\n\n".join(part for part in parts if part)

    def _remember(self, node: NodeSpec, gate: Gate) -> None:
        if node.kind is NodeKind.REVIEW:
            return
        note = f"[{node.id}] {gate.reason}"
        self.notes.append(note)
        joined = "\n".join(self.notes)
        if len(joined) > MAX_NOTES_CHARS:
            self.notes = self.notes[-6:]

    # -------------------------------------------------------------- helpers

    def _log(self, type_: EventType, **payload: Any) -> None:
        self.store.log.append(self.spec.flow_id, type_, **payload)

    def _build_report(self, result: FlowResult) -> str:
        lines = [
            f"# 工作流报告：{result.objective}",
            "",
            f"状态：{result.status}（{result.stopped_reason}）",
            f"tokens：{result.tokens}　耗时：{result.elapsed_seconds}s",
            "",
            "## 节点",
            "",
            "| 节点 | 类型 | 状态 |",
            "|---|---|---|",
        ]
        for node in self.spec.nodes:
            state = result.node_states.get(node.id, NodeState.PENDING)
            lines.append(f"| {node.id} | {node.kind} | {state} |")

        lines += [
            "",
            "## 执行记录",
            "",
            "| 节点 | 第几次 | 结果 | 耗时 | 说明 |",
            "|---|---|---|---|---|",
        ]
        for run in result.runs:
            verdict = run.gate.verdict if run.gate else "-"
            reason = (run.gate.reason if run.gate else "")[:60]
            lines.append(
                f"| {run.node_id} | {run.attempt} | {verdict} | {run.duration_ms}ms | {reason} |"
            )

        return "\n".join(lines) + "\n"


def parse_gate(text: str) -> Gate | None:
    """Pull a verdict out of free-form model output. None means unparseable."""
    match = _JSON.search(text or "")
    if not match:
        return None
    try:
        data = json.loads(match.group(0))
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict):
        return None

    raw = str(data.get("verdict", "")).strip().lower()
    verdict = VERDICT_MAP.get(raw)
    if verdict is None:
        return None

    evidence = data.get("evidence") or []
    if not isinstance(evidence, list):
        evidence = [str(evidence)]

    try:
        score = int(data.get("score") or 0)
    except (TypeError, ValueError):
        score = 0

    return Gate(
        verdict=verdict,
        reason=str(data.get("reason", ""))[:400],
        evidence=[str(item)[:200] for item in evidence][:5],
        score=score,
    )
