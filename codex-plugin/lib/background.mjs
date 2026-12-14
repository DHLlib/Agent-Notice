// 在 Codex 的 hook 之外启动后台进程。
//
// Codex 在 Windows 上把 hook 及其后代放进同一个 job：hook 里直接 spawn 的 daemon /
// 配置页服务虽然 detach 了，仍会被 Codex 等到超时并随 job 一起杀掉
// （表现为 `hook: SessionStart Failed`，耗时约等于 hook timeout）。
// 所以 Windows 上改为写一个 .cmd 包装脚本，再用 WMI 的 Win32_Process.Create 启动：
// WMI 创建的进程不属于 hook 的 job，能活过 hook 结束。POSIX 仍然用 detached spawn。
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

export function launchBackground({ name, scriptPath, args = [], env = {}, directory }) {
  if (process.platform !== 'win32') {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: directory,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, ...env },
    })
    child.unref()
    return child.pid || 0
  }

  fs.mkdirSync(directory, { recursive: true })
  const safeName = String(name || path.basename(scriptPath, '.mjs')).replace(/[^a-zA-Z0-9_-]/g, '_')
  const wrapper = path.join(directory, `${safeName}.cmd`)
  const lines = [
    '@echo off',
    `cd /d "${directory}"`,
    ...Object.entries(env)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => `set "${key}=${String(value).replace(/"/g, '')}"`),
    [process.execPath, scriptPath, ...args].map((part) => `"${part}"`).join(' '),
  ]
  fs.writeFileSync(wrapper, `${lines.join('\r\n')}\r\n`, 'utf8')

  // 双引号包住命令：cmd /c 对含空格路径的正确形式。
  const commandLine = `cmd.exe /d /s /c ""${wrapper}""`
  // ShowWindow=0：WMI 默认会弹出一个可见的 cmd 窗口，这里让后台进程不带界面。
  const script = [
    '$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }',
    `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${commandLine.replace(/'/g, "''")}'; ProcessStartupInformation = $startup } | Select-Object -ExpandProperty ProcessId`,
  ].join('; ')
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  })
  if (result.error) return 0
  const pid = Number(String(result.stdout || '').trim().split(/\r?\n/).pop())
  return Number.isFinite(pid) ? pid : 0
}
