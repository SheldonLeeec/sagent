/**
 * 任务跑完、人不在窗口前时，提醒一下。
 *
 * 为什么不在前台也提醒：长任务动辄几分钟，用户会切去看别的。
 * 跑完了没人知道，等于白等。这里只在「窗口不在前台」时弹，
 * 正在看着的时候不打扰。
 */

type SagentBridge = { notifyDone?: (payload: { title: string; body: string }) => void }

let audio: AudioContext | null = null

/** 把 markdown 压成一句能塞进通知的话 */
function plain(text: string, limit = 90): string {
  const stripped = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return stripped.length > limit ? `${stripped.slice(0, limit)}…` : stripped
}

/** 两声上行的短提示音。系统通知音各机器不同，有的还被专注助手吞掉，所以自己播 */
export function playDoneSound() {
  try {
    audio ??= new AudioContext()
    if (audio.state === 'suspended') void audio.resume()
    const ctx = audio
    const start = ctx.currentTime
    ;[784, 1046].forEach((freq, index) => {
      const at = start + index * 0.13
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(freq, at)
      gain.gain.setValueAtTime(0.0001, at)
      gain.gain.exponentialRampToValueAtTime(0.16, at + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.22)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(at)
      osc.stop(at + 0.24)
    })
  } catch {
    /* 播不出来不影响通知本身 */
  }
}

export function notifyTaskDone(summary: string, kind: 'success' | 'failed' | 'interrupt') {
  const title = kind === 'success' ? '任务已完成' : kind === 'failed' ? '任务失败' : '需要你确认'
  const fallback = kind === 'success'
    ? '已经跑完，可以回来看了。'
    : kind === 'failed'
      ? '没有跑完，回来看看卡在哪。'
      : '有一件事在等你决定。'
  const body = plain(summary) || fallback

  const bridge = (window as unknown as { sagent?: SagentBridge }).sagent
  if (bridge?.notifyDone) {
    bridge.notifyDone({ title, body })
    return
  }

  /* 开发环境（浏览器）退回 Web Notification；没授权就不弹，别打扰 */
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    new Notification(title, { body })
  }
}

/** 窗口是否不在前台：最小化、切到别的应用、或页面被隐藏 */
export function inBackground(): boolean {
  return document.hidden || !document.hasFocus()
}
