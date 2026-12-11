import { createContext, useContext } from 'react'

/**
 * 产物需要知道「自己在哪个会话里」，否则「在对照台打开」「改一版」都无从定位。
 *
 * 走 context 而不是逐层传 props：Markdown 在 ChatView 里有六处调用，
 * 每处都加一个参数只会让调用点变脏。上下文只放几个只读的东西，不藏状态。
 */
export type ArtifactContextValue = {
  conversationId: string
  /** 在对照台打开某个产物 */
  onOpen?: (slug: string) => void
  /** 产物里的「追问」：等价于用户说了一句话，但**只预填输入框**，让用户能改 */
  onAsk?: (text: string) => void
  /**
   * 表单提交：**直接发出**，不预填。
   *
   * 和 onAsk 分开是有意的：点一下元素追问，用户多半想补一句「那这个呢」，
   * 预填让他能编辑；而填完一张表是明确意图，再让他按一次回车是白加一步。
   */
  onSend?: (text: string) => void
  /** 上一轮还在跑。表单此时不能提交，否则消息会静默丢掉 */
  busy?: boolean
}

export const ArtifactContext = createContext<ArtifactContextValue | null>(null)

export const useArtifactContext = (): ArtifactContextValue | null => useContext(ArtifactContext)
