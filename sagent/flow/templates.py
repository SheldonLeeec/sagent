"""Flow templates.

`build_simple_flow` is the default shape: one implementer, three parallel
reviewers with different concerns, one acceptance gate. It has no
`requires_artifacts` because the flow cannot know what files a task should
produce — quality is decided by the reviewers instead.
"""

from __future__ import annotations

from pathlib import Path

from .models import ActorSpec, Budget, FlowSpec, NodeKind, NodeSpec


def build_simple_flow(objective: str, workspace: Path, flow_id: str) -> FlowSpec:
    return FlowSpec(
        flow_id=flow_id,
        objective=objective,
        workspace=workspace,
        entry="dispatch",
        budget=Budget(
            max_nodes=24,
            max_tokens=600_000,
            max_minutes=30,
            max_attempts_per_node=2,
        ),
        actors=[
            ActorSpec(
                id="pm",
                name="派单员",
                persona="拆解目标与最终验收，不下场实现",
                tools=["read_file", "list_dir"],
                role_id="architect",
            ),
            ActorSpec(
                id="dev",
                name="实现者",
                persona="务实，只改必要文件，改完就停，不顺手重构",
                tools=["read_file", "list_dir", "write_file", "run_shell"],
                role_id="implementer",
            ),
            ActorSpec(
                id="checker",
                name="检查者",
                persona="挑刺，只报问题不给方案，默认假设实现有疏漏",
                tools=["read_file", "list_dir"],
                role_id="reviewer",
            ),
        ],
        nodes=[
            NodeSpec(
                id="dispatch",
                kind=NodeKind.DISPATCH,
                seat="pm",
                prompt=f"把这个目标拆成三步以内的工序：{objective}。说明每步谁做、产出什么。",
                on_pass="impl",
            ),
            NodeSpec(
                id="impl",
                kind=NodeKind.EXECUTE,
                seat="dev",
                prompt=(
                    f"完成这个任务：{objective}\n"
                    "只改必要的文件。完成后说明改了哪些、为什么这么改。"
                ),
                on_pass="gate",
                on_fail="impl",
                max_attempts=2,
                escalate_to="audit",
            ),
            NodeSpec(
                id="gate",
                kind=NodeKind.GATE,
                parallel=["check_logic", "check_security", "check_style"],
                on_pass="accept",
                on_fail="impl",
            ),
            NodeSpec(
                id="check_logic",
                kind=NodeKind.REVIEW,
                seat="checker",
                prompt=f"检查是否真的做到了：{objective}。有遗漏或边界没处理就判 fail。",
            ),
            NodeSpec(
                id="check_security",
                kind=NodeKind.REVIEW,
                seat="checker",
                prompt="检查安全与副作用：有没有越权操作、破坏性改动、把数据写到不该写的地方。",
            ),
            NodeSpec(
                id="check_style",
                kind=NodeKind.REVIEW,
                seat="checker",
                prompt="检查结构与可维护性：职责是否清晰，有没有把逻辑塞到错的层里。",
            ),
            NodeSpec(
                id="audit",
                kind=NodeKind.REVIEW,
                seat="checker",
                prompt="前几轮都没过，这次专门查潜藏的逻辑漏洞和自相矛盾之处，逐条指出。",
                on_pass="impl",
            ),
            NodeSpec(
                id="accept",
                kind=NodeKind.ACCEPT,
                seat="pm",
                prompt=f"对照最初目标做最终确认：{objective}。是否完成、有没有遗留问题。",
            ),
        ],
    )
