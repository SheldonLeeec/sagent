"""Council data model.

A room is a goal, a budget, a host, and a few seats with conflicting stances.
Nothing here knows how to call a model — that is the engine's job.
"""

from __future__ import annotations

import re
from enum import StrEnum
from pathlib import Path

from pydantic import BaseModel, Field, field_validator

from ..tools.registry import RiskLevel


class RoomState(StrEnum):
    INIT = "INIT"
    OPENING = "OPENING"
    AGENDA = "AGENDA"
    SPEAK = "SPEAK"
    DEBATE = "DEBATE"
    DECIDE = "DECIDE"
    ACT = "ACT"
    VERIFY = "VERIFY"
    CLOSE = "CLOSE"
    PAUSED = "PAUSED"
    ABORTED = "ABORTED"


class Budget(BaseModel):
    max_rounds: int = 12
    max_tokens: int = 800_000
    max_minutes: int = 40
    max_credits: int = 500


class SeatSpec(BaseModel):
    id: str
    name: str
    model: str = "mock"
    persona: str
    tools: list[str] = Field(default_factory=list)
    write_scope: str | None = None
    output_contract: str | None = None
    max_tokens_per_turn: int = 8000
    # optional reference to a saved role; expanded before the room runs
    role_id: str | None = None


class RoomSpec(BaseModel):
    room_id: str
    objective: str
    workspace: Path
    host_model: str = "mock"
    deliberation: bool = False
    seats: list[SeatSpec] = Field(min_length=2, max_length=5)
    budget: Budget = Field(default_factory=Budget)
    verifier_seat: str
    gates: list[str] = Field(
        default_factory=lambda: [
            "delete_file",
            "git_push",
            "network_post",
            "install_software",
            "spend_money",
        ]
    )

    def seat(self, seat_id: str) -> SeatSpec:
        for s in self.seats:
            if s.id == seat_id:
                return s
        raise KeyError(seat_id)


class Subgoal(BaseModel):
    id: str
    desc: str
    check: str
    done: bool = False
    progress: int = 0


class Assignment(BaseModel):
    seat_id: str
    question: str


class Agenda(BaseModel):
    subgoal_id: str
    question: str
    assignments: list[Assignment]


class Proposal(BaseModel):
    seat_id: str = ""
    claim: str = ""
    evidence: list[str] = Field(default_factory=list)
    risks: list[str] = Field(default_factory=list)
    next_step: str = ""
    confidence: int = 0
    need_tool: list[str] = Field(default_factory=list)

    @field_validator("evidence", "risks", "need_tool", mode="before")
    @classmethod
    def _coerce_list(cls, value: object) -> list[str]:
        """Models routinely write a single string where a list is expected.

        Rejecting the whole proposal over that is our bug, not theirs.
        """
        if value is None:
            return []
        if isinstance(value, str):
            return [value] if value.strip() else []
        if isinstance(value, (list, tuple, set)):
            return [str(item) for item in value if str(item).strip()]
        return [str(value)]

    @field_validator("confidence", mode="before")
    @classmethod
    def _coerce_int(cls, value: object) -> int:
        try:
            return int(value)  # type: ignore[arg-type]
        except (TypeError, ValueError):
            return 0

    def has_concrete_evidence(self) -> bool:
        """Evidence must point at something checkable, not at a feeling."""
        if not self.evidence:
            return False

        markers = ("/", "\\", ":", "：", "line", "行", "test", "测试", "exit", "node", "page")
        file_like = re.compile(
            r"[\w-]+\.(py|md|json|txt|toml|ya?ml|ts|js|css|html|cfg|ini)\b", re.I
        )

        for item in self.evidence:
            text = str(item)
            if any(marker in text for marker in markers):
                return True
            if file_like.search(text):
                return True
        return False


class TurnRecord(BaseModel):
    seat_id: str
    proposal: Proposal | None = None
    rejected: bool = False
    reject_reason: str = ""


class Action(BaseModel):
    id: str
    owner: str
    tool: str
    args: dict = Field(default_factory=dict)
    purpose: str = ""
    risk: RiskLevel = RiskLevel.L0_READ
    reversible: bool = True


class Decision(BaseModel):
    adopted_seat: str = ""
    rationale: str = ""
    rejected: list[dict] = Field(default_factory=list)
    actions: list[Action] = Field(default_factory=list)


class ActionOutcome(BaseModel):
    action_id: str
    ok: bool
    output: str = ""
    error: str = ""
    denied: bool = False


class Progress(BaseModel):
    delta: int = 0
    evidence_ref: str = ""
    reason: str = ""


class PeerReview(BaseModel):
    approved: bool = Field(strict=True)
    rationale: str = Field(min_length=1, max_length=1600)
    next_step: str = Field(default="", max_length=800)

    @field_validator("rationale", mode="before")
    @classmethod
    def strip_rationale(cls, value):
        return value.strip() if isinstance(value, str) else value


class RoundRecord(BaseModel):
    round: int
    state: RoomState
    agenda: Agenda | None = None
    turns: list[TurnRecord] = Field(default_factory=list)
    decision: Decision | None = None
    peer_review: PeerReview | None = None
    outcomes: list[ActionOutcome] = Field(default_factory=list)
    artifact_changed: bool = False
    verified: bool = False
    progress: Progress = Field(default_factory=Progress)


class RoomResult(BaseModel):
    room_id: str
    objective: str
    achieved: bool
    subgoals: list[Subgoal]
    rounds: list[RoundRecord]
    tokens_in: int
    tokens_out: int
    credits: int
    elapsed_seconds: float
    stopped_reason: str
    report_path: str = ""
