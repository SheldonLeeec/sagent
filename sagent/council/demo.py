"""A scripted room that proves the state machine works without spending money.

Every seat gets canned responses that look like real proposals. The point is
to watch AGENDA -> SPEAK -> DECIDE -> ACT -> VERIFY run and produce artifacts,
not to get genuine reasoning out of a mock.
"""

from __future__ import annotations

from pathlib import Path

from ..providers.base import ChatResponse
from .models import Budget, RoomSpec, SeatSpec

_SEAT_SCRIPT: dict[str, list[str]] = {
    "architect": [
        (
            '{"claim":"项目当前只有文档和配置，包目录还没建起来",'
            '"evidence":["根目录只有 README.md、pyproject.toml、docs/",'
            '"docs/ 下有两个设计文档，没有 sagent/ 包目录"],'
            '"risks":["过早拆分目录会增加维护负担"],'
            '"next_step":"先建立 sagent/ 四层目录","confidence":80}'
        ),
        (
            '{"claim":"四层目录已建立，但缺失的导入入口还没补齐",'
            '"evidence":["sagent/providers/ 与 sagent/tools/ 需要 __init__.py 导出",'
            '"council/__init__.py 只有空的导出列表"],'
            '"risks":[],"next_step":"补齐 __init__.py 导出","confidence":75}'
        ),
    ],
    "implementer": [
        (
            '{"claim":"可以按 providers/tools/agent/council 四层拆分",'
            '"evidence":["sagent/ 目录当前不存在，新建成本低",'
            '"参考 docs/02-council-spec-v1.0.md 第 1 节的对象模型"],'
            '"risks":["agent 与 council 之间可能出现循环导入"],'
            '"next_step":"创建四层目录并写 models","confidence":85}'
        ),
        (
            '{"claim":"结构说明应落到 artifacts/structure.md，而不是塞回 docs",'
            '"evidence":["docs/ 存放的是设计文档，属于长期内容",'
            '"artifacts/ 存放每次运行的产物，属于过程内容"],'
            '"risks":[],"next_step":"生成 structure.md","confidence":82}'
        ),
    ],
    "reviewer": [
        (
            '{"claim":"缺少结构说明文件，只在轮次记录里提过一句",'
            '"evidence":["artifacts/round_01.md 只写了结论",'
            '"docs/ 目录下没有 structure.md"],'
            '"risks":["后来的人无法快速理解分层"],'
            '"next_step":"补充 structure.md","confidence":88}'
        ),
        (
            '{"claim":"冒烟测试尚未运行，没有任何执行输出",'
            '"evidence":["tests/ 目录不存在","没有 pytest 的执行记录"],'
            '"risks":["无法确认导入链路是否真的通"],'
            '"next_step":"添加 tests/test_smoke.py 并运行","confidence":90}'
        ),
    ],
}


def build_demo(workspace: Path) -> tuple[RoomSpec, dict[str, list[ChatResponse]]]:
    spec = RoomSpec(
        room_id="demo_001",
        objective="建立包目录结构，生成一份结构说明，跑通冒烟测试",
        workspace=workspace,
        seats=[
            SeatSpec(
                id="architect",
                name="架构师",
                persona="保守，优先考虑兼容性和可回滚，反对没有依据的改动",
                tools=["read_file", "list_dir"],
                output_contract="必须给出 方案 / 风险 / 回滚路径",
                role_id="architect",
            ),
            SeatSpec(
                id="implementer",
                name="实现者",
                persona="务实，只做必要改动，拒绝顺手重构",
                tools=["read_file", "list_dir", "write_file"],
                write_scope=".",
                output_contract="只描述本轮要落地的改动",
                role_id="implementer",
            ),
            SeatSpec(
                id="reviewer",
                name="审查者",
                persona="挑刺，专门找边界问题和缺失项，默认假设实现者有疏漏",
                tools=["read_file", "list_dir"],
                output_contract="只输出问题清单，每条带文件或行号",
                role_id="reviewer",
            ),
        ],
        budget=Budget(max_rounds=4, max_tokens=200_000, max_minutes=10, max_credits=100),
        verifier_seat="reviewer",
    )

    scripts = {
        seat_id: [ChatResponse(content=text) for text in texts]
        for seat_id, texts in _SEAT_SCRIPT.items()
    }
    return spec, scripts
