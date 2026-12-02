// Sagent desktop shell.
// Starts the local Python backend, then hosts the UI in a frameless window.

const { app, BrowserWindow, ipcMain, shell } = require("electron");
const path = require("path");
const http = require("http");
const fs = require("fs");
const os = require("os");
const { spawn } = require("child_process");

const PORT = Number(process.env.SAGENT_PORT || 8765);
const ROOT = path.resolve(__dirname, "..");

let win = null;
let backend = null;

function ping() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port: PORT, path: "/api/health", timeout: 900 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitReady(timeoutMs = 45000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await ping()) return true;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return false;
}

function startBackend() {
  // packaged build ships its own backend; dev mode falls back to `uv run`
  const packagedExe = path.join(process.resourcesPath, "backend", "sagent-server.exe");
  const usePackaged = app.isPackaged && fs.existsSync(packagedExe);

  const command = usePackaged ? packagedExe : "uv";
  const args = usePackaged
    ? []
    : ["run", "sagent", "serve", "--no-open", "--port", String(PORT)];
  const cwd = usePackaged ? os.homedir() : ROOT;

  backend = spawn(command, args, {
    cwd,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, SAGENT_PORT: String(PORT), ELECTRON_RUN_AS_NODE: "" },
  });

  backend.stdout.on("data", (chunk) => process.stdout.write(String(chunk)));
  backend.stderr.on("data", (chunk) => process.stderr.write(String(chunk)));
  backend.on("error", (err) => console.error("backend failed to start:", err.message));
  backend.on("exit", (code) => {
    backend = null;
    if (code && code !== 0) console.error(`backend exited with ${code}`);
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1220,
    height: 820,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: "#0c0e12",
    frame: false,
    show: false,
    title: "Sagent",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  win.loadURL(`http://127.0.0.1:${PORT}`);
  win.once("ready-to-show", () => win.show());

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  win.on("closed", () => {
    win = null;
  });
}

function showStartupError(detail) {
  const html = `
    <html><body style="margin:0;background:#0c0e12;color:#e8eaf0;
      font-family:system-ui,'Microsoft YaHei';display:grid;place-items:center;height:100vh">
      <div style="max-width:520px;padding:32px;text-align:center">
        <div style="font-size:18px;font-weight:600;margin-bottom:12px">后端没有启动</div>
        <div style="color:#8b93a1;font-size:13px;line-height:1.7">${detail}</div>
        <div style="margin-top:18px;color:#626a78;font-size:12px">
          在项目目录运行 <code>uv run sagent serve</code> 看具体报错
        </div>
      </div>
    </body></html>`;
  win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
  win.show();
}

app.whenReady().then(async () => {
  createWindow();

  // reuse a backend that is already running; only spawn one if needed
  const already = await ping();
  if (!already) startBackend();

  const ok = await waitReady();
  if (!ok) {
    showStartupError("等待 45 秒仍未连上本地服务，可能是依赖未安装或端口被占用。");
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

ipcMain.on("window:minimize", () => win && win.minimize());
ipcMain.on("window:maximize", () => {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.on("window:close", () => win && win.close());

app.on("window-all-closed", () => {
  if (backend) backend.kill();
  app.quit();
});

app.on("before-quit", () => {
  if (backend) backend.kill();
});
