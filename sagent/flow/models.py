"""Flow: a DAG of stations with gates.

Where Council is one conversation with many voices, a Flow is a sequence of
stations. Each node does exactly one thing; a gate decides whether the work is
good enough to advance; a rejection goes back to the station that caused it
instead of restarting everything.

Deliberately independent of `council` — a flow should be loadable and runnable
without dragging the meeting-room machinery in.
"""

from __future__ import annotations

from enum import StrEnum
from pathlib import Path

from pydantic import BaseModel, Field


class NodeKind(StrEnum):
    DISPATCH = "dispatch"  # turn the objective into sub-tasks
    DECOMPOSE = "decompose"  # split one sub-task and name the method
    EXECUTE = "execute"  # do the work
    REVIEW = "review"  # judge one dimension, nothing else
    GATE = "gate"  # aggregate parallel reviews into one verdict
    COUNCIL = "council"  # open a room when the way forward is unclear
    ACCEPT = "accept"  # final check against the original objective


class NodeState(StrEnum):
    PENDING = "pending"
    RUNNING = "running"
    PASSED = "passed"
    FAILED = "failed"
    ESCALATED = "escalated"
    SKIPPED = "skipped"


class Verdict(StrEnum):
    PASS = "pass"
    FAIL = "fail"
    ESCALATE = "escalate"


class Budget(BaseModel):
    max_nodes: int = 60  # total node executions; the loop guard that actually holds
    max_tokens: int = 1_200_000
    max_minutes: int = 90
    max_attempts_per_node: int = 3


class ActorSpec(BaseModel):
    """One worker. Persona and tools are the whole role definition.

    `role_id` points at a saved role; when set, the role's persona and tools
    win over the inline values, so editing the role changes every mode.
    """

    id: str
    name: str
    persona: str
    tools: list[str] = Field(default_factory=lambda: ["read_file", "list_dir"])
    model: str | None = None
    role_id: str | None = None


class NodeSpec(BaseModel):
    id: str
    kind: NodeKind
    seat: str | None = None
    prompt: str = ""
    on_pass: str | None = None
    on_fail: str | None = None
    parallel: list[str] = Field(default_factory=list)
    escalate_to: str | None = None
    requires_artifacts: list[str] = Field(default_factory=list)
    max_attempts: int | None = None


class Gate(BaseModel):
    verdict: Verdict = Verdict.PASS
    reason: str = ""
    evidence: list[str] = Field(default_factory=list)
    score: int = 0


class NodeRun(BaseModel):
    node_id: str
    attempt: int
    state: NodeState
    gate: Gate | None = None
    output: str = ""
    tokens: int = 0
    duration_ms: int = 0
    started_at: float = 0.0


class FlowStatus(StrEnum):
    RUNNING = "running"
    DONE = "done"
    PARTIAL = "partial"
    FAILED = "failed"


class FlowSpec(BaseModel):
    flow_id: str
    objective: str
    workspace: Path
    entry: str
    actors: list[ActorSpec]
    nodes: list[NodeSpec]
    budget: Budget = Field(default_factory=Budget)

    def node(self, node_id: str) -> NodeSpec:
        for item in self.nodes:
            if item.id == node_id:
                return item
        raise KeyError(f"unknown node: {node_id}")

    def actor(self, actor_id: str) -> ActorSpec:
        for item in self.actors:
            if item.id == actor_id:
                return item
        raise KeyError(f"unknown actor: {actor_id}")

    def node_ids(self) -> set[str]:
        return {item.id for item in self.nodes}


class FlowResult(BaseModel):
    flow_id: str
    objective: str
    status: FlowStatus
    node_states: dict[str, NodeState]
    runs: list[NodeRun]
    tokens: int
    elapsed_seconds: float
    stopped_reason: str
    report_path: str = ""
