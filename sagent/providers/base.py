"""One interface for every model.

Token accounting happens here and only here. The credit ledger downstream
never guesses — it reads `ChatResponse.tokens_in/out`.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any, Literal

from pydantic import BaseModel, Field

Role = Literal["system", "user", "assistant", "tool"]


class ToolCall(BaseModel):
    id: str
    name: str
    arguments: dict[str, Any] = Field(default_factory=dict)


class Message(BaseModel):
    role: Role
    content: str = ""
    tool_calls: list[ToolCall] = Field(default_factory=list)
    tool_call_id: str | None = None
    name: str | None = None

    @classmethod
    def system(cls, text: str) -> "Message":
        return cls(role="system", content=text)

    @classmethod
    def user(cls, text: str) -> "Message":
        return cls(role="user", content=text)

    @classmethod
    def tool_result(cls, call_id: str, text: str, name: str | None = None) -> "Message":
        return cls(role="tool", content=text, tool_call_id=call_id, name=name)


class ChatResponse(BaseModel):
    content: str = ""
    tool_calls: list[ToolCall] = Field(default_factory=list)
    tokens_in: int = 0
    tokens_out: int = 0
    finish_reason: str = "stop"
    model: str = ""

    @property
    def wants_tools(self) -> bool:
        return bool(self.tool_calls)


class Provider(ABC):
    """A model endpoint. Implementations must fill in token counts."""

    name: str = "base"

    @abstractmethod
    def chat(
        self,
        messages: list[Message],
        tools: list[dict[str, Any]] | None = None,
        **kwargs: Any,
    ) -> ChatResponse:
        ...


def estimate_tokens(text: str) -> int:
    """Rough token count. Good enough for budgeting, replaced later by real usage."""
    if not text:
        return 0
    return max(1, len(text) // 3)
