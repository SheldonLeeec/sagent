import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 原生文件夹选择框。
 *
 * 网页本身拿不到绝对路径：`<input webkitdirectory>` 只能拿到相对文件名，
 * File System Access API 给的句柄也没法交给本机服务当目录用。
 * 但服务就跑在同一台机器上，所以让服务弹系统对话框，把绝对路径带回来 ——
 * 这是唯一一条在浏览器里也成立的路。
 *
 * 结果不读 stdout：中文路径经过控制台编码会变成乱码，写临时文件再按 UTF-8 读，
 * 干净且跨语言环境一致。
 */

/** 只有 Windows 有这条实现；mac/linux 走手动输入，不假装支持 */
export function pickerSupported(platform: string = process.platform): boolean {
  return platform === 'win32'
}

const SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择工作区目录'
$dialog.ShowNewFolderButton = $true
$initial = $env:SAGENT_INITIAL
if ($initial -and (Test-Path -LiteralPath $initial -PathType Container)) {
  $dialog.SelectedPath = $initial
}
$result = $dialog.ShowDialog()
if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($env:SAGENT_OUT, $dialog.SelectedPath, $utf8)
}
`

/* 同一时间只开一个框：连点两次会叠出两个窗口，用户不知道哪个算数 */
let busy = false
/* 记住当前那个进程：用户看不到窗口时，得能把这一次取消掉，否则一直占着 busy */
let current: ReturnType<typeof spawn> | null = null

/** 取消正在等待的选择框；没有就返回 false */
export function cancelPick(): boolean {
  if (!current) return false
  current.kill()
  current = null
  return true
}

/** 跑一次选择框；抽成参数是为了测试能替换掉它（否则单测会真的弹窗） */
export type DialogRunner = (env: Record<string, string>, timeoutMs: number) => Promise<number>

/**
 * pwsh 7 的 FolderBrowserDialog 走新版资源管理器样式；
 * Windows 自带的 5.1 只有老式树形框。优先新样式，找不到再退回去。
 */
const SHELLS = ['pwsh.exe', 'powershell.exe']

function runShell(exe: string, env: Record<string, string>, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      exe,
      ['-NoProfile', '-STA', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', SCRIPT],
      { windowsHide: true, env: { ...process.env, ...env } },
    )
    current = child
    child.on('exit', () => {
      if (current === child) current = null
    })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('选择框开着太久了（超过 3 分钟），已关闭'))
    }, timeoutMs)

    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve(code ?? 1)
    })
  })
}

export const runPowerShell: DialogRunner = async (env, timeoutMs) => {
  let missing: unknown
  for (const exe of SHELLS) {
    try {
      return await runShell(exe, env, timeoutMs)
    } catch (error) {
      /* 只有「这个 shell 根本没装」才换下一个。
         跑起来后失败绝不能重试：那会在用户已经看到一个框的情况下再弹一个。 */
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
      missing = error
    }
  }
  throw missing instanceof Error ? missing : new Error('找不到可用的 PowerShell')
}

/**
 * 打开选择框，返回绝对路径；用户取消返回 null。
 *
 * 阻塞到用户点确定或取消 —— 调用方要知道这是「一次可能几十秒的等待」，
 * 界面上得给个「等待选择…」的状态，不能看起来像卡死。
 */
export async function pickDirectory(initial?: string, runner: DialogRunner = runPowerShell): Promise<string | null> {
  if (!pickerSupported()) throw new Error('unsupported')
  if (busy) throw new Error('busy')

  busy = true
  const dir = await mkdtemp(join(tmpdir(), 'sagent-pick-'))
  const out = join(dir, 'chosen.txt')
  try {
    const code = await runner({ SAGENT_INITIAL: initial ?? '', SAGENT_OUT: out }, 3 * 60 * 1000)
    if (code !== 0) throw new Error(`选择框没有正常启动（退出码 ${code}）`)
    const picked = await readFile(out, 'utf8').catch(() => '')
    return picked.trim() || null
  } finally {
    busy = false
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
