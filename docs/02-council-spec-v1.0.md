# 会议室（Council）设计规格 v1.0

> 目标：写成可以直接照着编码的程度，不是概念描述。
> 运行环境：Windows 主机（电脑端 Runtime 内的独立 Python 进程）
> 依赖形态：会议室引擎调 LLM + 调本地执行器（MCP），不直接碰系统 API。
> 状态：可开发

---

## 0. 三条设计原则（违背任何一条，会议室必然退化成烧钱的聊天室）

**原则一：Host 只做元决策，不做技术决策。**
Host 负责"谁来回答、谁对、结不结束"，**不负责"怎么做"**。一旦 Host 开始给方案，Seat 就会变成橡皮图章，整个会议室退化为单 agent 多轮自问自答——这是多智能体系统最常见、也最隐蔽的失败。

**原则二：产物即真相（artifact-anchored）。**
为每个子目标预先写明验收条件。文件修改用内容差异和测试结果验收；只读审查用可复核的发现验收；阻止误操作用拒绝记录和目标状态验收。每个条件首次通过时计分。

**原则三：发言必须带证据，否则拒收。**
每个 Seat 的输出强制结构化，`evidence` 字段为空直接被 Host 打回。这一条能过滤掉 90% 的空话，成本极低、收益极高。

---

## 1. 术语与对象模型

| 对象 | 定义 | 生命周期 |
|---|---|---|
| **Room** | 一个带目标、预算、席位的议事容器 | 创建 → 关闭 |
| **Seat** | 一个 AI 角色（人格 + 模型 + 工具白名单 + 输出契约） | 随 Room |
| **Host** | 元决策者，独立于 Seat，不占席位 | 随 Room |
| **Round** | 一次完整的"议题→发言→裁决→执行→验收" | 循环单位 |
| **Turn** | 单个 Seat 的一次发言 | Round 内 |
| **Agenda** | 本轮唯一要解决的问题（一句话，可判定） | Round 内 |
| **Proposal** | Seat 的结构化主张（claim + evidence + risk + next） | Turn 产物 |
| **Decision** | Host 的裁决（采纳谁 / 做什么 / 谁做） | Round 产物 |
| **Action** | 一个可执行的原子操作（工具调用） | Decision 产物 |
| **Artifact** | 落到磁盘的产物（文件、diff、测试报告） | 全局 |
| **Gate** | 需要人类批准的动作拦截点 | 事件 |
| **Blackboard** | Host 维护的压缩事实区，所有 Seat 只读 | 全局 |
| **Event** | 一切状态变化的 append-only 记录 | 全局 |

**关键约束：Seat 之间不直接对话。** 所有信息经 Blackboard 中转，由 Host 决定谁能看到什么。这是防止"两个 agent 互相带偏"的唯一可靠办法。

---

## 2. 数据契约

### 2.1 Room 配置

```python
from pydantic import BaseModel, Field
from typing import Literal
from datetime import datetime

class Budget(BaseModel):
    max_rounds: int = 12
    max_tokens: int = 800_000
    max_minutes: int = 40
    max_credits: int = 500

class SeatSpec(BaseModel):
    id: str
    name: str
    model: str                          # 如 "claude-sonnet-4.5"
    persona: str                        # 必填，且必须包含"反对面"
    tools: list[str]                    # 白名单，不是黑名单
    write_scope: str | None = None      # 文件写入范围，None 表示只读
    output_contract: str | None = None  # 附加输出要求
    max_tokens_per_turn: int = 4000
    temperature: float = 0.7

class RoomSpec(BaseModel):
    room_id: str
    objective: str                       # 必须可判定，禁止"优化一下项目"
    workspace: str
    host_model: str
    host_style: Literal["strict", "balanced", "exploratory"] = "strict"
    seats: list[SeatSpec] = Field(min_length=2, max_length=5)
    budget: Budget = Budget()
    gates: list[str] = ["delete_file", "git_push", "network_post",
                        "install_software", "spend_money"]
    verifier_seat: str                   # 必须指定，且不能是实现者
    created_at: datetime
```

**校验规则（创建时强制）：**

| 规则 | 违反时 |
|---|---|
| `objective` 里必须含可验收的动词（完成/通过/生成/修复）+ 可判定对象 | 拒绝创建，提示改写 |
| 至少一个 Seat 的 `tools` 含写权限 | 拒绝创建（否则永远只说不做） |
| `verifier_seat` 的工具里不能有 `write_file` | 拒绝创建（防自己验收自己） |
| 至少一个 Seat 的 `persona` 含反对/质疑倾向 | 警告，建议补 |
| `seats` 中同名模型不超过 2 个 | 警告（同模型易角色塌陷） |

### 2.2 Turn 输出（Seat 必须原样返回的 JSON）

```json
{
  "claim": "一句话结论，不超过 40 字，必须是可判真假的主张",
  "evidence": [
    "src/auth/session.ts:42 —— 当前用的是 express-session，cookie 名 connect.sid",
    "package.json 里没有 jsonwebtoken 依赖"
  ],
  "risks": ["现有 3 个中间件依赖 req.session.user 字段"],
  "next": "先加 jsonwebtoken 依赖，再新建 jwt.ts，最后替换中间件",
  "confidence": 78,
  "need_tool": ["read_file:src/middleware/auth.ts"]
}
```

**Host 的拒收条件（任一命中即打回，不消耗新一轮）：**

- `evidence` 为空
- `evidence` 里没有具体的文件路径/行号/命令输出（全是"根据经验""一般来说"）
- `claim` 与 `next` 矛盾
- `confidence` > 90 但 `evidence` 少于 2 条
- 回答的不是 Agenda 问的那个问题

**打回机制：** 第 1 次打回附上"缺少 X，请补"，第 2 次仍不合格 → 该 Seat 本轮记 0 分，Host 换人回答。**不允许无限重试**（这是成本黑洞）。

### 2.3 事件流（`events.jsonl`，append-only）

```python
class Event(BaseModel):
    seq: int
    ts: datetime
    room_id: str
    round: int
    type: Literal[
        "room.created", "room.paused", "room.resumed", "room.closed", "room.aborted",
        "round.started", "agenda.set",
        "turn.started", "turn.rejected", "turn.completed",
        "debate.requested",
        "decision.made",
        "action.queued", "action.started", "action.completed", "action.failed",
        "gate.requested", "gate.resolved",
        "artifact.changed",
        "verify.passed", "verify.failed",
        "progress.scored",
        "budget.warning", "budget.exhausted",
        "circuit_breaker.tripped",
    ]
    payload: dict
    tokens_in: int = 0
    tokens_out: int = 0
    cost_credits: int = 0
```

**为什么用事件流而不是状态表：** 断点续跑、事后复盘、debug"它为什么做了这个决定"，全靠它。状态表只是事件流的投影。

---

## 3. 状态机

```
                    ┌──────────┐
                    │   INIT   │
                    └────┬─────┘
                         ▼
                    ┌──────────┐
              ┌────▶│ OPENING  │ Host 拆解目标 → 子目标清单
              │     └────┬─────┘
              │          ▼
              │     ┌──────────┐
              │     │  AGENDA  │ Host 选本轮唯一议题
              │     └────┬─────┘
              │          ▼
              │     ┌──────────┐
              │     │   SPEAK  │ Host 指定 1-3 人发言
              │     └────┬─────┘
              │          ▼
              │     ┌──────────┐  分歧大
              │     │  DEBATE  │◀───┐（最多 2 次，只叫当事人）
              │     └────┬─────┘    │
              │          │──────────┘
              │          ▼
              │     ┌──────────┐
              │     │  DECIDE  │ Host 裁决 → Action List
              │     └────┬─────┘
              │          ▼
              │     ┌──────────┐
              │     │   ACT    │ 执行（可能命中 Gate 挂起）
              │     └────┬─────┘
              │          ▼
              │     ┌──────────┐
              │     │  VERIFY  │ 独立 Seat 跑客观检查
              │     └────┬─────┘
              │          │
              │   不通过 │        通过
              └──────────┤         │
                         │         ▼
                         │    ┌──────────┐
                         │    │  CLOSE   │ 产出报告 + 变更清单
                         │    └──────────┘
                         │
        任意状态 ────────┴──────▶ PAUSED / ABORTED
```

**转移表（完整）：**

| 当前 | 事件 | 下一 | 守卫条件 |
|---|---|---|---|
| INIT | `objective_valid` | OPENING | 目标含可验收动词 |
| OPENING | `subgoals_ready` | AGENDA | 子目标 2–7 个，每个可判定 |
| AGENDA | `agenda_set` | SPEAK | 议题是单一问句 |
| SPEAK | `turns_done` | DECIDE | 至少 2 个合格 Turn |
| SPEAK | `divergence_high` | DEBATE | 见 6.2 |
| DEBATE | `divergence_resolved` | DECIDE | 或已达 2 次上限 |
| DECIDE | `decision_made` | ACT | Action 全部有 owner + 工具 |
| ACT | `all_actions_done` | VERIFY | 无失败 |
| ACT | `gate_pending` | PAUSED | 等人类 |
| ACT | `action_failed` | AGENDA | 失败可重试且未超 3 次 |
| VERIFY | `verify_passed` | CLOSE | 客观检查全绿 |
| VERIFY | `verify_failed` | AGENDA | 带失败原因 |
| 任意 | `budget_exhausted` | PAUSED | — |
| 任意 | `circuit_tripped` | ABORTED | — |
| PAUSED | `human_resume` | 暂停前状态 | — |

---

## 4. 各阶段算法

### 4.1 OPENING：拆解

Host 输入：`objective` + 工作区文件树（**只给两层，最多 80 个路径**，别塞全量）。

输出：

```json
{
  "subgoals": [
    {"id": "g1", "desc": "确认当前鉴权实现与依赖", "check": "能说出 session 存在哪、被谁用"},
    {"id": "g2", "desc": "引入 JWT 签发与校验", "check": "jwt.ts 存在且单测通过"},
    {"id": "g3", "desc": "替换中间件并保持接口不变", "check": "原有 12 个测试全绿"}
  ],
  "risks": ["现有前端依赖 cookie 自动携带，改 header 会影响 3 处调用"],
  "estimated_rounds": 6
}
```

**硬约束：**
- 子目标 2–7 个。超过 7 个说明目标太胖，Host 必须要求拆分会议室。
- 每个子目标必须有 `check`（客观可验证），写不出 `check` 的子目标作废。
- **Host 不允许输出实现代码或具体命令。** 只输出"要达成什么"。

### 4.2 AGENDA：定本轮议题

**这是最容易被做错的一步。** 议题必须是**单一问句**，不是任务描述。

| 反例 | 正例 |
|---|---|
| "实现 JWT 登录" | "现有代码里 session 在哪些地方被读取？" |
| "修一下测试" | "第 3 个测试失败是因为缺 mock 还是逻辑错？" |
| "优化性能" | "首页 2.3s 的加载时间里，哪一段占比最大？" |

**判定规则：** 议题里出现"和/以及/同时/顺便"，一律拆成两轮。一轮只解决一个问题，是多 agent 不跑偏的根本保证。

**选人规则：** Host 指定 1–3 个 Seat，每个 Seat 附带**针对他的具体问题**，不是同一句话群发。

```json
{
  "agenda": "现有代码里 session 在哪些地方被读取？",
  "assignments": [
    {"seat": "architect", "question": "列出所有依赖 req.session 的位置，并判断哪些必须保留兼容"},
    {"seat": "reviewer", "question": "找出可能被漏掉的隐式依赖，重点看中间件链和类型定义"}
  ]
}
```

### 4.3 SPEAK：发言

**并发还是串行？串行。** 让 B 看到 A 的发言再说话，才有"质疑"的可能；并发会得到三份互不相干的独白。

**每个 Seat 的上下文构造（严格控制，这是成本的关键）：**

```
[角色] persona（固定，~200 token）
[任务] objective + 当前子目标 g2（~150 token）
[黑板] Host 维护的压缩事实区（≤ 2000 token）
[历史] 最近 2 轮的 decision + verify 结果（不给全部对话）
[本轮] agenda + 针对你的问题（~100 token）
[工具] 可用工具清单 + 调用格式（~300 token）
[产物] artifacts 目录文件列表 + 关键文件摘要（≤ 1500 token）
```

**总上下文控制在 6k token 以内。** 不给原始对话历史——这是省钱的第一原则，也是防跑偏的第二原则（历史越长，模型越倾向于延续之前的错误方向）。

### 4.4 DEBATE：定向辩论

**触发条件（满足任一）：**

1. 两个 Seat 的 `claim` 语义矛盾（一个说"有依赖"，一个说"没有"）
2. `confidence` 差距 > 30 且结论相反
3. Host 判断某个 `evidence` 不成立

**辩论不是让两人自由吵。** Host 必须给出**争议焦点**：

```json
{
  "contested": "middleware/auth.ts 是否读取 req.session.user",
  "position_a": {"seat": "architect", "claim": "读取了，第 42 行"},
  "position_b": {"seat": "reviewer", "claim": "没读，用的是 token 解析"},
  "resolution_method": "让双方各自给出文件原文片段，以原文为准"
}
```

**关键设计：辩论的裁决依据是"可验证的事实"，不是"谁说得更有道理"。** 能用 `read_file` 解决的争议，直接让工具说话，不浪费 LLM 调用。

上限 2 次。第 2 次仍未收敛 → Host 强制指定一方，并在报告里标记"此结论未经充分验证"。

### 4.5 DECIDE：裁决

Host 输出：

```json
{
  "adopted": "reviewer 的判断正确，auth.ts:42 读的是 req.user，session 在 app.ts:18 初始化",
  "rejected": [{"seat": "architect", "reason": "把 req.user 和 req.session.user 搞混了"}],
  "actions": [
    {
      "id": "a1",
      "owner": "implementer",
      "tool": "read_file",
      "args": {"path": "src/app.ts", "range": [1, 60]},
      "purpose": "确认 session 初始化位置",
      "risk": "L0",
      "reversible": true
    },
    {
      "id": "a2",
      "owner": "implementer",
      "tool": "write_file",
      "args": {"path": "src/auth/jwt.ts"},
      "purpose": "新增 JWT 签发与校验",
      "risk": "L1",
      "reversible": true
    }
  ]
}
```

**硬约束：**
- 每个 Action 必须能在 `tools` 白名单里找到，否则该 Action 作废。
- **一轮最多 5 个 Action。** 多了说明议题没拆够。
- 每个 Action 必须标 `risk`（L0–L4），L2 以上自动进 Gate。
- **Action 必须服务本轮 Agenda。** Host 想"顺便"做的，一律排队到下一轮（这是防跑偏的最后一道闸）。

### 4.6 ACT：执行

```
for action in actions:
    if action.risk >= L2 or tool in gates:
        gate = request_gate(action)      # 推送到手机
        result = wait_for_human(gate, timeout=600s)
        if denied: mark_skipped(); continue
    snapshot_if_needed(action)           # L1+ 先快照
    result = executor.invoke(action)     # 走 MCP
    record_event(...)
```

**执行失败处理：**

| 失败类型 | 处理 |
|---|---|
| 工具不存在 / 参数错 | 立即返回 Host，让它改 Action，不计失败次数 |
| 权限不足 | 升 Gate 等级，问人类 |
| 业务失败（测试红、命令非零退出） | 记失败，返回 AGENDA，**同 Action 最多重试 3 次** |
| 超时 | 终止子进程，记失败 |
| 输出被截断（上下文爆） | 只回传头尾各 2000 字符 + "已截断"标记 |

### 4.7 VERIFY：验收

**必须由 `verifier_seat` 执行，且它不能是本轮任何 Action 的 owner。**

按子目标选择适用的客观检查。下列三层以代码修改为例：

1. **客观层（不看 LLM）**：跑测试、跑 lint、跑类型检查、比对 diff 统计。全绿才继续。
2. **契约层**：本轮 Action 的 `purpose` 是否达成（如"jwt.ts 存在且导出 sign/verify"）。
3. **语义层**：verifier 读 diff，判断是否偏离 objective。

**客观层失败 → 直接回 AGENDA，不让 LLM 讨论。** 测试红了就是红了，不需要三个 agent 讨论它为什么红。

### 4.8 CLOSE：收尾

产出 `report.md`：

```markdown
# 会议室报告：<objective>

## 结果
达成 / 部分达成 / 未达成

## 子目标完成情况
| 子目标 | 状态 | 证据 |
|---|---|---|
| g1 确认鉴权实现 | ✅ | 见 artifacts/g1-analysis.md |
| g2 引入 JWT | ✅ | src/auth/jwt.ts, 测试 8/8 通过 |
| g3 替换中间件 | ⚠️ 部分 | 3 处调用已改，2 处待确认（见风险） |

## 变更清单
| 文件 | 变更 | 可回滚 |
|---|---|---|
| src/auth/jwt.ts | 新增 142 行 | 是（删除即可） |
| src/middleware/auth.ts | 修改 38 行 | 是（快照 snap_007） |

## 未解决
- 前端 3 处 fetch 未带 Authorization header（超出本会议室范围）

## 成本
轮次 7/12 · tokens 412k · 积分 186/500 · 耗时 23 分钟

## 建议
下一场会议室：修复前端 header 传递，objective 建议改为"..."
```

---

## 5. Host 契约（全文，可直接用）

```
你是会议室的主持人。你的唯一职责是控制议事流程，不是解决问题。

【你绝对不能做的事】
- 不能给出技术方案、代码、命令
- 不能替任何席位的观点辩护
- 不能因为"看起来差不多了"就宣布完成
- 不能在证据不足时给出高分

【你每轮必须做的事】
1. 读黑板和上轮验收结果，判断当前处于哪个子目标
2. 提出本轮唯一议题（单一问句，不含"和/同时"）
3. 指定 1-3 个席位，每个附一个针对性问题
4. 收到发言后，检查每条 evidence 是否具体（有路径/行号/输出）
   - 不具体 → 打回，说明缺什么（最多打回 1 次/人/轮）
5. 对齐各席位的 claim，找出矛盾点
   - 矛盾且可验证 → 直接调工具验证，不辩论
   - 矛盾不可验证 → 定向辩论，给出争议焦点
6. 裁决，输出 Action List（每个 Action 标 risk 等级）
7. 验收后给 progress 打分

【progress 打分规则（严格执行）】
- 只有 artifacts/ 有新增或修改，且对应本轮子目标，才能加分
- 每次加分必须写 evidence_ref，格式：文件名 + 变化描述
- 没有 evidence_ref 的分数，系统会强制置 0，你写了也没用
- 加分量级：完成一个子目标 +25 到 +35；部分推进 +5 到 +15；
  只是澄清了事实 +0 到 +5；原地打转 0

【什么时候必须停】
- 当前子目标连续 2 轮 progress 增幅 < 5 → 判定停滞，换策略或上报人类
- 连续 2 轮没有 artifact 变化 → 判定"只说不做"，强制切执行模式
- 同一 Action 失败 3 次 → 停止重试，上报
- budget 用到 80% → 提醒一次；100% → 立即暂停

【输出格式】
必须输出单个 JSON 对象，不要 Markdown 包裹，不要解释性文字。
schema 见 COUNCIL_SCHEMA_v1。
```

> **注意最后一句。** 所有 Host 调用都要走 JSON mode / 结构化输出，并在客户端做 schema 校验。Host 输出不合 schema 时，重试 2 次后降级为规则引擎（用上一轮的 agenda 继续）。

---

## 6. 收敛判定（可执行定义）

### 6.1 progress 打分

```python
def score_progress(host_output, newly_verified_conditions) -> int:
    claimed = host_output["progress_delta"]
    ref = host_output.get("evidence_ref")
    if not ref or ref not in newly_verified_conditions.values():
        return 0
    return max(0, min(claimed, 35))
```

验收席逐条核对预设条件。引擎从验收记录生成本轮首次通过的条件 ID 与证据引用映射，并将计分结果和条件 ID 写入同一条持久化事件。重放时按事件 ID 去重。例如，审查席指出目标重名，验收席用文件清单复核后即可记一次进展；下一轮重复指出同一冲突得零分。

### 6.2 分歧度

```python
def divergence(turns) -> float:
    # 用 embedding 余弦距离，或简单规则：claim 中的结论词是否互斥
    if any_pair_contradicts(turns):      return 1.0
    if max(confidence) - min(confidence) > 30 and not same_conclusion(turns):
                                          return 0.8
    if semantic_similarity(turns) > 0.9:  return 0.0   # 高度雷同 = 角色塌陷
    return 0.3

# 触发辩论
if divergence(turns) >= 0.8 and debate_count < 2:
    goto DEBATE
# 角色塌陷处理
if semantic_similarity(turns) > 0.9 for 2 consecutive rounds:
    inject_opposition_prompt()   # 强制给一个 seat 注入反方指令
```

### 6.3 熔断表

| 条件 | 阈值 | 动作 |
|---|---|---|
| 轮次 | `round > max_rounds` | CLOSE（标记未完成） |
| 积分 | `spent >= max_credits` | PAUSED |
| 停滞 | 连续 2 轮 progress 增幅 < 5 | 强制换策略（换模型/换分工/缩目标） |
| 空转 | 连续 2 轮无 artifact 变化 | 强制进入 ACT 模式（禁止再讨论） |
| 重复 | 同一 action hash 出现 3 次 | ABORTED + 报告 |
| 单点失败 | 同一 Action 失败 3 次 | 停止该 Action，上报 |
| 时长 | `elapsed > max_minutes` | PAUSED |
| 上下文 | 任一 turn tokens > 模型上限 80% | 强制压缩黑板后重试 |

---

## 7. 成本模型（你最关心的）

**以"3 席位 / 7 轮 / 中等代码任务"实测估算：**

| 项 | 次数 | 单次 token | 小计 |
|---|---|---|---|
| Host 调用 | 7 轮 × 3（agenda/decide/score） | 8k in + 2k out | 210k |
| Seat 发言 | 7 轮 × 2 人 | 6k in + 1.5k out | 105k |
| Verify | 7 次 | 8k in + 1k out | 63k |
| 合计 | | | **~380k token** |

按 Opus 做 Host + Sonnet 做 Seat 的混合价：**约 ¥15–30 / 场**。如果全程 Opus：**约 ¥60–90 / 场**。

**省钱的三条硬规则：**

1. **Host 用最强模型，Seat 用中档模型。** Host 调用次数少（21 次）但决策质量决定全局；Seat 调用次数多（14 次）但任务单一。
2. **上下文永远只给"压缩黑板 + 最近 2 轮"，不给全history。** 这一条能省 60%。
3. **能调工具验证的争议，不要开辩论。** 一次 `read_file` 几分钱，一轮辩论几块钱。

**给用户的预估提示（必须在开始前显示）：**

```
本场预计消耗 120–380 积分（约 ¥15–30），上限 500 积分。
超出 80% 会提醒你，到 100% 自动暂停。
[ 开始 ]  [ 调小预算 ]  [ 换个便宜模型组合 ]
```

---

## 8. Gate 协议（人类介入）

### 8.1 请求结构

```json
{
  "gate_id": "g_7f3a",
  "room_id": "rm_20261202_01",
  "round": 4,
  "action_id": "a3",
  "risk": "L2",
  "tool": "run_shell",
  "command": "Remove-Item -Recurse -Force D:/Apps/sagent/tmp/build",
  "impact": {"files": 248, "size_mb": 1228, "in_git": false, "backed_up": false},
  "reason": "清理编译中间产物，为下一轮构建腾空间",
  "options": ["deny", "allow_once", "allow_session"],
  "expires_at": "2026-12-02T10:35:00+08:00",
  "default_on_timeout": "deny"
}
```

### 8.2 规则

- `default_on_timeout = deny`。**超时视为拒绝，绝不默认同意。**
- `allow_session` 只对同类动作生效，且只在本 Room 内有效，Room 关闭即失效。
- L3 动作额外要求：60 秒冷静期 + 二次确认（防误触）。
- L4 动作（支付确认、身份核验、密码管理器、FLAG_SECURE 界面）**不进 Gate，直接硬拒绝**，Agent 无权申请。

### 8.3 手机端展示

```
⚠️ 需要确认 · 第 4 轮
删除目录 tmp/build
248 个文件 · 1.2 GB · 未纳入 git · 无备份

原因：清理编译产物，为下一轮构建腾空间

[ 拒绝 ]   [ 只删这次 ]   [ 本场都允许 ]
                        ↑ 这类动作不会自动延续到下一场会议室
```

---

## 9. 持久化与断点续跑

```
.sagent/rooms/rm_20261202_01/
├── room.json            # RoomSpec 快照（不可变）
├── events.jsonl         # 全量事件，append-only，每行一个 Event
├── checkpoint.json      # 最小可续跑状态（每轮结束写）
├── blackboard.md        # Host 维护的压缩事实区（≤2000 token）
├── report.md            # 收尾产出
├── artifacts/
│   ├── g1-analysis.md
│   ├── g2-jwt-diff.patch
│   └── test-report-round5.txt
└── snapshots/           # L1+ 操作前的文件快照
    └── snap_007/
```

**checkpoint.json：**

```json
{
  "state": "VERIFY",
  "round": 5,
  "current_subgoal": "g3",
  "completed_subgoals": ["g1", "g2"],
  "progress": 62,
  "spent_credits": 143,
  "spent_tokens": 287400,
  "pending_actions": [],
  "last_event_seq": 148,
  "blackboard_hash": "sha256:..."
}
```

**续跑规则：**

- 进程启动时，若存在未关闭的 Room，扫 `events.jsonl` 重建状态；checkpoint 只作校验（hash 不匹配则以事件流为准）。
- `pending_actions` 里的动作**不自动重放**——执行状态未知，必须重新确认。
- 如果最后状态是 `PAUSED`（等 Gate），恢复后重新推送 Gate 请求（带"已过期"标记）。

---

## 10. 并发

- 一个用户默认同时开 **1 个** Room。第二个进入排队（防止两个 Room 抢同一个工作区的文件）。
- 同工作区的 Room 用文件锁（`workspace/.sagent/lock`）互斥。
- Room 之间不共享黑版，但可以"继承"上一场的 report 作为本场 OPENING 的输入（链式会议室）。

---

## 11. 失败模式目录（照着这个做自检）

| # | 失败模式 | 表现 | 根因 | 对策（本规格中的位置） |
|---|---|---|---|---|
| F1 | **互相奉承** | 三个 seat 都说"方案很好，建议补充……" | 没有反对面人格 | 创建时校验 persona 含质疑倾向；semantic_similarity > 0.9 触发注入反方 |
| F2 | **无限辩论** | 两方各说各话，轮次用尽 | 争议无法用事实裁决 | 辩论上限 2 次；能调工具就调工具 |
| F3 | **只说不做** | 7 轮下来 artifacts 是空的 | 全是 read/分析类 Action | 连续 2 轮无 artifact 变化 → 强制 ACT 模式 |
| F4 | **幻觉产物** | 说"已修改 jwt.ts"，文件根本没变 | LLM 编造 | progress 打分强制校验文件 hash |
| F5 | **Host 抢戏** | Host 开始给代码方案 | prompt 边界不清 | Host 契约明令禁止；输出 schema 里没有代码字段 |
| F6 | **角色塌陷** | 三个 seat 输出高度雷同 | 同模型 + 同上下文 | 不同模型 + 不同 persona + 相似度检测 |
| F7 | **上下文爆炸** | 第 6 轮开始报超长错误 | 塞了全量历史 | 只给黑板 + 最近 2 轮；黑板 ≤2000 token |
| F8 | **目标漂移** | 做着做着去优化无关代码 | Agenda 不单一 | 一轮一议题；Action 必须服务当前 Agenda |
| F9 | **验收放水** | reviewer 说"看起来没问题" | 自己在验收自己 | verifier 独立 + 客观层先跑测试 |
| F10 | **预算超支** | 用户收到账单才发现 | 没有预扣 | 开始前预扣上限，80% 提醒，100% 暂停 |

---

## 12. 完整走查（一个真实任务的 7 轮）

**任务：** `把登录从 express-session 改成 JWT，现有 12 个测试必须全绿`
**席位：** 架构师（只读，保守）、实现者（读写，务实）、审查者（只读+测试，挑刺）

| 轮 | Agenda | 发生什么 | 产物 |
|---|---|---|---|
| 0 | — | Host 拆出 3 个子目标：g1 摸清现状 / g2 引入 JWT / g3 替换中间件 | g1–g3 |
| 1 | "session 在哪些地方被用？" | 架构师列出 4 处；审查者指出漏了 `app.ts:18` 的初始化。**分歧** | `g1-analysis.md` |
| 1b | 争议："app.ts:18 读的是 req.user 还是 req.session" | Host 不辩论，直接 `read_file` 验证 → 审查者对 | 事实入黑板 |
| 2 | "JWT 的 payload 该放哪些字段？" | 实现者提议 `{uid, role, exp}`；架构师警告 role 变更后 token 不失效 | 决策：加 `ver` 字段 |
| 3 | "新增 jwt.ts 并加依赖" | 实现者写文件（L1，自动快照）；审查者跑 lint | `jwt.ts` 142 行 |
| 4 | "替换第一个中间件" | 实现者改 `auth.ts`；测试 11/12 通过，1 个红 | diff + 测试报告 |
| 5 | "第 12 个测试为什么红？" | 审查者定位：测试用了 `req.session` mock。实现者改测试 | 测试 12/12 |
| 6 | "还有哪些调用点会受影响？" | 发现前端 3 处 fetch 没带 header（**超出范围**） | 写入"未解决" |
| 7 | — | Host 判收敛 → CLOSE | `report.md` |

**成本：** 7 轮，412k token，186 积分，23 分钟。
**人类介入：** 0 次（全是 L0/L1 动作）。如果第 3 轮要 `npm i jsonwebtoken`，会弹 1 次 Gate。

> 注意第 6 轮：发现了范围外的问题，会议室**没有顺手去做**，而是记进"未解决"。这就是不跑偏。

---

## 13. 实现优先级

**M1（必须先有，否则跑不起来）**
- RoomSpec / Event / Turn 三个 schema + 校验
- OPENING → AGENDA → SPEAK → DECIDE → ACT 主链路（无辩论、无 Gate）
- 事件流 + checkpoint + 续跑
- progress 打分的证据校验（这条最容易被跳过，但它是诚信基石）

**M2（能日常用）**
- Gate 协议 + 手机审批
- VERIFY 三层验收 + 客观层
- DEBATE + 分歧检测
- 熔断表全部
- 收尾报告

**M3（好用）**
- 角色卡模板库（代码改造 / 调研 / 写作 / 数据分析）
- 角色塌陷检测 + 反方注入
- 链式会议室（上一场 report 作为下一场输入）
- 成本预估与模型自动降级

---

## 14. 待定（需要真跑起来才知道的）

1. **黑板压缩用什么策略**：LLM 摘要 vs 结构化事实表。倾向后者（更可控），但需要人工设计事实的 schema。
2. **Seat 数量与轮次的最优配比**：3 席位 × 10 轮 vs 2 席位 × 15 轮，哪个产出更好，需要实测 20 场。
3. **Host 的 temperature**：0 更稳定但会僵化，0.3 可能更会换策略。建议 A/B。
4. **是否允许 Seat 主动申请"我要工具"**：当前设计是 `need_tool` 字段，但会增加一轮往返。可能值得。

### Council 是否值得启用：原型对照实验

从实际使用中各选若干个简单执行、需要澄清、有文件冲突的任务。为每个任务保存初始目录和验收条件；单 AI 与 Council 分别从同一快照开始，使用相同模型、工具权限和总预算上限。记录每次是否通过验收、是否误改文件、实际费用、耗时和人工介入次数。超时和超预算也纳入结果。

按任务类型比较通过数与总数，并列出每个成功任务的成本（该组全部尝试费用除以成功数；零成功时单独标记）。若某类任务两种方式通过率相近，优先沿用成本较低的方式；若 Council 能重复发现单 AI 漏掉的冲突，再据实测成本决定是否为这类任务启用。