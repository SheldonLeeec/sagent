"""Provider registry.

`get_provider("mock")` in tests, `get_provider("deepseek")` in real use.
"""

from __future__ import annotations

from .base import ChatResponse, Message, Provider, ToolCall, estimate_tokens
from .mock import MockProvider, call_tool, reply
from .openai_compat import PRESETS, OpenAICompatProvider, ProviderError

__all__ = [
    "ChatResponse",
    "Message",
    "Provider",
    "ToolCall",
    "estimate_tokens",
    "MockProvider",
    "OpenAICompatProvider",
    "ProviderError",
    "PRESETS",
    "call_tool",
    "reply",
    "get_provider",
]


def get_provider(name: str = "mock", **kwargs) -> Provider:
    if name == "mock":
        return MockProvider(**kwargs)
    if name in PRESETS:
        return OpenAICompatProvider.from_preset(name, **kwargs)
    raise ValueError(f"未知 provider: {name!r}。可选：mock, {', '.join(PRESETS)}")
