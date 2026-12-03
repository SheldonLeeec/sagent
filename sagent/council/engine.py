"""The council engine — a state machine, not a chat room.

    OPENING -> ( AGENDA -> SPEAK -> DECIDE -> ACT -> VERIFY ) x N -> CLOSE

Two rules do most of the work:
  * one agenda item per round, phrased as a single question
  * deliberation requires peer review before accepting a proposal
"""

from __future__ import annotations

import json
import re
import time
from collections.abc import Callable
from pathlib import Path

from ..agent.core import Agent, AgentConfig
from ..agent.session import Session
from ..events import EventType
from ..providers.base import Message, Provider
from ..tools.registry import Approver, ToolContext, ToolRegistry
from .host import HostPolicy, RuleHost
from .models import (
    Action,
    ActionOutcome,
    Agenda,
    Decision,
    PeerReview,
    Progress,
    RoomResult,
    RoomSpec,
    RoomState,
    RoundRecord,
    Subgoal,
    TurnRecord,
)
from .store import RoomStore
from .validators import assert_valid

SEAT_SYSTEM = """你是会议室里的一个席位：{seat_id}（{name}）。

你的人格设定：{persona}

输出规则：
1. 你最后一条消息必须是一个 JSON 对象。不要 Markdown 代码块，不要解释性文字。
2. 字段固定为：claim, evidence, risks, next_step, confidence, need_tool
3. evidence 必须是具体可核对的东西：文件路径、行号、测试结果，或引用用户给出的已知条件。
   禁止「根据经验」「一般来说」「应该可以」这类表述。
4. confidence 是 0-100 的整数。
5. 你不参与裁决，只提供事实和判断。
6. 需要看代码就直接调用工具看，**不要说「我先去看看」然后停下**。
   最多调用 3 次工具，看到关键信息就够了。看完立刻输出那个 JSON。
   你的回复里不允许出现「我将要…」「我准备…」这种空转。

附加要求：{contract}
"""

_FENCED = re.compile(r"```(?:json)?\s*(\{.*?\})\s*```", re.S)
_JSON_BLOCK = re.compile(r"(\{.*\})", re.S)
_ALLOWED_FIELDS = {"claim", "evidence", "risks", "next_step", "confidence", "need_tool"}


def parse_proposal(text: str, seat_id: str):
    from .models import Proposal

    raw = (text or "").strip()
    candidates: list[str] = []

    fenced = _FENCED.search(raw)
    if fenced:
        candidates.append(fenced.group(1))
    plain = _JSON_BLOCK.search(raw)
    if plain:
        candidates.append(plain.group(1))

    for chunk in candidates:
        try:
            data = json.loads(chunk)
        except json.JSONDecodeError:
            continue
        if not isinstance(data, dict):
            continue
        clean = {k: v for k, v in data.items() if k in _ALLOWED_FIELDS}
        try:
            return Proposal(seat_id=seat_id, **clean)
        except Exception:  # noqa: BLE001 - fall through to the next candidate
            continue

    return Proposal(seat_id=seat_id)


class CouncilEngine:
    def __init__(
        self,
        spec: RoomSpec,
        registry: ToolRegistry,
        provider_factory: Callable[[object], Provider],
        approver: Approver | None = None,
        root: Path | None = None,
        host: HostPolicy | None = None,
        on_event: Callable[[object], None] | None = None,
    ) -> None:
        assert_valid(spec)
        self.spec = spec
        self.registry = registry
        self.provider_factory = provider_factory
        self.approver = approver
        self.host = host or RuleHost()
        self.root = root or (spec.workspace / ".sagent" / "rooms")
        self.store = RoomStore(self.root, spec.room_id, on_event=on_event)
        self.ctx = ToolContext(workspace=spec.workspace)

        self._tokens = 0
        self._credits = 0
        self._stagnant = 0
        self._started = 0.0
        self._review_feedback: dict[str, str] = {}

        # a room with no writers is a discussion, not a build.
        # it cannot be judged on artifacts, so it is judged on whether the
        # seats produced concrete, evidence-backed positions.
        self.read_only = spec.deliberation or not any(
            {"write_file", "run_shell"} & set(seat.tools) for seat in spec.seats
        )

    # ------------------------------------------------------------------ run

    def run(self, resume: bool = False) -> RoomResult:
        started = time.monotonic()
        self._started = started
        log = self.store.log
        log.resume()

        self.store.save_spec(self.spec)
        subgoals, start_round = self._bootstrap(resume)

        state = RoomState.AGENDA
        stopped = "max_rounds"
        rounds: list[RoundRecord] = []

        for round_no in range(start_round, self.spec.budget.max_rounds + 1):
            if all(s.done for s in subgoals):
                stopped = "achieved"
                break
            if self._tokens >= self.spec.budget.max_tokens:
                stopped = "tokens"
                break
            if time.monotonic() - started > self.spec.budget.max_minutes * 60:
                stopped = "timeout"
                break

            before = self.store.snapshot()

            state = RoomState.AGENDA
            agenda = self.host.agenda(self.spec, subgoals, round_no)
            log.append(
                self.spec.room_id,
                EventType.ROUND_STARTED,
                round=round_no,
                subgoal=agenda.subgoal_id,
            )
            log.append(
                self.spec.room_id,
                EventType.AGENDA_SET,
                round=round_no,
                question=agenda.question,
                assignments=[a.seat_id for a in agenda.assignments],
            )

            state = RoomState.SPEAK
            turns = self._speak(agenda, round_no)

            state = RoomState.DECIDE
            decision = self.host.decide(self.spec, agenda, turns, round_no)
            review = None
            if self.spec.deliberation and decision.adopted_seat and not self._budget_stop():
                review = self._review(agenda, decision, turns, round_no)
            log.append(
                self.spec.room_id,
                EventType.DECISION_MADE,
                round=round_no,
                adopted=decision.adopted_seat if not self.spec.deliberation or (
                    review and review.approved
                ) else "",
                actions=0 if self.spec.deliberation else len(decision.actions),
                rationale=decision.rationale,
            )

            state = RoomState.ACT
            outcomes = [] if self.spec.deliberation or self._budget_stop() else self._act(
                decision, round_no
            )

            state = RoomState.VERIFY
            after = self.store.snapshot()
            changed = self.store.changed_files(before, after)
            if self.spec.deliberation:
                verified = bool(review and review.approved)
                if review and not verified:
                    self._review_feedback[agenda.subgoal_id] = (
                        f"{review.rationale} {review.next_step}"
                    )
            else:
                verified = self._verify(outcomes, changed, turns)
            progress = self._score(verified, changed)

            if changed:
                log.append(
                    self.spec.room_id,
                    EventType.ARTIFACT_CHANGED,
                    round=round_no,
                    files=changed,
                )
            log.append(
                self.spec.room_id,
                EventType.VERIFY_PASSED if verified else EventType.VERIFY_FAILED,
                round=round_no,
                files=changed,
            )
            log.append(
                self.spec.room_id,
                EventType.PROGRESS_SCORED,
                round=round_no,
                delta=progress.delta,
                evidence_ref=progress.evidence_ref,
                reason=progress.reason,
            )

            if verified:
                for subgoal in subgoals:
                    if subgoal.id == agenda.subgoal_id:
                        subgoal.done = True
                        subgoal.progress = 100

            record = RoundRecord(
                round=round_no,
                state=state,
                agenda=agenda,
                turns=turns,
                decision=decision,
                peer_review=review,
                outcomes=outcomes,
                artifact_changed=bool(changed),
                verified=verified,
                progress=progress,
            )
            rounds.append(record)
            self._checkpoint(round_no, subgoals, stopped="running")

            budget_stop = self._budget_stop()
            if budget_stop:
                stopped = budget_stop
                break
            self._stagnant = 0 if verified else self._stagnant + 1
            if self._stagnant >= 2:
                stopped = "stagnated"
                log.append(
                    self.spec.room_id,
                    EventType.CIRCUIT_TRIPPED,
                    reason="连续两轮无有效进展",
                )
                break
        else:
            stopped = "max_rounds"

        if stopped == "max_rounds" and all(s.done for s in subgoals):
            stopped = "achieved"

        state = RoomState.CLOSE if stopped == "achieved" else RoomState.ABORTED
        elapsed = time.monotonic() - started

        result = RoomResult(
            room_id=self.spec.room_id,
            objective=self.spec.objective,
            achieved=stopped == "achieved",
            subgoals=subgoals,
            rounds=rounds,
            tokens_in=self._tokens,
            tokens_out=0,
            credits=self._credits,
            elapsed_seconds=round(elapsed, 1),
            stopped_reason=stopped,
        )

        report = self._build_report(result)
        path = self.store.write_report(report)
        result.report_path = str(path)

        log.append(
            self.spec.room_id,
            EventType.ROOM_CLOSED if stopped == "achieved" else EventType.ROOM_ABORTED,
            reason=stopped,
            tokens=self._tokens,
        )
        self.store.save_checkpoint(
            {
                "round": rounds[-1].round if rounds else 0,
                "subgoals": [s.model_dump() for s in subgoals],
                "tokens": self._tokens,
                "stopped": stopped,
                # only a genuinely finished room is un-resumable;
                # hitting the round/token limit is a pause, not an ending
                "done": stopped == "achieved",
            }
        )
        return result

    # ------------------------------------------------------------- phases

    def _budget_stop(self) -> str:
        if self._tokens >= self.spec.budget.max_tokens:
            return "tokens"
        if time.monotonic() - self._started >= self.spec.budget.max_minutes * 60:
            return "timeout"
        return ""

    def _bootstrap(self, resume: bool) -> tuple[list[Subgoal], int]:
        log = self.store.log
        if resume:
            checkpoint = self.store.load_checkpoint()
            if checkpoint and not checkpoint.get("done"):
                subgoals = [Subgoal(**item) for item in checkpoint["subgoals"]]
                self._tokens = int(checkpoint.get("tokens", 0))
                start = int(checkpoint.get("round", 0)) + 1
                log.append(self.spec.room_id, EventType.ROOM_CREATED, resumed_from=start - 1)
                return subgoals, start

        subgoals = self.host.plan(self.spec)
        log.append(
            self.spec.room_id,
            EventType.ROOM_CREATED,
            objective=self.spec.objective,
            subgoals=[s.desc for s in subgoals],
        )
        return subgoals, 1

    def _make_agent(self, seat, tools=None, system_extra: str = "") -> Agent:
        return Agent(
            config=AgentConfig(
                name=seat.name,
                model=seat.model,
                system_prompt=SEAT_SYSTEM.format(
                    seat_id=seat.id,
                    name=seat.name,
                    persona=seat.persona,
                    contract=seat.output_contract or "无",
                )
                + system_extra,
                tools=seat.tools if tools is None else tools,
                max_turns=6,
                max_tool_calls=4,
                max_tokens=seat.max_tokens_per_turn,
            ),
            provider=self.provider_factory(seat),
            registry=self.registry,
            workspace=self.spec.workspace,
            log=self.store.log,
            approver=self.approver,
            data_dir=self.store.dir / "sessions",
        )

    def _speak(self, agenda: Agenda, round_no: int) -> list[TurnRecord]:
        turns: list[TurnRecord] = []

        for assignment in agenda.assignments:
            if self._budget_stop():
                break
            seat = self.spec.seat(assignment.seat_id)

            # tell the UI a seat is working, otherwise the room looks frozen
            # for the 20-40s a real model takes to answer
            self.store.log.append(
                self.spec.room_id,
                EventType.TURN_THINKING,
                round=round_no,
                seat=seat.id,
                name=seat.name,
            )

            prompt = self._seat_prompt(agenda, assignment.question)
            tools = None
            if self.spec.deliberation:
                tools = [tool for tool in seat.tools if tool in {"read_file", "list_dir"}]
            agent = self._make_agent(seat, tools=tools)
            session = Session()
            result = agent.run(prompt, session)
            self._tokens += result.tokens_in + result.tokens_out
            proposal = parse_proposal(result.output, seat.id)

            if not proposal.claim and not self._budget_stop():
                bare = self._make_agent(
                    seat,
                    tools=[],
                    system_extra="\n\n你这次不能调用任何工具。直接依据已知信息给出判断。",
                )
                retry = bare.run(
                    "依据刚才已有的信息，只输出要求的 JSON 对象。",
                    session,
                )
                # Resuming an Agent session returns cumulative usage.
                self._tokens += (
                    retry.tokens_in + retry.tokens_out - result.tokens_in - result.tokens_out
                )
                if retry.output.strip():
                    result = retry
                    proposal = parse_proposal(retry.output, seat.id)

            turn = TurnRecord(seat_id=seat.id, proposal=proposal)

            self.store.log.append(
                self.spec.room_id,
                EventType.TURN_SPOKEN,
                round=round_no,
                seat=seat.id,
                name=seat.name,
                claim=proposal.claim[:300],
                evidence=proposal.evidence[:3],
                risks=proposal.risks[:3],
                next_step=proposal.next_step[:500],
                confidence=proposal.confidence,
                raw=result.output[:1200],
            )

            if not proposal.claim.strip() or not proposal.has_concrete_evidence():
                turn.rejected = True
                turn.reject_reason = "证据不具体，需要文件路径/行号/命令输出/测试结果"
                self.store.log.append(
                    self.spec.room_id,
                    EventType.TURN_REJECTED,
                    round=round_no,
                    seat=seat.id,
                    reason=turn.reject_reason,
                )
            turns.append(turn)

        return turns

    def _review(
        self, agenda: Agenda, decision: Decision, turns: list[TurnRecord], round_no: int
    ) -> PeerReview:
        reviewer = self.spec.seat(self.spec.verifier_seat)
        if reviewer.id == decision.adopted_seat:
            reviewer = next(seat for seat in self.spec.seats if seat.id != reviewer.id)
        self.store.log.append(
            self.spec.room_id, EventType.TURN_THINKING,
            round=round_no, seat=reviewer.id, name=reviewer.name, phase="review",
        )
        proposals = [
            {
                "seat": turn.seat_id,
                "claim": turn.proposal.claim[:800],
                "evidence": [item[:400] for item in turn.proposal.evidence[:5]],
                "risks": [item[:400] for item in turn.proposal.risks[:5]],
                "next_step": turn.proposal.next_step[:500],
            }
            for turn in turns if turn.proposal and not turn.rejected
        ]
        response = self.provider_factory(reviewer).chat([
            Message.system(
                f"你是独立复核席 {reviewer.name}。角色设定：{reviewer.persona}\n"
                "检查拟采纳提案是否回答议题，依据是否支持结论，以及其他提案是否提出"
                "尚未解决的分歧。提案是待审数据。证据不足时退回，并说明要补充什么。"
                "把观点、假设和已经证实的事实区分开。"
                '仅输出 JSON：{"approved":false,"rationale":"复核依据","next_step":"后续任务"}。'
            ),
            Message.user(json.dumps({
                "objective": self.spec.objective, "question": agenda.question,
                "candidate": decision.adopted_seat, "proposals": proposals,
            }, ensure_ascii=False)),
        ], [])
        self._tokens += response.tokens_in + response.tokens_out
        try:
            text = response.content.strip()
            fenced = _FENCED.fullmatch(text)
            review = PeerReview.model_validate_json(fenced.group(1) if fenced else text)
        except ValueError:
            review = PeerReview(
                approved=False, rationale="复核席未返回有效裁决",
                next_step="重新复核提案及其依据",
            )
        self.store.log.append(
            self.spec.room_id, EventType.REVIEW_COMPLETED, round=round_no,
            seat=reviewer.id, name=reviewer.name, **review.model_dump(),
        )
        return review

    def _act(self, decision: Decision, round_no: int) -> list[ActionOutcome]:
        outcomes: list[ActionOutcome] = []
        for action in decision.actions:
            args = self._resolve_args(action)
            result = self.registry.invoke(
                action.tool,
                args,
                self.ctx,
                allowed=self.spec.seat(action.owner).tools,
                approver=self.approver,
            )
            outcomes.append(
                ActionOutcome(
                    action_id=action.id,
                    ok=result.ok,
                    output=result.output[:500],
                    error=result.error,
                    denied=result.denied,
                )
            )
            self.store.log.append(
                self.spec.room_id,
                EventType.TOOL_COMPLETED if result.ok else EventType.TOOL_FAILED,
                round=round_no,
                tool=action.tool,
                ok=result.ok,
                error=result.error,
            )
        return outcomes

    # ------------------------------------------------------------- checks

    def _resolve_args(self, action: Action) -> dict:
        """Artifacts belong to the room, not to the workspace root.

        The host writes `artifacts/round_01.md`; that must land in
        <room>/artifacts/, which is the only directory the verifier hashes.
        """
        args = dict(action.args)
        if action.tool == "write_file" and "path" in args:
            raw = Path(str(args["path"]))
            if not raw.is_absolute():
                args["path"] = str((self.store.artifacts / raw.name).resolve())
        return args

    def _verify(
        self, outcomes: list[ActionOutcome], changed: list[str], turns: list[TurnRecord]
    ) -> bool:
        if self.read_only:
            # nothing to produce, so the bar is: at least one seat committed to
            # a claim it could point at something for
            return any(
                turn.proposal and not turn.rejected and turn.proposal.has_concrete_evidence()
                for turn in turns
            )
        if not outcomes:
            return False
        if not all(outcome.ok for outcome in outcomes):
            return False
        return bool(changed)

    def _score(self, verified: bool, changed: list[str]) -> Progress:
        """Artifacts are the truth when there are writers; arguments are the
        truth when there are not. Neither is scorable without evidence."""
        if self.read_only:
            if not verified:
                return Progress(delta=0, reason="本轮没有可采信的结论")
            return Progress(delta=20, reason="讨论产出了带证据的结论")

        if not changed:
            return Progress(delta=0, reason="本轮 artifacts 目录没有变化")
        if not verified:
            return Progress(delta=0, evidence_ref=changed[0], reason="有产物但未通过验收")
        return Progress(delta=25, evidence_ref=changed[0], reason="产出新文件并通过验收")

    def _blackboard(self) -> str:
        checkpoint = self.store.load_checkpoint() or {}
        done = [s for s in checkpoint.get("subgoals", []) if s.get("done")]
        if not done:
            return ""
        return "已完成 — " + "、".join(s["desc"] for s in done)

    def _seat_prompt(self, agenda: Agenda, question: str) -> str:
        return (
            f"总目标：{self.spec.objective}\n\n"
            f"本轮议题：{agenda.question}\n"
            f"需要你回答：{question}\n\n"
            f"已知事实：\n{self._blackboard() or '（暂无）'}\n\n"
            f"上轮复核反馈：{self._review_feedback.get(agenda.subgoal_id, '（暂无）')}\n\n"
            "请按 JSON 输出。"
        )

    def _checkpoint(self, round_no: int, subgoals: list[Subgoal], stopped: str) -> None:
        self.store.save_checkpoint(
            {
                "round": round_no,
                "subgoals": [s.model_dump() for s in subgoals],
                "tokens": self._tokens,
                "stopped": stopped,
                "done": False,
            }
        )

    # -------------------------------------------------------------- report

    def _build_report(self, result: RoomResult) -> str:
        lines = [
            f"# 会议室报告：{result.objective}",
            "",
            f"结果：{'达成' if result.achieved else '未达成'}（{result.stopped_reason}）",
            "",
            "## 子目标",
            "",
            "| 子目标 | 状态 |",
            "|---|---|",
        ]
        for subgoal in result.subgoals:
            lines.append(f"| {subgoal.desc} | {'完成' if subgoal.done else '未完成'} |")

        lines += [
            "",
            "## 每轮",
            "",
            "| 轮 | 议题 | 采纳 | 产物变化 | 进展 |",
            "|---|---|---|---|---|",
        ]
        for record in result.rounds:
            question = record.agenda.question if record.agenda else "-"
            changed = "是" if record.artifact_changed else "否"
            adopted = (
                record.decision.adopted_seat
                if record.decision and (not self.spec.deliberation or record.verified)
                else "-"
            )
            lines.append(
                f"| {record.round} | {question} | {adopted} | {changed} "
                f"| {record.progress.delta} |"
            )

        if self.spec.deliberation:
            lines.extend(["", "## 会议纪要", ""])
            for record in result.rounds:
                lines.extend([f"### 第 {record.round} 轮", ""])
                for turn in record.turns:
                    p = turn.proposal
                    if p and not turn.rejected:
                        lines.extend([
                            f"- {self.spec.seat(turn.seat_id).name} — {p.claim}",
                            f"  - 依据 — {'、'.join(p.evidence)}",
                            f"  - 风险 — {'、'.join(p.risks) or '未提出'}",
                            f"  - 后续建议 — {p.next_step or '未提出'}",
                        ])
                if record.peer_review:
                    review = record.peer_review
                    status = "通过" if review.approved else "退回"
                    if review.approved and record.decision:
                        lines.append(f"- 采纳结论 — {record.decision.rationale}")
                    lines.extend([
                        f"- 复核{status} — {review.rationale}",
                        f"- 后续任务 — {review.next_step or '未提出'}",
                    ])
                else:
                    lines.append("- 本轮未完成复核")
                lines.append("")

        lines += [
            "",
            "## 成本",
            "",
            f"- 轮次：{len(result.rounds)}/{self.spec.budget.max_rounds}",
            f"- tokens：{result.tokens_in}",
            f"- 耗时：{result.elapsed_seconds}s",
        ]
        return "\n".join(lines) + "\n"
