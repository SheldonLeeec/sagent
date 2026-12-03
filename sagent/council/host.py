"""Host policy.

The host decides *process*, never *content*: which question this round,
who answers it, which proposal wins, when to stop. A host that starts writing
technical solutions turns the seats into rubber stamps.

`RuleHost` is deterministic and free — good for wiring up the state machine.
An `LLMHost` implementing the same protocol drops in later without touching
the engine.
"""

from __future__ import annotations

import re
from typing import Protocol

from ..tools.registry import RiskLevel
from .models import Action, Agenda, Assignment, Decision, RoomSpec, Subgoal, TurnRecord


class HostPolicy(Protocol):
    def plan(self, spec: RoomSpec) -> list[Subgoal]: ...

    def agenda(self, spec: RoomSpec, subgoals: list[Subgoal], round_no: int) -> Agenda: ...

    def decide(
        self, spec: RoomSpec, agenda: Agenda, turns: list[TurnRecord], round_no: int
    ) -> Decision: ...


_SPLIT = re.compile(r"[，。；;、]|然后|并且|接着")


class RuleHost:
    """Deterministic placeholder. Same contract as a model-backed host."""

    def plan(self, spec: RoomSpec) -> list[Subgoal]:
        if spec.deliberation:
            return [Subgoal(
                id="g1", desc=spec.objective.strip(),
                check="提案回答议题，证据支持结论，关键分歧已处理",
            )]
        parts = [p.strip() for p in _SPLIT.split(spec.objective) if len(p.strip()) >= 4]
        if not parts:
            parts = [spec.objective.strip()]
        parts = parts[:5]
        return [
            Subgoal(id=f"g{i + 1}", desc=p, check=f"完成：{p}")
            for i, p in enumerate(parts)
        ]

    def agenda(self, spec: RoomSpec, subgoals: list[Subgoal], round_no: int) -> Agenda:
        current = next((s for s in subgoals if not s.done), subgoals[-1])

        # everyone at the table gets to speak. Rotating two per round made the
        # room feel broken: you seat three people and one never talks.
        picked = spec.seats

        assignments = [
            Assignment(
                seat_id=seat.id,
                question=f"关于「{current.desc}」，{seat.name}，你看到的具体情况是什么？",
            )
            for seat in picked
        ]
        return Agenda(
            subgoal_id=current.id,
            question=f"关于「{current.desc}」，现在确切的情况是什么？",
            assignments=assignments,
        )

    def decide(
        self, spec: RoomSpec, agenda: Agenda, turns: list[TurnRecord], round_no: int
    ) -> Decision:
        valid = [t for t in turns if t.proposal and not t.rejected]
        if not valid:
            return Decision(rationale="本轮没有任何带证据的结论，无法裁决")

        best = max(valid, key=lambda t: (len(t.proposal.evidence), t.proposal.confidence))
        rejected = [
            {"seat": t.seat_id, "reason": "证据不足" if t.rejected else "结论未被采纳"}
            for t in turns
            if t.seat_id != best.seat_id
        ]

        writer = next((s for s in spec.seats if "write_file" in s.tools), None)
        if spec.deliberation or writer is None:
            # discussion-only room: there is nothing to write, and pretending
            # otherwise would fail every round on a denied action
            return Decision(
                adopted_seat=best.seat_id,
                rationale=best.proposal.claim,
                rejected=rejected,
                actions=[],
            )

        body = self._round_note(agenda, valid, round_no)
        action = Action(
            id=f"a{round_no}",
            owner=writer.id,
            tool="write_file",
            args={"path": f"artifacts/round_{round_no:02d}.md", "content": body},
            purpose=f"记录第 {round_no} 轮关于「{agenda.question}」的结论",
            risk=RiskLevel.L1_WRITE,
            reversible=True,
        )

        return Decision(
            adopted_seat=best.seat_id,
            rationale=best.proposal.claim,
            rejected=rejected,
            actions=[action],
        )

    @staticmethod
    def _round_note(agenda: Agenda, turns: list[TurnRecord], round_no: int) -> str:
        lines = [f"# 第 {round_no} 轮", "", f"议题：{agenda.question}", ""]
        for turn in turns:
            p = turn.proposal
            assert p is not None
            lines.append(f"## {turn.seat_id}")
            lines.append(f"- 结论：{p.claim}")
            for item in p.evidence:
                lines.append(f"- 依据：{item}")
            if p.risks:
                lines.append(f"- 风险：{'; '.join(p.risks)}")
            if p.next_step:
                lines.append(f"- 下一步：{p.next_step}")
            lines.append("")
        return "\n".join(lines)
