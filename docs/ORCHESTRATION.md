# 编排协议：递归派发与逐级回传

> 状态：设计稿（2026-12-06）。第 3/4/5/10 节的类型已落到 `src/runtime/contracts.ts`（2026-12-07），
> 调度器与真实模型尚未接入；`mock` 适配器只跑单节点，用来验证事件流与取消语义。
> 适用范围：对话模式里"一次任务"的全自动执行、工作流画布的运行时、会议室收敛后的执行阶段。

## 0. 一句话

这不是"跑 N 轮的循环"，而是**调用栈**：每个派发节点手里有一份自己的任务清单，子任务做完先**回到派发它的那个节点**，由它判断"继续派下一项"还是"我这一层做完了，整包返回给上级"，逐级上溯到根节点，根节点确认后才交回用户。

```
用户
 └ 根节点（启始任务）
    └ 派发 A（拆解）
       └ 派发 B（执行组）
          └ 执行 · 子任务 1   ← 干完不直接返回用户
          ↑ 返回 A：还有任务吗？
          └ 执行 · 子任务 2
          ↑ 返回 A：清单空了
       ↑ 返回根：这一层的结果 + 证据
    ↑ 根确认：全部完成
用户 ← 最终结论
```

三条硬约束：

1. **返回是逐级的**，不允许跨层直接上报（除非标了 `escalate`）。
2. **判断由派发者做**，执行者只交付，不给自己发"通过"。
3. **层级深度是动态的**，不在开工前确定。

## 1. 术语

| 术语 | 含义 | 对应画布 |
| --- | --- | --- |
| Task | 一个有目标、有验收条件的单元 | 一块积木 |
| Dispatcher（派发节点） | 自己不干活，只拆任务、派任务、验收、回传 | 类型 `执行` 但带 `children` |
| Worker（执行节点） | 真正动手（改代码、写文档、查资料） | 类型 `执行` |
| Reviewer（检查节点） | 只出结论，不改产物 | 类型 `检查` |
| Gate（汇聚） | 等齐所有入边才算过 | 类型 `汇聚` |
| Return edge（返回边） | 把结果交回上一层，不是"下一步" | 往左连的虚线 |
| Root | 启始任务，唯一对用户负责的节点 | 类型 `入口` |
| Blackboard（黑板） | 共享的任务树 + 产物仓库，谁都能读，按权限写 | 无（运行时） |
| Context Pack | 发给某个节点的那一小份上下文（指针 + 摘要） | 无（运行时） |

## 2. 状态机

一个 Task 的生命周期：

```
planned ──dispatch──> dispatched ──start──> running ──return──> returned
                          │                    │                  │
                          │                    └──blocked──> blocked（要人）
                          │                                       │
                          └──────────────cancelled<───────────────┘
returned ──judge──> accepted │ rejected ──(retry | reassign | split)──> planned
accepted ──(清单空 && 有上级)──> 打包返回上级
accepted ──(清单空 && 是根)──> 交付用户
```

判定表（派发者收到返回包后）：

| 返回状态 | 含义 | 派发者的动作 |
| --- | --- | --- |
| `done` | 满足全部验收条件 | 记通过；清单有下一项就派，没有就向上返回 |
| `partial` | 做了一部分，验收条件未全过 | 再拆 / 缩小子任务 / 改派 |
| `failed` | 尝试后失败，可重试 | 重试（带上次失败原因）；超过次数改派或上报 |
| `blocked` | 缺信息、缺权限、需要人决定 | 生成提问卡，停在这一层，等人 |
| `rejected` | 验收方判定不合规 | 回给执行者，附具体不达标项 |

**关键**：`done` 的判定必须对着 `doneCriteria` 逐条核，不允许"看起来做完了"。

## 3. 返回包契约

每次返回都必须带这个结构，缺字段视为无效返回（打回重做）。

```ts
type TaskStatus = 'done' | 'partial' | 'failed' | 'blocked' | 'rejected'

type TaskResult = {
  taskId: string
  status: TaskStatus
  summary: string                 // 一句话：做了什么、结论是什么
  artifacts: ArtifactRef[]        // 产物引用，不复制正文
  evidence: Evidence[]            // 测试结果、校验输出、对照数据
  criteria: CriterionResult[]     // 逐条验收条件的判定，必须和任务下发时一一对应
  risks: string[]                 // 未验证项、已知风险、影响范围
  spend: { tokens: number; ms: number; cost?: number }
  nextHint?: string               // 给派发者的建议：还差什么、下一步可能是什么
}

type ArtifactRef = {
  id: string
  kind: 'file' | 'diff' | 'doc' | 'dataset' | 'url'
  uri: string                     // 黑板里的地址，不是全文
  hash: string                    // 幂等与去重
  additions?: number
  deletions?: number
}

type Evidence = {
  kind: 'test' | 'build' | 'lint' | 'screenshot' | 'diff-review' | 'citation'
  command?: string
  result: 'pass' | 'fail' | 'skipped'
  detail?: string                 // 关键几行，不贴全量日志
}

type CriterionResult = { id: string; met: boolean; note?: string }
```

约束：

- `artifacts` 只放指针；正文进产物仓库，避免逐级把上下文撑爆。
- `evidence` 里 `fail` 必须导致 `status !== 'done'`，否则验收方直接打回。
- `criteria` 必须覆盖下发时的每一条，漏一条 = 无效返回。

## 4. 任务下发（Dispatch）契约

派发者派任务时，必须给出可验收的说明书：

```ts
type TaskSpec = {
  id: string
  parentId: string | null
  title: string
  goal: string                    // 要达成什么
  doneCriteria: Criterion[]       // 怎么算完成，必须可核对
  constraints: string[]           // 不许做什么、边界在哪
  inputs: ArtifactRef[]           // 依赖的产物
  budget: Budget                  // 这一层的预算
  assignee: { roleId: string; provider: string; model: string }
}

type Criterion =
  | { id: string; kind: 'command'; command: string; expect: 'exit-0' | 'match'; pattern?: string }
  | { id: string; kind: 'artifact'; uri: string; expect: 'exists' | 'changed' }
  | { id: string; kind: 'rubric'; text: string; reviewer: 'self' | 'peer' | 'human' }
```

`doneCriteria` 优先用**可执行**的（命令退出码、文件存在、diff 行数），其次才是人读的 rubric。全是 rubric 的任务等于没法验收。

## 5. 预算与终止

递归最大的风险是停不下来。以下限制**每一层都要有**，且由调度器强制，不交给模型自觉：

| 限制 | 默认值 | 触发后 |
| --- | --- | --- |
| `maxDepth` | 4 | 拒绝再拆，强制把当前层当叶子执行 |
| `maxChildren` | 8 / 每个派发节点 | 拒绝继续派发，按已有结果回传 |
| `maxTotalDispatches` | 64 / 顶层任务 | 中止整棵树，按失败上报 |
| `maxWallClock` | 30 min（可配） | 中止，回传已完成的 partial |
| `maxTokens` | 按套餐 | 中止，回传 partial |
| **无进展检测** | 连续 3 次子任务没有新增 artifact / diff | 判定原地打转，回传并建议上报 |

补充规则：

- **子任务必须严格更小**：可度量（涉及文件数、用例数、字数、页面数）。拆完不比父任务小的，拒绝下发。
- **重复任务检测**：`hash(goal + inputs)` 相同的任务 24h 内不重复派发，直接复用结果。
- `maxDepth` 到了还拆不动的任务，标记为 `blocked`，交给用户，不要硬猜。

## 5.5 恢复与重跑纪律

从 LangGraph 的 `interrupt()` 与 Temporal 的确定性重放里抄来的三条，必须写进调度器：

1. **编排逻辑必须确定性**：dispatcher 内部不许直接 `Date.now()`、取随机数、发网络请求。时间和随机数由调度器注入，否则重放路径不一致。
2. **副作用幂等**：写文件、发请求这类动作，要么放在 interrupt 之后，要么带幂等键（`hash(taskId + 目标 + 内容)`）。
3. **恢复会重跑**：从检查点恢复时，被中断的那一步会从头执行一遍，它之前的代码会再跑一次。所以「先写文件、再等人确认」这种顺序必须反过来 —— 否则用户点两次确认就写两次。

## 6. 并发与汇聚

一个派发者可以同时派出多个子任务（画布上的多条出边）：

- **join 语义**：默认 `all`（全成才算过），可选 `majority` / `any`。
- **部分失败**：默认"失败即回传"，可选"其余跑完再一起回传"，避免一个子任务失败就丢掉其它已完成的工作。
- **取消传播**：父任务被取消 / 超预算时，向下递归取消所有 `running` 的子任务；已经在跑的外部副作用（提交、发布）不自动回滚，只标记 `needs-review`。
- **写冲突**：多个子任务同时写同一个文件时，由黑板加乐观锁（`hash` 比对），冲突方重跑，不允许静默覆盖。

汇聚节点（`汇聚`）在运行时就是 join 点：等齐入边 → 检查每条返回包的 `status` → 按 join 语义决定 `done` 还是 `partial`。

## 7. 上下文与黑板

逐级传上下文会越传越薄（摘要的摘要），越传越贵。约定：

- **Context Pack**：发给某节点的不是"全部历史"，而是：任务说明 + 上游产物指针 + 相关片段（按需检索）+ 上级的验收口径。
- **黑板**：任务树、产物、证据、判定记录都落在这里，路径形如 `/tasks/<id>/result`、`/artifacts/<hash>`。
- **只读原则**：执行节点只能写自己 `taskId` 下的产物；跨任务写必须经派发者授权。
- **可重放**：任何一次执行都能用（TaskSpec + 输入 hash + 模型版本）复现，便于排查"当时为什么这么判"。

## 8. 失败处理矩阵

| 情况 | 谁处理 | 处理方式 |
| --- | --- | --- |
| 命令不过 / 测试红 | 执行节点的派发者 | 重试 1 次（附失败输出）→ 仍失败则缩小范围再拆 → 再失败上报 |
| 缺信息（需求不清） | 该层派发者 | 生成提问卡（选项 + 其他），停在这一层，**不要**自己猜 |
| 权限不足 | 该层派发者 | 标 `blocked` 并上报，由根节点汇总给用户一次 |
| 与其它子任务冲突 | 黑板 | 乐观锁失败方重跑；连续 2 次冲突升级为 `blocked` |
| 预算耗尽 | 调度器 | `partial` 返回，根节点在结论里明确"哪些没做完" |

**禁止**：执行节点用"我认为完成了""应该没问题"作为通过依据；没有 evidence 的 `done` 一律 `rejected`。

## 9. 与界面的映射

| 界面元素 | 语义 |
| --- | --- |
| 画布 `入口` | Root，唯一对用户负责 |
| 画布 `执行` + 有下级 | Dispatcher |
| 画布 `执行` + 无下级 | Worker |
| 画布 `检查` | Reviewer，只产 `TaskResult`，不写产物 |
| 画布 `汇聚` | join 点 |
| 画布往左连的虚线 | Return edge，标"返回上级" |
| 运行时状态行 | 当前调用栈：`主任务 › 拆解 › 执行组 · 第 2/4 项` |
| 对话里的灰字 | 工具动作（读文件、跑命令、改文件），悬停出详情 |
| 对话里的白字 | 关键节点（模型的阶段性判断） |
| 顶部「已完成 Xs ›」 | 一次运行的收尾，点开才看过程，默认只给结论 |

> 现在的画布只做**结构校验 + 单次路径预览**（`src/flowEngine.ts`），不再假装自己能"跑 N 轮"。真正的回传由本节描述的调度器实现。

## 10. 接口草案

```ts
// 调度器入口：跑一棵任务树
async function runTask(spec: TaskSpec, ctx: RunContext): Promise<TaskResult>

// 派发节点：自己有一个清单，逐个派、逐个验
async function runDispatcher(spec: TaskSpec, ctx: RunContext): Promise<TaskResult> {
  const results: TaskResult[] = []
  for (const child of await planChildren(spec, ctx)) {      // 拆解由模型产出，但受预算约束
    const result = await runTask(child, ctx.child(child.id))
    if (result.status === 'blocked') return { ...block(spec, result), artifacts: results.flatMap(r => r.artifacts) }
    if (result.status !== 'done') {
      const retry = await retryOrResplit(child, result, ctx) // 重试 / 缩小 / 改派
      if (!retry) return mergeFailure(spec, results, result)
      results.push(retry)
    } else {
      results.push(result)
    }
    await checkpoint(spec, results)                          // 每完成一项就落盘，可断点续跑
  }
  return packUp(spec, results)                               // 清单空了 → 打包向上返回
}
```

事件流（推给界面的最小集）：

```ts
type RunEvent =
  | { type: 'task.started'; taskId: string; depth: number; title: string }
  | { type: 'tool.call'; taskId: string; tool: string; target?: string }
  | { type: 'task.note'; taskId: string; text: string }        // 白字
  | { type: 'task.returned'; taskId: string; result: TaskResult }
  | { type: 'task.blocked'; taskId: string; question: Question }
  | { type: 'run.finished'; root: TaskResult }
```

## 11. 验收清单（实现时逐条勾）

- [ ] 任一任务树都能在 `maxTotalDispatches` 内终止（随机图 fuzz 测试）
- [ ] 每个 `done` 都有 `criteria` 全覆盖 + 至少一条 evidence
- [ ] 断点续跑：进程重启后能从最后一个 `checkpoint` 继续
- [ ] 幂等：同一 `hash(task)` 重复派发只执行一次
- [ ] 取消传播：根任务取消后 5s 内所有子任务进入 `cancelled`
- [ ] 返回包 schema 校验失败时打回，而不是当成功
- [ ] 画布能把"返回上级"渲染成调用栈，而不是循环动画

## 12. 开放问题

1. **验收者独立性**：派发者同时是验收者，容易自我确认。是否强制"检查节点用另一个模型/另一段上下文"？
2. **跨层提问**：子任务 `blocked` 时，是就地提问还是汇总到根节点一次性问用户？目前倾向前者（少打断），但会打断自动化。
3. **预算分配**：父任务把预算一次性分给子任务，还是子任务按需申请？前者简单，后者省。
4. **产物版本**：同一文件被多次修改时，返回包引用哪个版本（`hash` 足够？需要分支？）。
5. **计费**：`spend` 逐级汇总后，是否要对用户展示"这一次总共花了多少"。

## 13. 与旧实现的关系

旧的原型里用「轮次」下拉模拟循环（跑 N 遍环体），那是**界面临时替身**，语义不对：

| 旧 | 新 |
| --- | --- |
| 全局轮次计数，最多 N 轮 | 没有全局轮次；每层自己判断清单是否为空 |
| 回环边 = 重复环体 | 返回边 = 把结果交回上一层 |
| 环体固定，跑完继续往下 | 下一项任务由派发者动态产生 |
| 界面显示"第 N 轮" | 界面显示调用栈与「已完成」摘要 |

旧 UI（轮次选择器、日志里的轮次徽标、积木上的「↻ N 轮」）已从界面移除，`planFlow` 里的 `rounds` 仅作为引擎级安全上限保留，不再对外暴露。
