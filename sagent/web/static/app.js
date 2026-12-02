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

function addGate(payload) {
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
  thread.appendChild(wrap);
  scrollDown();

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
}

async function openSettings() {
  try {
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
