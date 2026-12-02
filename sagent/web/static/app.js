const $ = (sel) => document.querySelector(sel);

const thread = $("#thread");
const emptyState = $("#empty");
const input = $("#input");
const sendBtn = $("#send");
const providerSelect = $("#provider");
const statusEl = $("#status");
const metricsEl = $("#metrics");

let busy = false;
let source = null;
let pendingTools = [];
let typingEl = null;
let totals = { tokens: 0, tools: 0, turns: 0 };

const initialEmptyHTML = emptyState ? emptyState.outerHTML : "";

/* ------------------------------------------------------------------ utils */

function hideEmpty() {
  if (emptyState && emptyState.parentNode) emptyState.remove();
}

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
  if (totals.tools) parts.push(`${totals.tools} 次工具调用`);
  if (totals.turns) parts.push(`${totals.turns} 轮`);
  metricsEl.textContent = parts.join(" · ");
}

function autoGrow() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 180) + "px";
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
  avatar.style.color = "#e26565";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.style.color = "#e8a5a5";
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
  typingEl.innerHTML =
    '<div class="avatar">S</div><div class="bubble"><div class="dots"><i></i><i></i><i></i></div></div>';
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
  const short = value.length > 70 ? value.slice(0, 70) + "…" : value;
  return `${keys[0]}=${short}`;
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

  const duration = payload.duration_ms ? `${payload.duration_ms} ms` : ok ? "完成" : "失败";
  entry.stateEl.textContent = duration;

  const label = document.createElement("div");
  label.className = "tool-label";
  label.textContent = ok ? "输出" : "错误";
  const pre = document.createElement("pre");
  pre.style.color = ok ? "#9aa3b2" : "#e08b8b";
  pre.textContent = ok
    ? payload.output_preview || "(无输出)"
    : payload.error || "未知错误";
  entry.body.appendChild(label);
  entry.body.appendChild(pre);

  if (!ok) entry.card.classList.add("open");
}

/* ---------------------------------------------------------------- approval */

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
  cmd.textContent =
    payload.tool + "\n" + JSON.stringify(payload.args || {}, null, 2);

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
      /* the agent side will time out and deny */
    }
    const note = document.createElement("div");
    note.className = "gate-resolved " + (value ? "ok" : "no");
    note.textContent = value ? "已允许" : "已拒绝";
    actions.replaceWith(note);
  };

  allow.addEventListener("click", () => resolve(true));
  deny.addEventListener("click", () => resolve(false));
}

/* ------------------------------------------------------------------ stream */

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
        finishToolCard(pendingTools[index].entry, payload.type === "tool.completed", payload.payload);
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
        p.stopped === "completed" ? "" : `停止原因：${p.stopped}`,
      ]
        .filter(Boolean)
        .join(" · ");
      addAssistant(p.output, meta);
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

  hideEmpty();
  addUser(text);
  input.value = "";
  autoGrow();
  setBusy(true);
  showTyping();

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text, provider: providerSelect.value }),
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
    addError("无法连接本地服务，确认 sagent serve 还在运行。");
    setBusy(false);
  }
}

/* ------------------------------------------------------------------ events */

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
  thread.innerHTML = initialEmptyHTML;
  pendingTools = [];
  typingEl = null;
  totals = { tokens: 0, tools: 0, turns: 0 };
  updateMetrics();
  setBusy(false);
  metricsEl.textContent = "";
  input.value = "";
  autoGrow();
  input.focus();
});

updateMetrics();
input.focus();
