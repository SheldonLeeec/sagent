"""A scripted flow that proves the machine turns without spending money.

The script deliberately fails the first implementation pass (no artifact) so
you can watch a rejection go back to the right station instead of restarting
the whole pipeline.
"""

from __future__ import annotations

from pathlib import Path

from ..providers.base import ChatResponse
from ..providers.mock import call_tool, reply
from .models import ActorSpec, Budget, FlowSpec, NodeKind, NodeSpec

ARTIFACT = ".sagent/flow_out/structure.md"


def _pass(reason: str) -> ChatResponse:
    return reply(f'{{"verdict":"pass","reason":"{reason}","evidence":["{ARTIFACT}"]}}')


def build_demo(workspace: Path) -> tuple[FlowSpec, dict[str, list[ChatResponse]]]:
    spec = FlowSpec(
        flow_id="demo_flow",
        objective="生成一份项目结构说明，并通过三项检查",
        workspace=workspace,
        entry="dispatch",
        actors=[
            ActorSpec(
                id="pm",
                name="派单员",
                persona="负责拆解目标与最终验收，不下场实现",
                tools=["read_file", "list_dir"],
                role_id="architect",
            ),
            ActorSpec(
                id="dev",
                name="实现者",
                persona="务实，只做必要改动，写完文件就停",
                tools=["read_file", "list_dir", "write_file"],
                role_id="implementer",
            ),
            ActorSpec(
                id="checker",
                name="检查者",
                persona="挑刺，专门找缺失和矛盾，默认假设实现者有疏漏",
                tools=["read_file", "list_dir"],
                role_id="reviewer",
            ),
        ],
        nodes=[
            NodeSpec(
                id="dispatch",
                kind=NodeKind.DISPATCH,
                seat="pm",
                prompt="把目标拆成三个以内的步骤，说明每步谁来做。",
                on_pass="impl",
            ),
            NodeSpec(
                id="impl",
                kind=NodeKind.EXECUTE,
                seat="dev",
                prompt=f"写下项目结构说明，保存到 {ARTIFACT}。",
                on_pass="gate",
                on_fail="impl",
                requires_artifacts=[ARTIFACT],
                max_attempts=2,
                escalate_to="audit",
            ),
            NodeSpec(
                id="gate",
                kind=NodeKind.GATE,
                parallel=["check_content", "check_consistency", "check_layering"],
                on_pass="accept",
                on_fail="impl",
            ),
            NodeSpec(
                id="check_content",
                kind=NodeKind.REVIEW,
                seat="checker",
                prompt="检查结构说明是否覆盖了主要模块，缺一个就判 fail。",
            ),
            NodeSpec(
                id="check_consistency",
                kind=NodeKind.REVIEW,
                seat="checker",
                prompt="检查说明里的路径是否真实存在，对不上就判 fail。",
            ),
            NodeSpec(
                id="check_layering",
                kind=NodeKind.REVIEW,
                seat="checker",
                prompt="检查分层描述是否与代码结构一致，含糊不清就判 fail。",
            ),
            NodeSpec(
                id="audit",
                kind=NodeKind.REVIEW,
                seat="checker",
                prompt="前几轮都没过，这次专门查逻辑漏洞与自相矛盾之处。",
                on_pass="impl",
            ),
            NodeSpec(
                id="accept",
                kind=NodeKind.ACCEPT,
                seat="pm",
                prompt="对照最初的目标做最终确认：结构说明是否已经完成并且通过检查。",
            ),
        ],
        budget=Budget(
            max_nodes=20,
            max_tokens=200_000,
            max_minutes=10,
            max_attempts_per_node=2,
        ),
    )

    scripts: dict[str, list[ChatResponse]] = {
        "pm": [
            reply("拆成三步：先看清目录，再写结构说明，最后过三项检查。"),
            _pass("结构说明已生成，三项检查全部通过"),
        ],
        "dev": [
            # first pass: talks but writes nothing -> rejected on artifacts
            reply("先确认一下目录结构，再动手写。"),
            # second pass: actually produces the file
            call_tool("write_file", "c1", path=ARTIFACT, content=_sample_doc()),
            reply(f"已写入 {ARTIFACT}"),
        ],
        "checker": [
            _pass("结构覆盖了主要模块"),
            _pass("说明里的路径都能对上"),
            _pass("分层描述与代码结构一致"),
        ],
    }
    return spec, scripts


def _sample_doc() -> str:
    return (
        "# 项目结构\n\n"
        "## 分层\n"
        "- sagent/providers：模型接入，统一 token 计量\n"
        "- sagent/tools：工具注册表与风险分级\n"
        "- sagent/agent：单 agent 循环\n"
        "- sagent/council：会议室编排\n"
        "- sagent/flow：流水线编排\n"
        "- sagent/web：本地客户端接口\n"
    )
