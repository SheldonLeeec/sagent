"""Provider registry.

`get_provider("mock")` in dev. A real one (OpenAI-compatible / Anthropic) plugs
in here later without touching the agent loop.
"""

from __future__ import annotations

from .base import ChatResponse, Message, Provider, ToolCall, estimate_tokens
from .mock import MockProvider, call_tool, reply

__all__ = [
    "ChatResponse",
    "Message",
    "Provider",
    "ToolCall",
    "estimate_tokens",
    "MockProvider",
    "call_tool",
    "reply",
    "get_provider",
]


def get_provider(name: str = "mock", **kwargs) -> Provider:
    if name == "mock":
        return MockProvider(**kwargs)
    raise ValueError(f"unknown provider: {name!r}. only 'mock' is wired up so far.")
