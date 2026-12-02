"""Provider tests — no network calls, only encoding and error paths."""

from __future__ import annotations

import pytest

from sagent.providers.base import Message, ToolCall
from sagent.providers.openai_compat import OpenAICompatProvider, ProviderError


def test_encodes_assistant_tool_calls() -> None:
    message = Message(
        role="assistant",
        content="",
        tool_calls=[ToolCall(id="c1", name="read_file", arguments={"path": "a.txt"})],
    )
    encoded = OpenAICompatProvider._encode(message)

    assert encoded["role"] == "assistant"
    assert encoded["tool_calls"][0]["function"]["name"] == "read_file"
    assert '"path"' in encoded["tool_calls"][0]["function"]["arguments"]


def test_encodes_tool_result() -> None:
    message = Message(role="tool", content="ok", tool_call_id="c1", name="read_file")
    encoded = OpenAICompatProvider._encode(message)

    assert encoded["role"] == "tool"
    assert encoded["tool_call_id"] == "c1"


def test_missing_api_key_is_reported_clearly() -> None:
    with pytest.raises(ProviderError, match="API key"):
        OpenAICompatProvider(api_key="", base_url="https://example.com", model="x")


def test_malformed_tool_arguments_become_empty_dict() -> None:
    calls = OpenAICompatProvider._decode_tool_calls(
        [{"id": "1", "function": {"name": "f", "arguments": "{not json"}}]
    )
    assert calls[0].name == "f"
    assert calls[0].arguments == {}


def test_unknown_preset_is_rejected() -> None:
    from sagent.providers import get_provider

    with pytest.raises(ValueError):
        get_provider("no-such-provider")
