const $ = (sel) => document.querySelector(sel);

const thread = $("#thread");
const sessionList = $("#sessionList");
const input = $("#input");
const sendBtn = $("#send");
const providerSelect = $("#provider");
const statusEl = $("#status");
const metricsEl = $("#metrics");
const chatTitle = $("#chatTitle");

let busy = false;
let source = null;
let pendingTools = [];
let typingEl = null;
let totals = { tokens: 0, tools: 0, turns: 0 };
let currentSession = null;
let currentTitle = "新对话";
let lastUserText = "";

const EMPTY_HTML = thread.innerHTML;

/* ------------------------------------------------------------- desktop壳 */

const desktop = window.sagentDesktop;
if (desktop) {
  document.body.classList.add("desktop");
  $("#tbMin").addEventListener("click", () => desktop.minimize());
  $("#tbMax").addEventListener("click", () => desktop.maximize());
  $("#tbClose").addEventListener("click", () => desktop.close());
}

/* ------------------------------------------------------------------ utils */

function scrollDown() {
  thread.scrollTop = thread.scrollHeight;
}

function setStatus(text, kind = "") {
  statusEl.className = "status " + kind;
  statusEl.innerHTML = '<i class="dot"></i><span></span>';
  statusEl.querySelector("span").textContent = text;
}

function setBusy(value) {
  busy = value;
  sendBtn.disabled = value;
  setStatus(value ? "运行中" : "就绪", value ? "running" : "");
}

function updateMetrics() {
  const parts = [];
  if (totals.tokens) parts.push(`${totals.tokens.toLocaleString()} tokens`);
  if (totals.tools) parts.push(`${totals.tools} 次工具`);
  if (totals.turns) parts.push(`${totals.turns} 轮`);
  metricsEl.textContent = parts.join(" · ");
}

function autoGrow() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 160) + "px";
}

function timeAgo(ts) {
  const d = new Date(ts * 1000);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "昨天";
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/* --------------------------------------------------------------- sessions */

async function refreshSessions() {
  try {
    const response = await fetch("/api/sessions");
    if (!response.ok) return;
    renderSessions(await response.json());
  } catch (err) {
    /* sidebar is optional; ignore */
  }
}

function renderSessions(items) {
  sessionList.innerHTML = "";
  if (!items.length) {
    const hint = document.createElement("div");
    hint.className = "empty-list";
    hint.textContent = "还没有对话记录";
    sessionList.appendChild(hint);
    return;
  }

  items.forEach((item) => {
    const row = document.createElement("div");
    row.className = "session" + (item.id === currentSession ? " active" : "");

    const title = document.createElement("div");
    title.className = "s-title";
    title.textContent = item.title;

    const meta = document.createElement("div");
    meta.className = "s-meta";
    meta.textContent = `${item.turns || 0} 轮 · ${timeAgo(item.mtime)}`;

    row.appendChild(title);
    row.appendChild(meta);
    row.addEventListener("click", () => openSession(item.id));
    sessionList.appendChild(row);
  });
}

async function openSession(id) {
  if (busy) return;
  try {
    const response = await fetch(`/api/sessions/${id}`);
    if (!response.ok) return;
    const data = await response.json();

    currentSession = id;
    const firstUser = data.messages.find((m) => m.role === "user");
    currentTitle = firstUser ? firstUser.content.slice(0, 32) : "对话";
    chatTitle.textContent = currentTitle;

    thread.innerHTML = "";
    totals = { tokens: 0, tools: 0, turns: data.turns || 0 };
    updateMetrics();

    data.messages.forEach((m) => {
      if (m.role === "user") addUser(m.content);
      else addAssistant(m.content);
    });

    refreshSessions();
    scrollDown();
  } catch (err) {
    /* ignore */
  }
}

/* --------------------------------------------------------------- messages */

function addUser(text) {
  const msg = document.createElement("div");
  msg.className = "msg user";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = text;
  msg.appendChild(bubble);
  thread.appendChild(msg);
  scrollDown();
}

function addAssistant(text, meta) {
  const msg = document.createElement("div");
  msg.className = "msg assistant";

  const avatar = document.createElement("div");
  avatar.className = "avatar";
  avatar.textContent = "S";

  const body = document.createElement("div");
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = text || "（没有输出）";
  body.appendChild(bubble);

  if (meta) {
    const metaEl = document.createElement("div");
    metaEl.className = "meta";
    metaEl.textContent = meta;
    body.appendChild(metaEl);
  }

  msg.appendChild(avatar);
  msg.appendChild(body);
  thread.appendChild(msg);
  scrollDown();
}

function addError(text) {
  const msg = document.createElement("div");
  msg.className = "msg assistant";

  const avatar = document.createElement("div");
  avatar.className = "avatar";
  avatar.textContent = "!";
  avatar.style.background = "#3a1f22";
  avatar.style.color = "#e06565";

  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.style.color = "#e3a1a1";
  bubble.textContent = text;

  msg.appendChild(avatar);
  msg.appendChild(bubble);
  thread.appendChild(msg);
  scrollDown();
}

function showTyping() {
  removeTyping();
  typingEl = document.createElement("div");
  typingEl.className = "msg assistant";

  const avatar = document.createElement("div");
  avatar.className = "avatar";
  avatar.textContent = "S";

  const bubble = document.createElement("div");
  bubble.className = "bubble";
  const dots = document.createElement("div");
  dots.className = "dots";
  dots.innerHTML = "<i></i><i></i><i></i>";
  bubble.appendChild(dots);

  typingEl.appendChild(avatar);
  typingEl.appendChild(bubble);
  thread.appendChild(typingEl);
  scrollDown();
}

function removeTyping() {
  if (typingEl && typingEl.parentNode) typingEl.remove();
  typingEl = null;
}

/* -------------------------------------------------------------- tool cards */

function argSummary(args) {
  if (!args || typeof args !== "object") return "";
  const keys = Object.keys(args);
  if (!keys.length) return "";
  const value = String(args[keys[0]] ?? "");
  return `${keys[0]}=${value.length > 64 ? value.slice(0, 64) + "…" : value}`;
}

function addToolCard(name, args, risk) {
  const wrap = document.createElement("div");
  wrap.className = "tools";

  const card = document.createElement("div");
  card.className = "tool";

  const head = document.createElement("div");
  head.className = "tool-head";

  const spinner = document.createElement("div");
  spinner.className = "spinner";

  const nameEl = document.createElement("span");
  nameEl.className = "tool-name";
  nameEl.textContent = name;

  const argEl = document.createElement("span");
  argEl.className = "tool-arg";
  argEl.textContent = argSummary(args);

  const stateEl = document.createElement("span");
  stateEl.className = "tool-state";
  stateEl.textContent = "运行中";

  head.appendChild(spinner);
  head.appendChild(nameEl);
  if (risk && risk !== "L0" && risk !== "L1") {
    const badge = document.createElement("span");
    badge.className = "tool-badge";
    badge.textContent = risk;
    head.appendChild(badge);
  }
  head.appendChild(argEl);
  head.appendChild(stateEl);

  const body = document.createElement("div");
  body.className = "tool-body";

  if (args && Object.keys(args).length) {
    const label = document.createElement("div");
    label.className = "tool-label";
    label.textContent = "参数";
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(args, null, 2);
    body.appendChild(label);
    body.appendChild(pre);
  }

  head.addEventListener("click", () => card.classList.toggle("open"));

  card.appendChild(head);
  card.appendChild(body);
  wrap.appendChild(card);
  thread.appendChild(wrap);
  scrollDown();

  return { card, spinner, stateEl, body };
}

function finishToolCard(entry, ok, payload) {
  if (!entry) return;
  entry.spinner.remove();

  const mark = document.createElement("div");
  mark.className = ok ? "tick" : "cross";
  mark.textContent = ok ? "✓" : "✕";
  entry.card.querySelector(".tool-head").prepend(mark);

  entry.stateEl.textContent = payload.duration_ms
    ? `${payload.duration_ms} ms`
    : ok
      ? "完成"
      : "失败";

  const label = document.createElement("div");
  label.className = "tool-label";
  label.textContent = ok ? "输出" : "错误";

  const pre = document.createElement("pre");
  pre.style.color = ok ? "#9aa3b2" : "#dd8a8a";
  pre.textContent = ok ? payload.output_preview || "(无输出)" : payload.error || "未知错误";

  entry.body.appendChild(label);
  entry.body.appendChild(pre);
  if (!ok) entry.card.classList.add("open");
}

/* --------------------------------------------------------------- approval */

function addGate(payload, target) {
  const host = target || thread;

  const wrap = document.createElement("div");
  wrap.className = "gate";

  const inner = document.createElement("div");
  inner.className = "gate-inner";

  const title = document.createElement("div");
  title.className = "gate-title";
  title.textContent = `需要你确认 · ${payload.risk || ""}`;

  const cmd = document.createElement("div");
  cmd.className = "gate-cmd";
  cmd.textContent = payload.tool + "\n" + JSON.stringify(payload.args || {}, null, 2);

  const actions = document.createElement("div");
  actions.className = "gate-actions";

  const allow = document.createElement("button");
  allow.className = "btn allow";
  allow.textContent = "允许这一次";

  const deny = document.createElement("button");
  deny.className = "btn deny";
  deny.textContent = "拒绝";

  actions.appendChild(allow);
  actions.appendChild(deny);
  inner.appendChild(title);
  inner.appendChild(cmd);
  inner.appendChild(actions);
  wrap.appendChild(inner);
  host.appendChild(wrap);
  host.scrollTop = host.scrollHeight;

  const resolve = async (value) => {
    allow.disabled = true;
    deny.disabled = true;
    try {
      await fetch("/api/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gate_id: payload.gate_id, allow: value }),
      });
    } catch (err) {
      /* agent侧会超时拒绝 */
    }
    const note = document.createElement("div");
    note.className = "gate-resolved " + (value ? "ok" : "no");
    note.textContent = value ? "已允许" : "已拒绝";
    actions.replaceWith(note);
  };

  allow.addEventListener("click", () => resolve(true));
  deny.addEventListener("click", () => resolve(false));
}

/* ----------------------------------------------------------------- stream */

function handle(payload) {
  switch (payload.type) {
    case "turn.started":
      if (!typingEl && !pendingTools.length) showTyping();
      break;

    case "model.responded":
      totals.tokens += (payload.tokens_in || 0) + (payload.tokens_out || 0);
      updateMetrics();
      break;

    case "tool.requested": {
      removeTyping();
      const entry = addToolCard(
        payload.payload.tool,
        payload.payload.args,
        payload.payload.risk
      );
      pendingTools.push({ name: payload.payload.tool, entry });
      totals.tools += 1;
      updateMetrics();
      break;
    }

    case "tool.completed":
    case "tool.failed": {
      const name = payload.payload.tool;
      const index = pendingTools.findIndex((item) => item.name === name);
      if (index >= 0) {
        const ok = payload.type === "tool.completed";
        finishToolCard(pendingTools[index].entry, ok, payload.payload);
        pendingTools.splice(index, 1);
      }
      break;
    }

    case "gate.requested":
      removeTyping();
      addGate(payload.payload);
      break;

    case "gate.timeout":
      addError("审批超时，已按拒绝处理。");
      break;

    case "result": {
      removeTyping();
      const p = payload.payload;
      totals.turns += p.turns || 0;
      totals.tokens = Math.max(totals.tokens, p.tokens || 0);
      updateMetrics();

      const meta = [
        `${p.turns} 轮`,
        `${p.tool_calls} 次工具`,
        `${(p.tokens || 0).toLocaleString()} tokens`,
        p.stopped === "completed" ? "" : `停止：${p.stopped}`,
      ]
        .filter(Boolean)
        .join(" · ");
      addAssistant(p.output, meta);

      if (p.session_id) currentSession = p.session_id;
      if (currentTitle === "新对话" && lastUserText) {
        currentTitle = lastUserText.slice(0, 32);
        chatTitle.textContent = currentTitle;
      }
      refreshSessions();
      break;
    }

    case "error":
      removeTyping();
      addError(payload.payload.message || "出错了");
      setStatus("出错", "error");
      break;

    case "done":
      removeTyping();
      if (source) {
        source.close();
        source = null;
      }
      setBusy(false);
      break;
  }
}

async function send() {
  const text = input.value.trim();
  if (!text || busy) return;

  if (thread.querySelector("#empty")) thread.innerHTML = "";

  lastUserText = text;
  addUser(text);
  input.value = "";
  autoGrow();
  setBusy(true);
  showTyping();

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: text,
        provider: providerSelect.value,
        session_id: currentSession,
        role_id: roleSelect.value || null,
      }),
    });
    const data = await response.json();

    source = new EventSource(`/api/stream/${data.task_id}`);
    source.onmessage = (event) => {
      try {
        handle(JSON.parse(event.data));
      } catch (err) {
        console.error("bad event", err);
      }
    };
  } catch (err) {
    removeTyping();
    addError("连不上本地服务，确认后端还在运行。");
    setBusy(false);
  }
}

/* ----------------------------------------------------------------- events */

sendBtn.addEventListener("click", send);
input.addEventListener("input", autoGrow);

input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    send();
  }
});

thread.addEventListener("click", (event) => {
  const chip = event.target.closest(".chip");
  if (!chip) return;
  input.value = chip.dataset.prompt || "";
  autoGrow();
  input.focus();
});

$("#newChat").addEventListener("click", () => {
  if (source) {
    source.close();
    source = null;
  }
  currentSession = null;
  currentTitle = "新对话";
  chatTitle.textContent = "新对话";
  thread.innerHTML = EMPTY_HTML;
  pendingTools = [];
  typingEl = null;
  totals = { tokens: 0, tools: 0, turns: 0 };
  updateMetrics();
  metricsEl.textContent = "";
  setBusy(false);
  input.value = "";
  autoGrow();
  refreshSessions();
  input.focus();
});

/* ---------------------------------------------------------------- settings */

const settingsModal = $("#settingsModal");
const settingsBody = $("#settingsBody");
const settingsNote = $("#settingsNote");

const PROVIDER_LABELS = { deepseek: "DeepSeek", openai: "OpenAI", moonshot: "Moonshot" };

function fieldRow(labelText, control) {
  const row = document.createElement("div");
  row.className = "form-row";
  const label = document.createElement("label");
  label.textContent = labelText;
  row.appendChild(label);
  row.appendChild(control);
  return row;
}

function renderSettings(data) {
  settingsBody.innerHTML = "";

  const providerSelectEl = document.createElement("select");
  providerSelectEl.id = "setProvider";
  ["mock", ...data.providers].forEach((name) => {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name === "mock" ? "mock · 不花钱" : PROVIDER_LABELS[name] || name;
    if (name === data.provider) option.selected = true;
    providerSelectEl.appendChild(option);
  });
  settingsBody.appendChild(fieldRow("默认模型", providerSelectEl));

  const keyLabel = document.createElement("div");
  keyLabel.className = "section-label";
  keyLabel.textContent = "API KEYS";
  settingsBody.appendChild(keyLabel);

  data.providers.forEach((name) => {
    const row = document.createElement("div");
    row.className = "key-row";

    const label = document.createElement("div");
    label.className = "key-label";
    label.textContent = PROVIDER_LABELS[name] || name;

    const input = document.createElement("input");
    input.className = "key-input";
    input.dataset.provider = name;
    input.type = "password";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = data.configured[name] ? data.keys[name] : "未设置";

    const clear = document.createElement("button");
    clear.className = "key-clear";
    clear.textContent = "清除";
    clear.addEventListener("click", () => {
      input.value = "";
      input.dataset.clear = "1";
      input.placeholder = "保存后清除";
    });

    row.appendChild(label);
    row.appendChild(input);
    row.appendChild(clear);
    settingsBody.appendChild(row);
  });

  const modelLabel = document.createElement("div");
  modelLabel.className = "section-label";
  modelLabel.textContent = "模型名（留空使用默认）";
  settingsBody.appendChild(modelLabel);

  data.providers.forEach((name) => {
    const row = document.createElement("div");
    row.className = "key-row";

    const label = document.createElement("div");
    label.className = "key-label";
    label.textContent = PROVIDER_LABELS[name] || name;

    const input = document.createElement("input");
    input.className = "model-input";
    input.dataset.provider = name;
    input.placeholder = data.defaults[name];
    input.value = data.models[name] || "";
    input.spellcheck = false;

    const spacer = document.createElement("div");

    row.appendChild(label);
    row.appendChild(input);
    row.appendChild(spacer);
    settingsBody.appendChild(row);
  });

  settingsBody.appendChild(buildRoleSection());
}

async function openSettings() {
  try {
    await loadRoles();
    const data = await fetch("/api/settings").then((r) => r.json());
    renderSettings(data);
    settingsNote.textContent = "";
    settingsModal.hidden = false;
  } catch (err) {
    addError("读取设置失败，确认本地服务在运行。");
  }
}

function closeSettings() {
  settingsModal.hidden = true;
}

async function saveSettings() {
  const payload = {
    provider: $("#setProvider").value,
    keys: {},
    models: {},
  };

  settingsBody.querySelectorAll(".key-input").forEach((input) => {
    const name = input.dataset.provider;
    const value = input.value.trim();
    if (value) payload.keys[name] = value;
    else if (input.dataset.clear === "1") payload.keys[name] = "__clear__";
  });

  settingsBody.querySelectorAll(".model-input").forEach((input) => {
    payload.models[input.dataset.provider] = input.value.trim();
  });

  try {
    const response = await fetch("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error("save failed");

    providerSelect.value = payload.provider;
    settingsNote.textContent = "已保存";
    setTimeout(closeSettings, 450);
  } catch (err) {
    settingsNote.textContent = "保存失败";
  }
}

async function syncProvider() {
  try {
    const data = await fetch("/api/settings").then((r) => r.json());
    if (data.provider) providerSelect.value = data.provider;
  } catch (err) {
    /* keep the default */
  }
}

$("#openSettings").addEventListener("click", openSettings);
$("#closeSettings").addEventListener("click", closeSettings);
$("#cancelSettings").addEventListener("click", closeSettings);
$("#saveSettings").addEventListener("click", saveSettings);
settingsModal.addEventListener("click", (event) => {
  if (event.target === settingsModal) closeSettings();
});

updateMetrics();
refreshSessions();
syncProvider();
input.focus();

/* ---------------------------------------------------------------- council */

let councilBusy = false;
let councilRounds = new Map();
let councilSeats = [];
const councilSeatEls = new Map();

document.querySelectorAll(".mode").forEach((btn) => {
  btn.addEventListener("click", () => switchMode(btn.dataset.mode));
});

const MODE_TITLES = { council: "会议室", flow: "流水线" };

function switchMode(next) {
  document.body.dataset.mode = next;
  document.querySelectorAll(".mode").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === next);
  });
  $("#chatTitle").textContent =
    next === "chat" ? currentTitle || "新对话" : MODE_TITLES[next] || "Sagent";
  if (next === "chat") refreshSessions();
  if (next === "council") ensureCouncilSeats();
}

function ensureRound(n, question) {
  if (councilRounds.has(n)) return councilRounds.get(n);

  const wrap = document.createElement("div");
  wrap.className = "round";

  const card = document.createElement("div");
  card.className = "round-card";

  const head = document.createElement("div");
  head.className = "round-head";

  const no = document.createElement("span");
  no.className = "round-no";
  no.textContent = "第 " + n + " 轮";

  const q = document.createElement("span");
  q.className = "round-q";
  q.textContent = question || "";

  head.appendChild(no);
  head.appendChild(q);
  card.appendChild(head);
  wrap.appendChild(card);

  const log = $("#councilLog");
  if (!log) return state;  // nothing to attach to; callers stay safe
  log.appendChild(wrap);
  const body = $("#councilBody");
  if (body) body.scrollTop = body.scrollHeight;

  const state = { card, adopted: "", files: [], delta: 0, reason: "", rendered: false };
  councilRounds.set(n, state);
  return state;
}

function addSpeech(n, name, claim, rejected, raw) {
  const state = ensureRound(n);

  const row = document.createElement("div");
  row.className = "speech" + (rejected ? " rejected" : "");

  const who = document.createElement("div");
  who.className = "seat-name";
  who.textContent = name || "席位";

  const what = document.createElement("div");
  what.className = "speech-claim";

  if (claim) {
    what.textContent = claim;
  } else if (raw) {
    // the model answered something we could not parse — show it instead of
    // pretending the seat said nothing
    what.classList.add("raw");
    what.textContent = "未按格式输出：" + raw.slice(0, 160);
  } else {
    what.textContent = "（空）";
  }

  row.appendChild(who);
  row.appendChild(what);

  if (rejected) {
    const flag = document.createElement("div");
    flag.className = "speech-flag";
    flag.textContent = "证据不足";
    row.appendChild(flag);
  }

  state.card.appendChild(row);
  const body = $("#councilBody");
  body.scrollTop = body.scrollHeight;
}

function seatLabel(id) {
  const found = roleCache.find((role) => role.id === id);
  return found ? found.name : id;
}
function renderVerdict(n) {
  const state = councilRounds.get(n);
  if (!state || state.rendered) return;
  state.rendered = true;

  const bar = document.createElement("div");
  bar.className = "verdict";

  if (state.adopted) {
    const a = document.createElement("span");
    a.className = "v-yes";
    a.textContent = "采纳 " + state.adopted;
    bar.appendChild(a);
  }

  if (state.files.length) {
    const f = document.createElement("span");
    f.textContent = "产物 " + state.files.join(", ");
    bar.appendChild(f);
  }

  const d = document.createElement("span");
  d.className = "v-num";
  d.textContent = "进展 +" + state.delta;
  bar.appendChild(d);

  if (state.reason) {
    const r = document.createElement("span");
    r.className = "v-no";
    r.textContent = state.reason;
    bar.appendChild(r);
  }

  state.card.appendChild(bar);
}

function councilNote(text, color) {
  const wrap = document.createElement("div");
  wrap.className = "round";
  const box = document.createElement("div");
  box.className = "verdict";
  box.style.borderRadius = "9px";
  box.style.border = "1px solid var(--border-soft)";
  if (color) box.style.color = color;
  box.textContent = text;
  wrap.appendChild(box);
  $("#councilLog").appendChild(wrap);
}

function handleCouncil(payload) {
  const p = payload.payload || {};

  switch (payload.type) {
    case "gate.requested":
      addGate(p, $("#councilBody"));
      break;

    case "gate.timeout":
      councilNote("审批超时，已按拒绝处理", "#e3a1a1");
      break;

    case "police.tripped":
      councilNote("巡警拦截：" + (p.reason || p.guard || ""), "#dfa445");
      break;

    case "room.created":
      $("#councilMeta").textContent = "运行中";
      break;

    case "agenda.set": {
      ensureRound(p.round, p.question);
      const hub = $("#tableQuestion");
      if (hub && p.question) hub.textContent = p.question;
      clearSeatHighlight();
      break;
    }

    case "turn.thinking":
      highlightSeat(p.seat, p.name);
      $("#councilMeta").textContent = (p.name || "席位") +
        (p.phase === "review" ? " 正在复核提案…" : " 正在准备提案…");
      break;

    case "turn.spoken": {
      const lines = [p.claim];
      if (p.evidence?.length) lines.push("依据 · " + p.evidence.join("、"));
      if (p.risks?.length) lines.push("风险 · " + p.risks.join("、"));
      if (p.next_step) lines.push("后续 · " + p.next_step);
      addSpeech(p.round, p.name || p.seat, lines.filter(Boolean).join("\n"), false, p.raw);
      highlightSeat(p.seat, p.name);
      break;
    }

    case "review.completed":
      addSpeech(
        p.round,
        (p.name || p.seat) + " · 复核" + (p.approved ? "通过" : "退回"),
        [p.rationale, p.next_step && "后续 · " + p.next_step].filter(Boolean).join("\n"),
        false
      );
      break;

    case "turn.rejected":
      addSpeech(p.round, seatLabel(p.seat), "证据不足：" + (p.reason || ""), true);
      break;

    case "decision.made": {
      const s = councilRounds.get(p.round);
      if (s) s.adopted = p.adopted || "";
      break;
    }

    case "artifact.changed": {
      const s = councilRounds.get(p.round);
      if (s) s.files = p.files || [];
      break;
    }

    case "progress.scored": {
      const s = councilRounds.get(p.round);
      if (s) {
        s.delta = p.delta || 0;
        s.reason = p.reason || "";
      }
      renderVerdict(p.round);
      break;
    }

    case "circuit.tripped":
      $("#councilMeta").textContent = "已熔断：" + (p.reason || "");
      break;

    case "council.result":
      clearSeatHighlight();
      $("#councilMeta").textContent = p.achieved
        ? "达成 · " + p.rounds + " 轮 · " + (p.tokens || 0).toLocaleString() + " tokens"
        : "未达成（" + p.stopped + "）";
      councilNote(
        p.achieved ? "完成，报告在 " + p.report : "停在 " + p.stopped + "，报告在 " + p.report,
        p.achieved ? "var(--ok)" : "var(--muted)"
      );
      if (p.minutes) {
        const details = document.createElement("details");
        details.className = "council-minutes";
        const title = document.createElement("summary");
        title.textContent = "查看完整会议纪要";
        const report = document.createElement("pre");
        report.textContent = p.minutes;
        details.append(title, report);
        $("#councilLog").appendChild(details);
      }
      break;

    case "error":
      $("#councilMeta").textContent = "出错";
      councilNote(p.message || "出错了", "#e3a1a1");
      break;

    case "done":
      councilBusy = false;
      renderSeatPicker();
      $("#councilStart").disabled = false;
      $("#councilStart").textContent = "开会";
      break;
  }
}

async function startCouncil() {
  const objective = $("#councilObjective").value.trim();
  if (!objective || councilBusy) return;

  councilBusy = true;
  renderSeatPicker();
  councilRounds.clear();

  // only the log is cleared — wiping councilBody would delete the round table
  // itself, and every later append would hit a null node
  const log = $("#councilLog");
  if (log) log.innerHTML = "";
  const empty = $("#councilEmpty");
  if (empty) empty.style.display = "none";
  const hub = $("#tableQuestion");
  if (hub) hub.textContent = objective;
  clearSeatHighlight();

  $("#councilStart").disabled = true;
  $("#councilStart").textContent = "开会中";
  $("#councilMeta").textContent = "准备中";

  try {
    const response = await fetch("/api/council/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        objective,
        provider: providerSelect.value,
        participants: councilSeats,
        deliberation: true,
      }),
    });
    if (!response.ok) throw new Error("会议请求失败");
    const data = await response.json();

    const source = new EventSource("/api/stream/" + data.task_id);
    source.onmessage = (event) => {
      let parsed;
      try {
        parsed = JSON.parse(event.data);
      } catch (err) {
        return;
      }
      handleCouncil(parsed);
      if (parsed.type === "done") source.close();
    };
  } catch (err) {
    $("#councilMeta").textContent = "无法连接本地服务";
    councilBusy = false;
    renderSeatPicker();
    $("#councilStart").disabled = false;
    $("#councilStart").textContent = "开会";
  }
}

$("#councilStart").addEventListener("click", startCouncil);
$("#councilObjective").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) startCouncil();
});

document.body.dataset.mode = "chat";

/* ------------------------------------------------------------------ flow */

let flowBusy = false;
let flowList = null;
const flowNodeMap = new Map();

function ensureFlowList() {
  if (flowList && flowList.parentNode) return flowList;
  flowList = document.createElement("div");
  flowList.className = "node-list";
  $("#flowBody").appendChild(flowList);
  return flowList;
}

function ensureNode(id) {
  if (flowNodeMap.has(id)) return flowNodeMap.get(id);

  const list = ensureFlowList();
  const card = document.createElement("div");
  card.className = "node-card";

  const dot = document.createElement("div");
  dot.className = "node-dot";

  const name = document.createElement("div");
  name.className = "node-name";
  name.textContent = id;

  const stateText = document.createElement("div");
  stateText.className = "node-state";
  stateText.textContent = "等待";

  const reason = document.createElement("div");
  reason.className = "node-reason";

  card.appendChild(dot);
  card.appendChild(name);
  card.appendChild(stateText);
  card.appendChild(reason);
  list.appendChild(card);

  const entry = { card, stateText, reason };
  flowNodeMap.set(id, entry);
  return entry;
}

function setNode(id, state, text, reason) {
  const node = ensureNode(id);
  node.card.className = "node-card " + state;
  node.stateText.textContent = text;
  node.reason.textContent = reason || "";
}

function handleFlow(payload) {
  const p = payload.payload || {};

  switch (payload.type) {
    case "gate.requested":
      addGate(p, $("#flowBody"));
      break;

    case "gate.timeout":
      $("#flowMeta").textContent = "审批超时，已按拒绝处理";
      break;

    case "police.tripped":
      $("#flowMeta").textContent = "巡警拦截：" + (p.reason || p.guard || "");
      break;

    case "flow.started":
      $("#flowMeta").textContent = "运行中";
      break;

    case "node.started":
      setNode(p.node, "running", "执行中", "");
      break;

    case "node.passed":
      setNode(p.node, "passed", "通过", p.reason || "");
      break;

    case "node.failed":
      setNode(p.node, "failed", "第 " + p.attempt + "/" + p.limit + " 次未过", p.reason || "");
      break;

    case "node.escalated":
      setNode(p.node, "escalated", "超限转审", "转给 " + (p.escalated_to || "额外审查"));
      break;

    case "gate.opened":
      $("#flowMeta").textContent = "并行检查 " + (p.parallel || []).length + " 项";
      break;

    case "gate.closed":
      $("#flowMeta").textContent =
        "检查结果 " + p.passed + " 通过 / " + p.failed + " 未过";
      break;

    case "flow.result": {
      const names = { done: "完成", partial: "部分完成", failed: "失败" };
      $("#flowMeta").textContent =
        (names[p.status] || p.status) + " · " + (p.tokens || 0).toLocaleString() + " tokens";
      const note = document.createElement("div");
      note.className = "node-list";
      const box = document.createElement("div");
      box.className = "verdict";
      box.style.borderRadius = "9px";
      box.style.border = "1px solid var(--border-soft)";
      box.textContent = "报告：" + p.report;
      note.appendChild(box);
      $("#flowBody").appendChild(note);
      break;
    }

    case "error":
      $("#flowMeta").textContent = "出错";
      const note = document.createElement("div");
      note.className = "node-list";
      const box = document.createElement("div");
      box.className = "verdict";
      box.style.color = "#e3a1a1";
      box.textContent = p.message || "出错了";
      note.appendChild(box);
      $("#flowBody").appendChild(note);
      break;

    case "done":
      flowBusy = false;
      $("#flowStart").disabled = false;
      $("#flowStart").textContent = "开工";
      break;
  }
}

async function startFlow() {
  const objective = $("#flowObjective").value.trim();
  if (!objective || flowBusy) return;

  flowBusy = true;
  flowNodeMap.clear();
  flowList = null;
  $("#flowBody").innerHTML = "";
  $("#flowStart").disabled = true;
  $("#flowStart").textContent = "开工中";
  $("#flowMeta").textContent = "准备中";

  try {
    const response = await fetch("/api/flow/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ objective, provider: providerSelect.value }),
    });
    const data = await response.json();

    const source = new EventSource("/api/stream/" + data.task_id);
    source.onmessage = (event) => {
      let parsed;
      try {
        parsed = JSON.parse(event.data);
      } catch (err) {
        return;
      }
      handleFlow(parsed);
      if (parsed.type === "done") source.close();
    };
  } catch (err) {
    $("#flowMeta").textContent = "无法连接本地服务";
    flowBusy = false;
    $("#flowStart").disabled = false;
    $("#flowStart").textContent = "开工";
  }
}

$("#flowStart").addEventListener("click", startFlow);
$("#flowObjective").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) startFlow();
});

/* ------------------------------------------------------------------ roles */

const roleSelect = $("#role");
let roleCache = [];

async function loadRoles() {
  try {
    const roles = await fetch("/api/roles").then((r) => r.json());
    roleCache = roles;
    const current = roleSelect.value;
    roleSelect.innerHTML = "";
    roles.forEach((role) => {
      const option = document.createElement("option");
      option.value = role.id;
      option.textContent = role.name + (role.builtin ? "" : " · 自定义");
      roleSelect.appendChild(option);
    });
    if (current && roles.some((role) => role.id === current)) roleSelect.value = current;
  } catch (err) {
    /* the sidebar picker is optional */
  }
}

function elInput(id, placeholder) {
  const node = document.createElement("input");
  node.className = "model-input";
  node.id = id;
  node.placeholder = placeholder || "";
  return node;
}

function elArea(id, placeholder) {
  const node = document.createElement("textarea");
  node.className = "role-area";
  node.id = id;
  node.placeholder = placeholder || "";
  node.rows = 3;
  return node;
}

function buildRoleSection() {
  const wrap = document.createElement("div");
  wrap.className = "role-editor";
  wrap.id = "roleForm";

  const label = document.createElement("div");
  label.className = "section-label";
  label.textContent = "角色";
  wrap.appendChild(label);

  const picker = document.createElement("div");
  picker.className = "role-row";

  const pick = document.createElement("select");
  pick.id = "rolePick";
  roleCache.forEach((role) => {
    const option = document.createElement("option");
    option.value = role.id;
    option.textContent = role.name;
    if (role.id === roleSelect.value) option.selected = true;
    pick.appendChild(option);
  });
  pick.addEventListener("change", () => {
    const found = roleCache.find((role) => role.id === pick.value);
    fillRoleForm(found || null);
  });

  const addBtn = document.createElement("button");
  addBtn.className = "btn";
  addBtn.textContent = "新建";
  addBtn.addEventListener("click", () => fillRoleForm(null));

  picker.appendChild(pick);
  picker.appendChild(addBtn);
  wrap.appendChild(picker);

  const nameInput = elInput("roleName", "名称");
  const personaInput = elArea("rolePersona", "人格与职责，决定它怎么说话、怎么取舍");
  const contractInput = elInput("roleContract", "输出要求（可空）");

  const toolsBox = document.createElement("div");
  toolsBox.className = "tool-checks";
  ["read_file", "list_dir", "write_file", "run_shell"].forEach((tool) => {
    const lab = document.createElement("label");
    lab.className = "tool-check";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = tool;
    cb.dataset.tool = tool;
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode(tool));
    toolsBox.appendChild(lab);
  });

  wrap.appendChild(fieldRow("名称", nameInput));
  wrap.appendChild(fieldRow("人格", personaInput));
  wrap.appendChild(fieldRow("工具", toolsBox));
  wrap.appendChild(fieldRow("输出要求", contractInput));

  const actions = document.createElement("div");
  actions.className = "role-actions";

  const delBtn = document.createElement("button");
  delBtn.className = "btn";
  delBtn.textContent = "删除";
  delBtn.addEventListener("click", deleteRole);

  const tryBtn = document.createElement("button");
  tryBtn.className = "btn";
  tryBtn.textContent = "试聊";
  tryBtn.addEventListener("click", async () => {
    // an unsaved draft is saved first, otherwise there is nothing to switch to
    let id = $("#roleForm").dataset.id;
    if (!id) {
      await saveRole();
      id = $("#roleForm").dataset.id;
    }
    if (!id) return;
    closeSettings();
    switchMode("chat");
    roleSelect.value = id;
    input.focus();
  });

  const saveBtn = document.createElement("button");
  saveBtn.className = "btn primary";
  saveBtn.textContent = "保存角色";
  saveBtn.addEventListener("click", saveRole);

  actions.appendChild(delBtn);
  actions.appendChild(tryBtn);
  actions.appendChild(saveBtn);
  wrap.appendChild(actions);

  const note = document.createElement("div");
  note.className = "role-note";
  note.id = "roleNote";
  wrap.appendChild(note);

  return wrap;
}

function fillRoleForm(role) {
  const form = $("#roleForm");
  if (!form) return;

  form.dataset.id = role ? role.id : "";
  $("#roleName").value = role ? role.name : "新角色";
  $("#rolePersona").value = role ? role.persona : "";
  $("#roleContract").value = role ? role.output_contract || "" : "";

  const tools = role ? role.tools || [] : ["read_file"];
  document.querySelectorAll("[data-tool]").forEach((cb) => {
    cb.checked = tools.includes(cb.dataset.tool);
  });

  $("#roleNote").textContent = role
    ? (role.builtin ? "内置角色，保存后会生成你自己的副本" : "版本 v" + role.version)
    : "填好后点保存即创建";
}

async function saveRole() {
  const form = $("#roleForm");
  const id = form.dataset.id;
  const payload = {
    name: $("#roleName").value.trim(),
    persona: $("#rolePersona").value.trim(),
    output_contract: $("#roleContract").value.trim(),
    tools: Array.from(document.querySelectorAll("[data-tool]:checked")).map(
      (cb) => cb.dataset.tool
    ),
  };

  if (!payload.name || !payload.persona) {
    $("#roleNote").textContent = "名称和人格不能为空";
    return;
  }

  try {
    const response = await fetch(id ? "/api/roles/" + id : "/api/roles", {
      method: id ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error("save failed");
    const saved = await response.json();
    $("#roleForm").dataset.id = saved.id;
    await loadRoles();
    roleSelect.value = saved.id;
    $("#rolePick").value = saved.id;
    fillRoleForm(saved);
    $("#roleNote").textContent = "已保存，当前对话将使用这个角色";
    return saved;
  } catch (err) {
    $("#roleNote").textContent = "保存失败";
  }
}

async function deleteRole() {
  const form = $("#roleForm");
  const id = form.dataset.id;
  if (!id) {
    $("#roleNote").textContent = "新角色还没保存，无需删除";
    return;
  }
  try {
    await fetch("/api/roles/" + id, { method: "DELETE" });
    await loadRoles();
    const first = roleCache[0];
    if (first) {
      roleSelect.value = first.id;
      fillRoleForm(first);
    }
    $("#roleNote").textContent = "已删除（内置角色会恢复原样）";
  } catch (err) {
    $("#roleNote").textContent = "删除失败";
  }
}

loadRoles().then(() => {
  const first = roleCache.find((role) => role.id === "general") || roleCache[0];
  if (first && !roleSelect.value) roleSelect.value = first.id;
});

/* ------------------------------------------------- round table controller */

function ensureCouncilSeats() {
  if (!roleCache.length) {
    loadRoles().then(() => ensureCouncilSeats());
    return;
  }
  if (!councilSeats.length) {
    const preferred = ["architect", "implementer", "reviewer"];
    councilSeats = roleCache.filter((r) => preferred.includes(r.id)).map((r) => r.id);
    if (councilSeats.length < 2) councilSeats = roleCache.slice(0, 3).map((r) => r.id);
  }
  renderSeatPicker();
  renderTable();
}

function renderSeatPicker() {
  const host = $("#seatPicker");
  if (!host) return;
  host.innerHTML = "";

  roleCache.forEach((role) => {
    const on = councilSeats.includes(role.id);
    const chip = document.createElement("button");
    chip.className = "pick" + (on ? " on" : "");
    chip.textContent = role.name;
    chip.disabled = councilBusy;
    chip.setAttribute("aria-pressed", String(on));

    chip.addEventListener("click", () => {
      if (on) {
        if (councilSeats.length <= 2) {
          $("#councilMeta").textContent = "至少要两个人才能开会";
          return;
        }
        councilSeats = councilSeats.filter((id) => id !== role.id);
      } else {
        if (councilSeats.length >= 5) {
          $("#councilMeta").textContent = "最多五个人";
          return;
        }
        councilSeats.push(role.id);
      }
      renderSeatPicker();
      renderTable();
    });

    host.appendChild(chip);
  });
}

function renderTable() {
  const table = $("#roundTable");
  if (!table) return;

  Array.from(table.querySelectorAll(".seat")).forEach((node) => node.remove());
  councilSeatEls.clear();

  const seats = roleCache.filter((role) => councilSeats.includes(role.id));
  const count = seats.length || 1;
  const radiusPct = 37;

  seats.forEach((role, index) => {
    const angle = (-90 + (360 / count) * index) * (Math.PI / 180);

    const seat = document.createElement("div");
    seat.className = "seat";
    seat.style.left = 50 + radiusPct * Math.cos(angle) + "%";
    seat.style.top = 50 + radiusPct * Math.sin(angle) + "%";

    const avatar = document.createElement("div");
    avatar.className = "seat-avatar";
    avatar.textContent = role.name.slice(0, 1);

    const name = document.createElement("div");
    name.className = "seat-caption";
    name.textContent = role.name;

    seat.appendChild(avatar);
    seat.appendChild(name);
    table.appendChild(seat);
    councilSeatEls.set(role.id, seat);
  });
}

function highlightSeat(seatId, seatName) {
  let matched = false;
  councilSeatEls.forEach((el, id) => {
    const caption = el.querySelector(".seat-caption");
    const on = id === seatId || (!matched && caption && caption.textContent === seatName);
    if (on) matched = true;
    el.classList.toggle("active", on);
  });
}

function clearSeatHighlight() {
  councilSeatEls.forEach((el) => el.classList.remove("active"));
}
