"""Mock provider — lets the whole engine run without spending a cent.

Two modes:
    scripted   pop responses from a list (used by council demos and tests)
    default    always reply with the same text
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from typing import Any

from .base import ChatResponse, Message, Provider, ToolCall, estimate_tokens

Responder = Callable[[list[Message]], ChatResponse]


class MockProvider(Provider):
    name = "mock"

    def __init__(
        self,
        script: list[ChatResponse | Responder] | None = None,
        default_text: str = "（mock）已完成。",
        model_name: str = "mock-1",
    ) -> None:
        self.script: list[ChatResponse | Responder] = list(script or [])
        self.default_text = default_text
        self.model_name = model_name
        self.calls: list[list[Message]] = []
        # parallel review nodes call the same seat concurrently
        self._lock = threading.Lock()

    def chat(
        self,
        messages: list[Message],
        tools: list[dict[str, Any]] | None = None,
        **kwargs: Any,
    ) -> ChatResponse:
        with self._lock:
            self.calls.append(list(messages))
            item = self.script.pop(0) if self.script else None

        response = item(messages) if callable(item) else item
        if response is None:
            response = ChatResponse(content=self.default_text)

        if not response.tokens_in:
            response.tokens_in = sum(estimate_tokens(m.content) for m in messages)
        if not response.tokens_out:
            response.tokens_out = estimate_tokens(response.content)
        response.model = response.model or self.model_name
        return response


def reply(text: str) -> ChatResponse:
    return ChatResponse(content=text)


def call_tool(name: str, call_id: str = "call_1", **arguments: Any) -> ChatResponse:
    return ChatResponse(
        content="",
        tool_calls=[ToolCall(id=call_id, name=name, arguments=arguments)],
        finish_reason="tool_calls",
    )
