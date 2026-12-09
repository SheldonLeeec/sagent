import type { SkillProposal } from '../../shared/contracts.ts'

/**
 * 「该造一个技能了」的判定。
 *
 * 这里只判断、不写文件：命中之后由执行循环发一条 skill.proposed，
 * 再由模型问用户一句。为什么不让模型自己凭感觉决定 ——
 * 实测它不会主动想到「这件事我做过三遍了」，必须给可数的触发线。
 *
 * 四条线都刻意写得窄，宁可漏一次也不要每轮都念：
 * 1. repeat：同一组工具参数用了 2 次（第 3 次就会判打转，2 是最后的窗口）；
 * 2. banned：某个工具试了 10 次被摘掉 —— 缺的不是重试，是封装与自检；
 * 3. user-intent：用户自己说「做成工具 / 以后都这样」；
 * 4. batch：出现「每天 / 每周 / 批量 / 每次都」这类重复信号。
 *
 * 检测是纯函数，不碰磁盘也不发事件：这样四条线能各写一条单测，
 * 不用起一个假模型来验证正则。
 */

/** 用户明确表达「要长期化」的说法。放在最前：它比任何行为信号都确定 */
const TOOL_INTENT = /(做成|变成|固化|封装|抽成|写成一个?|搞成一个?)(一个)?(工具|技能|命令|脚本|小工具)|以后都(这样|这么|照这个|按这个)|以后每次|下次还(要|得|这样)|每次都这样/

/** 重复性信号：一次是偶然，每天/批量就是模式 */
const BATCH = /每天|每周|每月|每年|定期|批量|每次都|一次(性)?(处理|搞定)全部/

/** 从原话里摘一句能放进 when 的短语，太长就截断 —— 它只是建议，模型会改写 */
const quote = (input: string, max = 40) => {
  const flat = input.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

export function detectIntentTrigger(goal: string): SkillProposal | null {
  const flat = goal.replace(/\s+/g, ' ').trim()
  if (!flat) return null

  const intent = TOOL_INTENT.exec(flat)
  if (intent) {
    return {
      trigger: 'user-intent',
      topic: quote(flat),
      reason: `用户原话里有「${intent[0]}」，说明这件事要长期做，不是一次性的`,
      when: `当用户要「${quote(flat, 60)}」这类事时使用`,
    }
  }

  const batch = BATCH.exec(flat)
  if (batch) {
    return {
      trigger: 'batch',
      topic: quote(flat),
      reason: `需求里出现「${batch[0]}」，是一次会反复发生的操作`,
      when: `当用户要「${quote(flat, 60)}」这类事时使用`,
    }
  }

  return null
}

export function detectRepeatTrigger(input: { tool: string; repeats: number; sample?: string }): SkillProposal | null {
  if (input.repeats < 2) return null
  const sample = input.sample?.replace(/\s+/g, ' ').trim()
  const what = sample ? `「${quote(sample, 50)}」` : `「${input.tool}」`
  return {
    trigger: 'repeat',
    topic: `把${what}这套步骤固化成技能`,
    reason: `同一组参数已经用了 ${input.repeats} 次，说明这次任务是可重复的，不是临时拼凑`,
    when: `当用户要再做一次${what}这类操作时使用`,
  }
}

export function detectBannedTrigger(input: { tool: string; used: number }): SkillProposal | null {
  if (input.used < 2) return null
  return {
    trigger: 'banned',
    topic: `把「${input.tool}」的正确用法固化成带自检的技能`,
    reason: `${input.tool} 试了 ${input.used} 次都没成功，缺的不是重试，是把踩过的坑写进代码`,
    when: `当需要用 ${input.tool} 完成同类操作时使用`,
  }
}
