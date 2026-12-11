/**
 * 产物与宿主之间的消息契约。
 *
 * 沙箱是 opaque origin（没有 `allow-same-origin`），所以 `event.origin` 永远是 "null"，
 * 拿它当白名单等于不校验。**唯一可靠的判据是 `event.source === frame.contentWindow`**，
 * 见 ArtifactCard 里的监听器。
 *
 * 为什么还要给模型一个 `window.sagent`：让它自己拼 `postMessage` 一定会写错 targetOrigin，
 * 而且协议一改全得跟着改。桥接脚本把协议收在宿主这一侧，模型只调四个动词。
 */

export type FrameMessage =
  | { t: 'ready' }
  | { t: 'height'; h: number }
  | { t: 'select'; id: string; label: string }
  | { t: 'ask'; text: string }
  | { t: 'state'; patch: Record<string, unknown> }

export type HostMessage =
  | { t: 'theme'; vars: Record<string, string> }
  | { t: 'patch'; params: Record<string, unknown> }
  | { t: 'freeze' }

const MAX_TEXT = 400
const MIN_H = 80
const MAX_H = 1400

const str = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.slice(0, max) : ''

const num = (value: unknown): number => {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** 只认白名单形状；剩下的（包括模型乱发的）一律丢掉，不抛错 */
export function readFrameMessage(data: unknown): FrameMessage | null {
  if (!data || typeof data !== 'object') return null
  const msg = data as Record<string, unknown>
  switch (msg.t) {
    case 'ready':
      return { t: 'ready' }
    case 'height': {
      const h = Math.round(num(msg.h))
      if (!h) return null
      return { t: 'height', h: Math.min(MAX_H, Math.max(MIN_H, h)) }
    }
    case 'select': {
      const id = str(msg.id, 80)
      if (!id) return null
      return { t: 'select', id, label: str(msg.label, 80) }
    }
    case 'ask': {
      const text = str(msg.text, MAX_TEXT).trim()
      if (!text) return null
      return { t: 'ask', text }
    }
    case 'state': {
      const patch = msg.patch
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return null
      return { t: 'state', patch: patch as Record<string, unknown> }
    }
    default:
      return null
  }
}

/**
 * 注入到产物里的桥接脚本。
 *
 * 三件事：
 * 1. 暴露 `window.sagent`（select / ask / state / height / ready），模型不用碰 postMessage；
 * 2. 自动上报高度 —— 不然每个产物都要自己算一遍，算错了就是内部滚动条；
 * 3. 尺寸变化时重报（响应式产物在窄窗格里会长高）。
 *
 * 注意：这段是字符串，不是模块代码，别写 `</script>`。
 */
export const BRIDGE_SCRIPT = `
(function () {
  var send = function (msg) { try { window.parent.postMessage(msg, '*'); } catch (e) {} };
  var api = {
    ready: function () { send({ t: 'ready' }); },
    height: function (h) { send({ t: 'height', h: Math.round(Number(h) || 0) }); },
    select: function (id, label) { send({ t: 'select', id: String(id || ''), label: String(label || '') }); },
    ask: function (text) { send({ t: 'ask', text: String(text || '') }); },
    state: function (patch) { if (patch && typeof patch === 'object') send({ t: 'state', patch: patch }); }
  };
  window.sagent = api;

  function measure() {
    var body = document.body;
    if (!body) return;
    var h = Math.max(body.scrollHeight, document.documentElement.scrollHeight);
    api.height(Math.max(80, Math.min(1400, h)));
  }

  function boot() {
    measure();
    api.ready();
    if (window.ResizeObserver) {
      try { new ResizeObserver(measure).observe(document.body); } catch (e) {}
    }
    window.addEventListener('load', measure);
    window.addEventListener('resize', measure);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
`.trim()

/** 冻结动画：截图做 poster 时用，避免截到随机帧 */
export const FREEZE_SCRIPT = `
(function () {
  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || data.t !== 'freeze') return;
    var style = document.createElement('style');
    style.id = '__freeze';
    style.textContent = '*,*::before,*::after{animation-play-state:paused !important;transition:none !important}';
    document.head.appendChild(style);
  });
})();
`.trim()
