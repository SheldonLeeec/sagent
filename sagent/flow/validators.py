"""Graph checks.

A flow that cannot terminate, or whose rejections point at nodes that never
run, should be refused before it spends a single token. These checks are cheap
and catch the mistakes people actually make.
"""

from __future__ import annotations

from .models import FlowSpec, NodeKind

ACCEPTANCE_MARKERS = (
    "完成",
    "通过",
    "生成",
    "修复",
    "实现",
    "替换",
    "删除",
    "新增",
    "输出",
    "跑通",
    "整理",
)


def _walk_pass_chain(spec: FlowSpec) -> tuple[list[str], str | None]:
    """Follow on_pass from entry. Returns (visited order, cycle description)."""
    seen: list[str] = []
    node_id: str | None = spec.entry

    while node_id:
        if node_id in seen:
            return seen, " -> ".join(seen + [node_id])
        seen.append(node_id)
        node_id = spec.node(node_id).on_pass

    return seen, None


def validate_flow(spec: FlowSpec) -> list[str]:
    problems: list[str] = []
    ids = spec.node_ids()

    if len(ids) != len(spec.nodes):
        problems.append("节点 id 有重复")

    if spec.entry not in ids:
        problems.append(f"entry={spec.entry!r} 不在节点列表里")
        return problems  # 后续检查都依赖 entry，先停

    if not any(marker in spec.objective for marker in ACCEPTANCE_MARKERS):
        problems.append(
            "objective 缺少可验收的动词（完成/通过/生成/修复…），无法判断成败"
        )

    # 引用完整性
    for node in spec.nodes:
        for field_name in ("on_pass", "on_fail", "escalate_to"):
            ref = getattr(node, field_name)
            if ref and ref not in ids:
                problems.append(f"节点 {node.id} 的 {field_name}={ref!r} 不存在")
        for child in node.parallel:
            if child not in ids:
                problems.append(f"节点 {node.id} 的 parallel 引用了不存在的 {child!r}")
            elif spec.node(child).kind is not NodeKind.REVIEW:
                problems.append(f"节点 {node.id} 的 parallel 里 {child!r} 不是 review 节点")

    # pass 链必须终止
    visited, cycle = _walk_pass_chain(spec)
    if cycle:
        problems.append(f"on_pass 形成环，永远不会结束：{cycle}")

    # 驳回必须回到一个会跑到的节点，否则是死路
    for node in spec.nodes:
        if node.on_fail and node.on_fail not in visited:
            problems.append(
                f"节点 {node.id} 的 on_fail={node.on_fail!r} 不在主链路上，驳回后无法继续"
            )

    # 结构完整性
    kinds = {node.kind for node in spec.nodes}
    if NodeKind.EXECUTE not in kinds:
        problems.append("没有任何 execute 节点，流水线不会真正干活")
    if NodeKind.REVIEW not in kinds and NodeKind.GATE not in kinds:
        problems.append("没有 review 或 gate 节点，等于没有质量门禁")
    if NodeKind.ACCEPT not in kinds:
        problems.append("没有 accept 节点，缺少顶层验收")
    if NodeKind.GATE in kinds and not any(
        node.parallel for node in spec.nodes if node.kind is NodeKind.GATE
    ):
        problems.append("gate 节点没有配置 parallel 子审查")

    # 角色引用
    actor_ids = {actor.id for actor in spec.actors}
    for node in spec.nodes:
        if node.seat and node.seat not in actor_ids:
            problems.append(f"节点 {node.id} 的 seat={node.seat!r} 不在 actors 里")

    return problems


def assert_valid(spec: FlowSpec) -> None:
    problems = validate_flow(spec)
    if problems:
        bullets = "\n".join(f"  - {item}" for item in problems)
        raise ValueError(f"工作流配置不合法：\n{bullets}")
