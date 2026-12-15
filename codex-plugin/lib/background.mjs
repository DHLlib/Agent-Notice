// 在 Codex 的 hook 之外启动后台进程。
//
// Codex 在 Windows 上把 hook 及其后代放进同一个 job：hook 里直接 spawn 的 daemon /
// 配置页服务虽然 detach 了，仍会被 Codex 等到超时并随 job 一起杀掉。
// 所以 Windows 上改为写一个临时 .cmd 包装脚本，再用 WMI 的 Win32_Process.Create 启动：
// WMI 创建的进程不属于 hook 的 job，能活过 hook 结束。
//
// hook 的环境不会传给 WMI 创建的新进程，因此 .cmd 必须显式带 shared 配置路径、
// 用户 profile、PATH 等环境。为了不把 AGENT_NOTICE_TOKEN 留在持久文件里：
// - wrapper 使用随机临时文件名，并在 start 启动 node 后立即删除；
// - 只把 wrapper 路径交给 WMI/PowerShell 命令行，不把 token 放进命令行或 ps1。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'

function quoteArg(part) {
  return `"${String(part).replace(/"/g, '""')}"`
}

function batchValue(value) {
  return String(value).replace(/"/g, '').replace(/%/g, '%%').replace(/[\r\n]/g, ' ')
}

export function launchBackground({
  name,
  scriptPath,
  args = [],
  env = {},
  directory,
  platform = process.platform,
  nodePath = process.execPath,
  spawnImpl = spawn,
  spawnSyncImpl = spawnSync,
  processEnv = process.env,
}) {
  if (platform !== 'win32') {
    const child = spawnImpl(nodePath, [scriptPath, ...args], {
      cwd: directory,
      detached: true,
      stdio: 'ignore',
      env: { ...processEnv, ...env },
    })
    child.unref?.()
    return child.pid || 0
  }

  fs.mkdirSync(directory, { recursive: true })
  const safeName = String(name || path.basename(scriptPath, '.mjs')).replace(/[^a-zA-Z0-9_-]/g, '_')
  // 清理旧版本固定名称 wrapper（旧版本可能包含 AGENT_NOTICE_TOKEN）。
  try { fs.rmSync(path.join(directory, `${safeName}.cmd`), { force: true }) } catch {}
  const wrapper = path.join(directory, `${safeName}.${crypto.randomBytes(4).toString('hex')}.tmp.cmd`)
  const lines = [
    '@echo off',
    `cd /d "${directory.replace(/"/g, '')}"`,
    ...Object.entries(env)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => `set "${key}=${batchValue(value)}"`),
    `start "" /b ${[nodePath, scriptPath, ...args].map(quoteArg).join(' ')}`,
  ]
  fs.writeFileSync(wrapper, `${lines.join('\r\n')}\r\n`, { encoding: 'utf8', mode: 0o600 })

  let commandLine = `cmd.exe /d /s /c ""${wrapper}""`
  const escapedCommand = commandLine.replace(/'/g, "''")
  const escapedWrapper = wrapper.replace(/'/g, "''")
  // 启动 cmd 后等待它退出（start /b 让 node 继续运行），随后删除临时 wrapper。
  const script = [
    '$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }',
    `$winner = $null; try { $winner = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${escapedCommand}'; ProcessStartupInformation = $startup } } catch {}`,
    `if ($winner -and $winner.ReturnValue -eq 0) { try { Wait-Process -Id $winner.ProcessId -Timeout 5 -ErrorAction SilentlyContinue } catch {}; Start-Sleep -Milliseconds 120; Remove-Item -LiteralPath '${escapedWrapper}' -Force -ErrorAction SilentlyContinue; Write-Output $winner.ProcessId } else { Remove-Item -LiteralPath '${escapedWrapper}' -Force -ErrorAction SilentlyContinue; Write-Output 0 }`,
  ].join('; ')
  let pid = 0
  try {
    const result = spawnSyncImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    })
    if (!result?.error) {
      const parsed = Number(String(result?.stdout || '').trim().split(/\r?\n/).pop())
      if (Number.isFinite(parsed)) pid = parsed
    }
  } finally {
    // 无论 PowerShell/WMI 是否成功，绝不让包含 token 的临时 wrapper 留在磁盘上。
    try { fs.rmSync(wrapper, { force: true }) } catch {}
  }
  return pid
}
