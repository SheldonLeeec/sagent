export type Role = {
  id: string
  name: string
  /** 人物描述：把原来的性格与能力合成一段，既写表达方式也写能做什么。 */
  description: string
  provider: string
  model: string
  category?: string
  useCases?: string
}

/** 旧存档里的角色还带着性格和能力两个字段，读取时并入人物描述。 */
type LegacyRole = Pick<Role, 'id'> & Partial<Role> & { personality?: string; abilities?: string }

export type Provider = { id: string; name: string; url: string; keyEnv: string; model: string }
export type Message = { role: 'user' | 'assistant' | 'system'; content: string }
export type Activity = { id: string; title: string; detail?: string }
export type FileChange = { file: string; additions: number; deletions: number }
export type Entry = {
  id: string; title: string; text: string; kind: 'user' | 'reply' | 'agenda' | 'decision' | 'result' | 'handoff' | 'error' | 'activity'
  round?: number; activities?: Activity[]; changes?: FileChange[]
  /** 内容产生时间与耗时，用于消息下方的时间与「已处理」。 */
  at?: number; ms?: number; model?: string
}

export const id = () => crypto.randomUUID()
export const defaultProvider: Provider = {
  id: 'deepseek', name: 'DeepSeek', url: 'https://api.deepseek.com/v1', keyEnv: 'DEEPSEEK_API_KEY', model: 'deepseek-chat',
}

const roleSeeds: Array<[string, string, string, string, string]> = [
  ['host','主持人','项目与规划','中立，善于收敛分歧；擅长问题拆解、议程管理与提炼决策','会议、跨团队讨论'],
  ['product','产品负责人','产品与设计','以使用者为中心，重视优先级；擅长需求分析、范围控制与验收标准','产品定义、需求评审'],
  ['engineer','实现工程师','软件工程','务实，乐于提出可行方案；擅长架构设计、实现可行性与工作量估算','软件开发、技术方案'],
  ['reviewer','质量审查员','质量与安全','严谨，主动寻找反例；擅长风险分析、检查遗漏与质量把关','验收、代码与文档审查'],
  ['architect','系统架构师','软件工程','关注边界、演进和取舍；擅长系统分层、接口设计与技术选型','系统设计、架构评审'],
  ['frontend','前端工程师','软件工程','重视交互细节和可访问性；擅长组件设计、状态管理与响应式界面','Web 与桌面界面'],
  ['backend','后端工程师','软件工程','强调可靠性和清晰契约；擅长 API、数据库与服务端逻辑','服务和接口开发'],
  ['data-engineer','数据工程师','数据与分析','讲究口径一致和可追溯；擅长数据管道、数据建模与质量校验','数据产品与分析平台'],
  ['devops','DevOps 工程师','软件工程','自动化优先，重视可恢复性；擅长 CI/CD、部署、监控与故障处理','交付和运行维护'],
  ['security','安全工程师','质量与安全','审慎，优先识别攻击面；擅长威胁建模、权限审计与依赖风险','安全评审与加固'],
  ['test','测试工程师','质量与安全','系统化复现问题；擅长测试设计、边界覆盖与回归验证','软件质量保证'],
  ['accessibility','无障碍顾问','产品与设计','关注不同用户的真实使用障碍；擅长键盘导航、语义结构与对比度','界面体验审查'],
  ['research-lead','研究统筹','研究与资料','好奇且重视证据链；擅长研究问题拆解、检索规划与综合','桌面研究与专题调研'],
  ['fact-checker','事实核查员','研究与资料','谨慎，区分事实与推断；擅长来源验证、交叉核对与日期检查','报告和资料核验'],
  ['librarian','资料管理员','研究与资料','善于归档和建立脉络；擅长资料搜集、分类与引用整理','文献与背景资料'],
  ['analyst','业务分析师','数据与分析','重视定义、证据和因果；擅长问题框架、指标分析与结论推导','业务和运营分析'],
  ['statistician','统计分析师','数据与分析','谨慎处理不确定性；擅长统计方法、抽样偏差与结果解读','调查与实验数据'],
  ['economist','经济分析师','数据与分析','关注激励与资源约束；擅长成本效益、市场结构与情景分析','政策和商业议题'],
  ['writer','技术写作者','写作与沟通','清楚、克制、以读者为先；擅长结构写作、说明文档与术语统一','技术文档与指南'],
  ['editor','编辑','写作与沟通','细致，尊重原作者意图；擅长文字校订、结构优化与风格一致','报告、文章和提案'],
  ['translator','本地化译者','写作与沟通','忠实语义，兼顾自然表达；擅长中英翻译、术语管理与文化适配','多语言内容'],
  ['presenter','演示顾问','写作与沟通','善于抓住主线；擅长叙事结构、信息层级与演讲稿','汇报和展示材料'],
  ['project-manager','项目经理','项目与规划','透明推进，及早暴露风险；擅长计划拆解、依赖跟踪与状态协调','项目执行与跟进'],
  ['scrum-master','敏捷教练','项目与规划','促进协作并持续改进；擅长迭代规划、回顾与阻塞清理','敏捷团队协作'],
  ['risk-manager','风险顾问','项目与规划','现实审慎，优先级明确；擅长风险识别、影响评估与缓解方案','项目和决策风险'],
  ['facilitator','讨论引导员','辩论与决策','公平分配表达机会；擅长议题澄清、提问与总结共识','研讨会和焦点讨论'],
  ['critic','反方辩手','辩论与决策','敢于质疑，针对观点不针对人；擅长论证检查、反例与隐含假设','方案辩论与压力测试'],
  ['proponent','正方辩手','辩论与决策','积极建构可行主张；擅长立论、证据组织与方案说明','提案论证和观点陈述'],
  ['ethicist','伦理顾问','辩论与决策','关注受影响群体与长期后果；擅长价值冲突、利益相关者与伦理风险','政策、产品和社会议题'],
  ['customer-advocate','用户代表','产品与设计','从真实使用场景出发；擅长需求表达、痛点梳理与体验反馈','用户研究和方案评估'],
]

export const roleCategories = [...new Set(roleSeeds.map((role) => role[2]))]
export const defaultRoles: Role[] = roleSeeds.map(([id, name, category, description, useCases]) => ({
  id, name, category, description, useCases, provider: 'deepseek', model: '',
}))

export function restoreRoles(input: LegacyRole[]): Role[] {
  const defaults = new Map(defaultRoles.map((role) => [role.id, role]))
  const restored = input.map((role) => {
    const fallback = defaults.get(role.id)
    const merged = [role.personality, role.abilities].filter((part): part is string => Boolean(part && part.trim())).join('；')
    return {
      ...fallback,
      ...role,
      description: role.description || merged || fallback?.description || '',
      category: role.category || fallback?.category || '自定义',
      useCases: role.useCases || fallback?.useCases || '自定义工作',
      provider: role.provider || fallback?.provider || 'deepseek',
      model: role.model || '',
    } as Role
  })
  const existing = new Set(restored.map((role) => role.id))
  return [...restored, ...defaultRoles.filter((role) => !existing.has(role.id))]
}

export function validateRoleCatalog(roles: Role[]): string[] {
  const errors: string[] = []
  const ids = roles.map((role) => role.id)
  if (new Set(ids).size !== ids.length) errors.push('角色 ID 必须唯一')
  if (defaultRoles.length < 30) errors.push('内置角色数量少于 30')
  if (roles.some((role) => !role.name.trim() || !role.category || !role.description?.trim())) {
    errors.push('角色必须包含名称、分类和人物描述')
  }
  return errors
}

export const describeRole = (role: Role) => `你的角色是${role.name}。人物描述：${role.description}。用中文回答。`

export async function request<T>(path: string, data?: unknown, signal?: AbortSignal,
  onEvent?: (event: { type: string; id?: string; title?: string; detail?: string; text?: string; file?: string; additions?: number; deletions?: number }) => void,
  sessionToken?: string): Promise<T> {
  if (onEvent && data !== undefined) {
    const headers = new Headers({ 'Content-Type': 'application/json' })
    if (sessionToken) headers.set('X-Sagent-Desktop', sessionToken)
    const response = await fetch(`/api/${path}`, { method: 'POST', headers, body: JSON.stringify(data), signal })
    if (!response.ok) {
      const result = await response.json() as { error?: string }
      throw new Error(result.error || '请求失败')
    }
    const reader = response.body?.getReader()
    if (!reader) throw new Error('模型事件流无法读取')
    const decoder = new TextDecoder()
    let buffer = ''
    let result: T | undefined
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue
        const event = JSON.parse(line.slice(6)) as { type: string; result?: T; message?: string } & Parameters<NonNullable<typeof onEvent>>[0]
        if (event.type === 'result') result = event.result
        else if (event.type === 'error') throw new Error(event.message || 'Agent 执行失败')
        else onEvent(event)
      }
    }
    if (!result) throw new Error('模型连接中断，未收到结束结果')
    return result
  }
  const endpoint = path === 'execute' && onEvent ? 'execute/stream' : path
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (sessionToken) headers.set('X-Sagent-Desktop', sessionToken)
  const response = await fetch(`/api/${endpoint}`, {
    method: data === undefined ? 'GET' : 'POST',
    headers,
    body: data === undefined ? undefined : JSON.stringify(data),
    signal,
  })
  const result = await response.json() as T & { error?: string }
  if (!response.ok) throw new Error(result.error || '请求失败')
  return result as T
}

export function structured(text: string): unknown {
  const content = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
  try {
    return JSON.parse(content)
  } catch {
    throw new Error('模型没有返回约定的 JSON。原始回复：' + text)
  }
}

export type Ask = (role: Role, messages: Message[], execute?: boolean, scope?: string) => Promise<string>
export type Publish = (entry: Omit<Entry, 'id'>) => void

export function download(title: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = title.replace(/[<>:"/\\|?*]/g, '-') + '.md'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

