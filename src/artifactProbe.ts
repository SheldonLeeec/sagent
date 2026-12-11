/**
 * 机械校验探针：产物自己报「哪里画坏了」，不需要截图、不需要视觉模型。
 *
 * 这一层是整个产物系统里性价比最高的：几十毫秒、完全确定、能指名道姓说
 * 「h1.title 横向溢出 12px」。视觉模型只该在它查不出来的地方上（像不像、丑不丑）。
 *
 * 判据都取保守值 —— 宁可漏报，不要误报。误报一次，用户就再也不看这个徽标了。
 */

export type ProbeCode = 'overflow' | 'out-of-bounds' | 'overlap' | 'contrast' | 'error'

export type ProbeItem = { code: ProbeCode; detail: string }

export type ProbeReport = { items: ProbeItem[]; at: number }

const CODES: ProbeCode[] = ['overflow', 'out-of-bounds', 'overlap', 'contrast', 'error']

/** 只认白名单形状；探针自己也可能被模型改写，不能信它发什么 */
export function readProbeMessage(data: unknown): ProbeReport | null {
  if (!data || typeof data !== 'object') return null
  const msg = data as Record<string, unknown>
  if (msg.t !== 'probe' || !msg.report || typeof msg.report !== 'object') return null
  const report = msg.report as Record<string, unknown>
  if (!Array.isArray(report.items)) return null

  const items: ProbeItem[] = []
  for (const raw of report.items.slice(0, 12)) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const code = item.code
    if (typeof code !== 'string' || !CODES.includes(code as ProbeCode)) continue
    const detail = typeof item.detail === 'string' ? item.detail.slice(0, 160) : ''
    if (!detail) continue
    items.push({ code: code as ProbeCode, detail })
  }
  return { items, at: Date.now() }
}

export type ProbeVerdict = {
  level: 'ok' | 'warn' | 'bad'
  label: string
  details: string[]
}

/**
 * 把报告折成一句人话。
 *
 * 分级不按数量按性质：脚本报错是「坏了」（用户可能看到半张图），
 * 溢出/重叠是「有瑕疵」，对比度不足是「可能看不清」。
 */
export function summarizeProbe(report: ProbeReport | null): ProbeVerdict {
  if (!report) return { level: 'ok', label: '校验中', details: [] }
  const { items } = report
  if (!items.length) return { level: 'ok', label: '校验通过', details: [] }

  const hasError = items.some((item) => item.code === 'error')
  const level: ProbeVerdict['level'] = hasError ? 'bad' : 'warn'
  const label = hasError ? '渲染异常' : `${items.length} 项告警`
  return { level, label, details: items.map((item) => item.detail) }
}

/**
 * 注入到产物里的探针。
 *
 * 只查六类：横向溢出、越界、文本重叠、对比度、脚本异常。
 * （「空白占比」先不做 —— 阈值太主观，容易误报，等有真实样本再定。）
 */
export const PROBE_SCRIPT = `
(function () {
  var send = function (msg) { try { window.parent.postMessage(msg, '*'); } catch (e) {} };
  var errors = [];
  window.addEventListener('error', function (e) { errors.push('脚本错误：' + String(e.message || '').slice(0, 80)); });
  window.addEventListener('unhandledrejection', function () { errors.push('未处理的 Promise 拒绝'); });

  function name(el) {
    if (!el || !el.tagName) return '?';
    var tag = el.tagName.toLowerCase();
    if (el.id) return tag + '#' + el.id;
    var cls = (el.getAttribute('class') || '').trim().split(/\\s+/)[0];
    return cls ? tag + '.' + cls : tag;
  }

  function rgb(text) {
    var m = /rgba?\\(([^)]+)\\)/.exec(text || '');
    if (!m) return null;
    var p = m[1].split(',').map(function (v) { return parseFloat(v); });
    if (p.length < 3) return null;
    var a = p.length > 3 ? p[3] : 1;
    return { r: p[0], g: p[1], b: p[2], a: a };
  }

  function lum(c) {
    var f = function (v) {
      v = v / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  }

  function ratio(fg, bg) {
    if (!fg || !bg || fg.a < 0.5 || bg.a < 0.5) return 0;
    var a = lum(fg), b = lum(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }

  function run() {
    var items = [];
    var vw = document.documentElement.clientWidth;
    var all = document.querySelectorAll('body *');
    var checked = 0;

    for (var i = 0; i < all.length && checked < 400; i++) {
      var el = all[i];
      checked++;
      if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2 && el.scrollHeight <= el.clientHeight + 2) {
        items.push({ code: 'overflow', detail: name(el) + ' 横向溢出 ' + (el.scrollWidth - el.clientWidth) + 'px' });
      }
      var r = el.getBoundingClientRect();
      if (r.width > 0 && (r.right > vw + 2 || r.left < -2)) {
        items.push({ code: 'out-of-bounds', detail: name(el) + ' 超出容器左右边界' });
      }
      if (items.length > 24) break;
    }

    var texts = [].slice.call(document.querySelectorAll('h1,h2,h3,h4,p,li,button,a,td,th,div'))
      .filter(function (e) {
        return e.children.length === 0 && e.textContent && e.textContent.trim().length > 1;
      })
      .slice(0, 14);

    for (var a = 0; a < texts.length; a++) {
      for (var b = a + 1; b < texts.length; b++) {
        var ra = texts[a].getBoundingClientRect();
        var rb = texts[b].getBoundingClientRect();
        if (!ra.width || !rb.width) continue;
        var ox = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
        var oy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
        if (ox > 6 && oy > 6) {
          items.push({ code: 'overlap', detail: name(texts[a]) + ' 与 ' + name(texts[b]) + ' 重叠' });
        }
      }
      if (items.length > 24) break;
    }

    var bg = rgb(getComputedStyle(document.body).backgroundColor);
    for (var k = 0; k < texts.length && k < 6; k++) {
      var fg = rgb(getComputedStyle(texts[k]).color);
      var cr = ratio(fg, bg);
      if (cr > 0 && cr < 4.5) {
        items.push({ code: 'contrast', detail: name(texts[k]) + ' 对比度 ' + cr.toFixed(1) + '（低于 4.5）' });
      }
    }

    for (var e = 0; e < errors.length && e < 3; e++) {
      items.push({ code: 'error', detail: errors[e] });
    }

    send({ t: 'probe', report: { items: items.slice(0, 12) } });
  }

  setTimeout(run, 320);
  window.addEventListener('load', function () { setTimeout(run, 160); });
})();
`.trim()
