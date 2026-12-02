"""The single-agent loop.

    build context -> ask model -> if tool calls: execute, feed back -> repeat

Everything above this (chat UI, council seats, scheduled tasks) drives the same
loop. There is no second implementation of "how an agent thinks".
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

from ..events import EventLog, EventType
from ..providers.base import Message, Provider
from ..skills import SkillStore, render_for_prompt
from ..tools.registry import Approver, RiskLevel, ToolContext, ToolRegistry
from .session import Session


class AgentConfig(BaseModel):
    name: str = "assistant"
    model: str = "mock"
    system_prompt: str = (
        "You are a capable assistant running on the user's machine. "
        "Use tools when they help. Be concise. When the task is done, say so plainly."
    )
    tools: list[str] | None = None  # None means every registered tool
    max_turns: int = 40
    max_tokens: int = 200_000
    # 0 = unlimited. A seat in a meeting gets a small number so it stops
    # reading files and actually answers.
    max_tool_calls: int = 0


class AgentResult(BaseModel):
    output: str
    turns: int
    tokens_in: int
    tokens_out: int
    tool_calls: int
    stopped_reason: str
    session_id: str
    tools_used: list[str] = Field(default_factory=list)
    skills_used: list[str] = Field(default_factory=list)


class Agent:
    def __init__(
        self,
        config: AgentConfig,
        provider: Provider,
        registry: ToolRegistry,
        workspace: Path,
        log: EventLog | None = None,
        approver: Approver | None = None,
        data_dir: Path | None = None,
        skills: SkillStore | None = None,
    ) -> None:
        self.config = config
        self.provider = provider
        self.registry = registry
        self.ctx = ToolContext(workspace=workspace)
        self.log = log or EventLog(workspace / ".sagent" / "events.jsonl")
        self.approver = approver
        self.data_dir = data_dir or (workspace / ".sagent" / "sessions")
        self.skills = skills
        self._matched_skills: list = []

    def run(self, task: str, session: Session | None = None) -> AgentResult:
        session = session or Session()
        fresh = not session.messages

        if fresh:
            prompt = self.config.system_prompt
            if self.skills:
                self._matched_skills = self.skills.match(task)
                if self._matched_skills:
                    prompt = prompt + "\n\n" + render_for_prompt(self._matched_skills)
            session.messages.append(Message.system(prompt))
            self.log.append(session.id, EventType.SESSION_STARTED, task=task)

        # appended on every run, so continuing a session keeps its history
        session.messages.append(Message.user(task))

        tool_calls_made = 0
        tools_used: list[str] = []
        stopped = "max_turns"
        tool_schemas = self.registry.as_openai_tools(self.config.tools)

        for _ in range(self.config.max_turns):
            if session.tokens_in + session.tokens_out >= self.config.max_tokens:
                stopped = "budget"
                break

            session.turns += 1
            self.log.append(session.id, EventType.TURN_STARTED, turn=session.turns)

            response = self.provider.chat(session.messages, tool_schemas)
            session.tokens_in += response.tokens_in
            session.tokens_out += response.tokens_out

            self.log.append(
                session.id,
                EventType.MODEL_RESPONDED,
                tokens_in=response.tokens_in,
                tokens_out=response.tokens_out,
                content_preview=response.content[:200],
                tool_calls=[c.name for c in response.tool_calls],
            )

            session.messages.append(
                Message(role="assistant", content=response.content, tool_calls=response.tool_calls)
            )

            if not response.tool_calls:
                stopped = "completed"
                break

            for call in response.tool_calls:
                if self.config.max_tool_calls and tool_calls_made >= self.config.max_tool_calls:
                    session.messages.append(
                        Message.tool_result(
                            call.id,
                            "工具调用次数已达上限。不要再请求工具，立即基于已有信息给出结论。",
                            call.name,
                        )
                    )
                    continue

                tool_calls_made += 1
                tools_used.append(call.name)
                observation = self._execute(session.id, call.id, call.name, call.arguments)
                session.messages.append(Message.tool_result(call.id, observation, call.name))

            self._checkpoint(session)

        self._checkpoint(session)
        session.open = stopped == "completed"
        self.log.append(session.id, EventType.SESSION_CLOSED, reason=stopped)

        if self.skills and self._matched_skills:
            for skill in self._matched_skills:
                try:
                    self.skills.bump(skill)
                except OSError:
                    pass

        return AgentResult(
            output=session.last_assistant_text,
            turns=session.turns,
            tokens_in=session.tokens_in,
            tokens_out=session.tokens_out,
            tool_calls=tool_calls_made,
            stopped_reason=stopped,
            session_id=session.id,
            tools_used=tools_used,
            skills_used=[s.name for s in self._matched_skills],
        )

    def _execute(self, session_id: str, call_id: str, name: str, args: dict[str, Any]) -> str:
        spec = self.registry.get(name)
        risk = spec.spec.risk if spec else RiskLevel.L0_READ

        self.log.append(session_id, EventType.TOOL_REQUESTED, tool=name, args=args, risk=str(risk))

        if risk.needs_approval:
            self.log.append(
                session_id,
                EventType.GATE_REQUESTED,
                tool=name,
                args=args,
                risk=str(risk),
            )

        result = self.registry.invoke(
            name, args, self.ctx, allowed=self.config.tools, approver=self.approver
        )

        if result.blocked_by:
            self.log.append(
                session_id,
                EventType.POLICE_TRIPPED,
                tool=name,
                guard=result.blocked_by,
                reason=result.error,
            )

        if risk.needs_approval:
            self.log.append(
                session_id,
                EventType.GATE_RESOLVED,
                tool=name,
                approved=result.ok,
                denied=result.denied,
            )

        self.log.append(
            session_id,
            EventType.TOOL_COMPLETED if result.ok else EventType.TOOL_FAILED,
            tool=name,
            ok=result.ok,
            error=result.error,
            output_preview=result.output[:300],
            duration_ms=result.duration_ms,
        )
        return result.as_observation()

    def _checkpoint(self, session: Session) -> None:
        session.save(self.data_dir / f"{session.id}.json")
