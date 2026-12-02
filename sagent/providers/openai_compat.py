"""OpenAI-compatible chat provider.

DeepSeek, Moonshot, Qwen, OpenAI and most others speak the same
`/chat/completions` protocol. One implementation covers them all.

Uses urllib on purpose: no extra dependency, and it lets us bypass the
system proxy, which is the single most common reason a request fails here.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Any

from .base import ChatResponse, Message, Provider, ToolCall

PRESETS: dict[str, dict[str, str]] = {
    "deepseek": {
        "base_url": "https://api.deepseek.com",
        "model": "deepseek-chat",
        "key_env": "DEEPSEEK_API_KEY",
    },
    "openai": {
        "base_url": "https://api.openai.com/v1",
        "model": "gpt-4o",
        "key_env": "OPENAI_API_KEY",
    },
    "moonshot": {
        "base_url": "https://api.moonshot.cn/v1",
        "model": "moonshot-v1-8k",
        "key_env": "MOONSHOT_API_KEY",
    },
}


class ProviderError(RuntimeError):
    pass


class OpenAICompatProvider(Provider):
    name = "openai-compat"

    def __init__(
        self,
        api_key: str,
        base_url: str,
        model: str,
        timeout: int = 120,
        temperature: float = 0.7,
    ) -> None:
        if not api_key:
            raise ProviderError(
                "缺少 API key。请在项目根目录的 .env 里写一行：DEEPSEEK_API_KEY=sk-..."
            )
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.timeout = timeout
        self.temperature = temperature
        # Empty ProxyHandler = ignore http_proxy/https_proxy env vars.
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    @classmethod
    def from_preset(cls, preset: str, model: str | None = None, **kwargs) -> "OpenAICompatProvider":
        if preset not in PRESETS:
            raise ProviderError(f"未知的 provider: {preset}，可选：{', '.join(PRESETS)}")
        cfg = PRESETS[preset]

        # settings panel wins, then environment, then preset default
        from ..config import load_app_config

        app = load_app_config()
        api_key = app.keys.get(preset) or os.getenv(cfg["key_env"], "")
        chosen = (
            model
            or app.models.get(preset)
            or os.getenv(f"{preset.upper()}_MODEL")
            or cfg["model"]
        )
        return cls(
            api_key=api_key,
            base_url=os.getenv(f"{preset.upper()}_BASE_URL", cfg["base_url"]),
            model=chosen,
            **kwargs,
        )

    def chat(
        self,
        messages: list[Message],
        tools: list[dict[str, Any]] | None = None,
        **kwargs: Any,
    ) -> ChatResponse:
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": [self._encode(m) for m in messages],
            "temperature": kwargs.get("temperature", self.temperature),
        }
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"

        data = self._post("/chat/completions", payload)

        choices = data.get("choices") or []
        if not choices:
            raise ProviderError(f"响应里没有 choices：{json.dumps(data)[:300]}")
        message = choices[0].get("message") or {}

        usage = data.get("usage") or {}
        return ChatResponse(
            content=message.get("content") or "",
            tool_calls=self._decode_tool_calls(message.get("tool_calls")),
            tokens_in=int(usage.get("prompt_tokens", 0)),
            tokens_out=int(usage.get("completion_tokens", 0)),
            finish_reason=choices[0].get("finish_reason", "stop"),
            model=data.get("model", self.model),
        )

    # ----------------------------------------------------------- internals

    def _post(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        url = f"{self.base_url}{path}"
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            url,
            data=body,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.api_key}",
            },
        )
        try:
            with self._opener.open(request, timeout=self.timeout) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:500]
            raise ProviderError(self._explain(exc.code, detail)) from exc
        except urllib.error.URLError as exc:
            raise ProviderError(f"连接失败：{exc.reason}。检查网络或 base_url。") from exc

    @staticmethod
    def _explain(code: int, detail: str) -> str:
        hints = {
            401: "API key 无效或未生效",
            402: "账户余额不足",
            429: "请求过于频繁，被限流",
            500: "服务端错误，可稍后重试",
            503: "服务暂不可用",
        }
        hint = hints.get(code, "请求失败")
        return f"HTTP {code}：{hint}\n{detail}"

    @staticmethod
    def _encode(message: Message) -> dict[str, Any]:
        if message.role == "tool":
            return {
                "role": "tool",
                "tool_call_id": message.tool_call_id or "",
                "content": message.content,
            }
        if message.role == "assistant" and message.tool_calls:
            return {
                "role": "assistant",
                "content": message.content or None,
                "tool_calls": [
                    {
                        "id": call.id,
                        "type": "function",
                        "function": {
                            "name": call.name,
                            "arguments": json.dumps(call.arguments, ensure_ascii=False),
                        },
                    }
                    for call in message.tool_calls
                ],
            }
        return {"role": message.role, "content": message.content}

    @staticmethod
    def _decode_tool_calls(raw: Any) -> list[ToolCall]:
        calls: list[ToolCall] = []
        for item in raw or []:
            function = item.get("function") or {}
            try:
                arguments = json.loads(function.get("arguments") or "{}")
            except json.JSONDecodeError:
                arguments = {}
            calls.append(
                ToolCall(
                    id=item.get("id", ""),
                    name=function.get("name", ""),
                    arguments=arguments if isinstance(arguments, dict) else {},
                )
            )
        return calls
