import { describeRole, structured } from './model.ts'
import type { Ask, Message, Publish, Role } from './model.ts'

type Meeting = {
  topic: string
  host: Role
  participants: Role[]
  rounds: number
  ask: Ask
  emit: Publish
  legacyIdentity?: boolean
}

export async function holdMeeting({ topic, host, participants, rounds, ask, emit, legacyIdentity = false }: Meeting) {
  if (!participants.length) throw new Error('请至少选择一位与会者')
  const roster = [host, ...participants]
  const discussion: { speakerId: string; title: string; text: string; round: number }[] = []
  const rules = '这是讨论会议。只提出意见、决策或计划，不执行任务、不提供代码。区分已知事实、假设和待确认事项。'
  const names = [...new Set(roster.map((role) => role.name.trim()).filter(Boolean))].sort((a, b) => b.length - a.length)
  const namePattern = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const mentioned = namePattern ? [...new Set(topic.match(new RegExp(namePattern, 'g')) || [])] : []
  const linkedSeats = mentioned.map((name) => ({
    name,
    seats: roster.filter((role) => role.name.trim() === name).map((role) => role.id),
  }))
  const respond = (role: Role, instruction: string, guidance = '') => {
    const previous = discussion.map((entry) => {
      const tag = legacyIdentity ? '' : entry.speakerId === role.id ? '【我此前的发言】' : '【其他席位】'
      return `${tag}第 ${entry.round} 轮 · ${entry.title}\n${entry.text}`
    })
    const identity = [
      `你在这场会议中的身份就是「${role.name}」，席位 ID 为 ${role.id}。以该席位的第一人称发言。`,
      `参会名单：${JSON.stringify(roster.map((seat) => ({ name: seat.name, id: seat.id, duty: seat.id === host.id ? '主持人' : '与会者', self: seat.id === role.id })))}`,
      `议题里的同名匹配：${JSON.stringify(linkedSeats)}。如果名字只匹配一个席位，按该会议席位理解；匹配多个席位时才就同名歧义澄清。遇到你的名字、@提及或对你发言的直接评论，先以「我」回应自己的部分。除非用户明确指向会外同名者，否则不要把自己的席位当成会外第三人，也无需追问自己是谁。`,
      `人物描述：${role.description.trim() || '按自身立场自然、直接地交流，在现有信息范围内做判断'}`,
      '人物描述同时决定语气、关注点、优先级和判断方式。用和本题相关的专业能力作出判断、提出可操作的建议或指出关键遗漏，让能力体现在内容里。直接用角色口吻发言，避免复述角色简介、套用通用答题模板或跟随多数。基于已有信息和会议角色设定发言，别虚构现实经历、事实或资历。',
      '带情绪的指责也按上述席位关系理解；可用角色本人的语气回应或要求具体事例，避免跟着进行人身攻击。若缺的是只有用户能提供的事实，就由主持人合并追问，不假设用户已经回答。请用中文。',
    ].join('\n')
    const messages: Message[] = [
      { role: 'system', content: legacyIdentity ? describeRole(role) + rules + instruction : [identity, rules, instruction, guidance].filter(Boolean).join('\n\n') },
      { role: 'user', content: `用户问题：${topic}\n会议记录：\n${previous.join('\n\n')}` },
    ]
    return ask(role, messages)
  }
  const record = (role: Role, title: string, text: string, kind: 'agenda' | 'reply' | 'decision', round: number) => {
    discussion.push({ speakerId: role.id, title, text, round })
    emit({ title, text, kind, round })
  }

  let agenda = await respond(host, '你是主持人。细化用户问题，明确目标、约束和本轮要回答的议题。')
  for (let round = 1; round <= rounds; round++) {
    record(host, `${host.name} · 议程`, agenda, 'agenda', round)
    // TypeScript port of AutoGen RoundRobinGroupChatManager.select_speaker (Microsoft, MIT).
    // Seed the index with a different opening speaker each round.
    let nextSpeakerIndex = (round - 1) % participants.length
    const nextSpeaker = () => {
      const currentSpeakerIndex = nextSpeakerIndex
      nextSpeakerIndex = (currentSpeakerIndex + 1) % participants.length
      return participants[currentSpeakerIndex]
    }
    for (let turn = 0; turn < participants.length; turn++) {
      const participant = nextSpeaker()
      const reply = await respond(participant, '回应本轮议程，并针对已发表的具体意见指出赞同、分歧、补充或追问。说明自己的判断和依据。', '从自己的性格与专长出发，先给出你最在意的一件事或独有贡献。没有新增判断时可简短确认。')
      record(participant, participant.name, reply, 'reply', round)
    }
    // Give the opening speakers a chance to answer later speakers in this round.
    if (participants.length > 1) {
      for (let turn = 0; turn < participants.length; turn++) {
        const participant = nextSpeaker()
        const reply = await respond(participant, '这是本轮回应环节。根据其他席位的发言回应具体分歧或追问，说明你是否修正自己的判断。简洁作答。', '回应针对你的具体评论时用第一人称。在上一轮判断被新证据推翻时说明如何修正，否则不要重复一整套观点。')
        record(participant, `${participant.name} · 回应`, reply, 'reply', round)
      }
    }
    const verdict = structured(await respond(host, '总结本轮共识、分歧和待确认事项。根据用户问题判断是否解决。只输出 JSON 对象，字段 summary 为非空字符串，resolved 为布尔值，nextAgenda 为字符串，未解决时给出针对未决点的下轮议题。', '若继续圆桌讨论无法补齐关键信息，设置 needsUserInput 为 true、resolved 为 false，在 summary 中列出一条或几条具体问题，nextAgenda 可留空。否则 needsUserInput 为 false。'))
    if (!verdict || typeof verdict !== 'object' || !('summary' in verdict) || typeof verdict.summary !== 'string'
      || !verdict.summary.trim() || !('resolved' in verdict) || typeof verdict.resolved !== 'boolean'
      || ('needsUserInput' in verdict && typeof verdict.needsUserInput !== 'boolean')
      || (!verdict.resolved && !('needsUserInput' in verdict && verdict.needsUserInput === true) && (!('nextAgenda' in verdict) || typeof verdict.nextAgenda !== 'string' || !verdict.nextAgenda.trim()))) {
      throw new Error('主持人的议程决策缺少有效字段')
    }
    record(host, `${host.name} · 轮次小结`, verdict.summary, 'decision', round)
    const waiting = !legacyIdentity && !verdict.resolved && 'needsUserInput' in verdict && verdict.needsUserInput === true
    if (verdict.resolved || waiting || round === rounds) {
      const resolved = verdict.resolved
      const summary = await respond(host, resolved
        ? '主持人已确认问题解决。撰写一份独立的 Markdown 纪要，包含结论、依据、分歧处理和后续计划。'
        : waiting
          ? '问题尚未解决，补足信息需要用户回答。用 Markdown 简洁写出当前判断和明确的澄清问题，等待用户输入。'
          : '已到会议轮次上限，问题尚未解决。撰写一份独立的 Markdown 纪要，列出已有共识、未决问题和后续计划。')
      emit({ title: resolved ? '会议纪要 · 已解决' : waiting ? '会议纪要 · 待用户补充' : '会议纪要 · 待继续', text: summary, kind: 'result', round })
      return { summary, resolved, needsUserInput: waiting }
    }
    agenda = String('nextAgenda' in verdict ? verdict.nextAgenda : '')
  }
  throw new Error('会议轮次须大于零')
}




