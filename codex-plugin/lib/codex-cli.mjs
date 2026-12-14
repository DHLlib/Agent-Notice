import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

// ChatGPT 桌面版把 codex 可执行文件放在 LocalAppData 下；CLI 用户可能把它放进 PATH。
export function findCodexBinary() {
  const candidates = []
  if (process.env.CODEX_BIN) candidates.push(process.env.CODEX_BIN)
  if (process.platform === 'win32') {
    const base = path.join(os.homedir(), 'AppData', 'Local', 'OpenAI', 'Codex', 'bin')
    if (fs.existsSync(base)) {
      for (const dir of fs.readdirSync(base)) candidates.push(path.join(base, dir, 'codex.exe'))
    }
    const where = spawnSync('where', ['codex'], { encoding: 'utf8', windowsHide: true })
    for (const line of (where.stdout || '').split(/\r?\n/)) {
      if (line.trim()) candidates.push(line.trim())
    }
  } else {
    const which = spawnSync('which', ['codex'], { encoding: 'utf8' })
    for (const line of (which.stdout || '').split(/\r?\n/)) {
      if (line.trim()) candidates.push(line.trim())
    }
  }
  return candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isFile()
    } catch {
      return false
    }
  })
}

export function runCodex(binary, args, { allowFail = false, env = process.env } = {}) {
  const result = spawnSync(binary, args, { encoding: 'utf8', windowsHide: true, timeout: 120000, env })
  if (result.error) throw result.error
  if (result.status !== 0 && !allowFail) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim()
    throw new Error(`codex ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`)
  }
  return result
}
