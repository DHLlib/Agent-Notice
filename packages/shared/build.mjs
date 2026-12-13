#!/usr/bin/env node
// packages/shared/build.mjs
//
// 把唯一的设置页源（src/web）按各宿主配置生成为可直接分发的静态文件。
// 三个宿主都是「复制安装」，所以产物必须随包提交；CI 用 --check 校验产物是最新的。
//
//   node build.mjs           写入各宿主
//   node build.mjs --check   只校验，不一致则退出码 1
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const sourceDir = path.join(here, 'src', 'web')

const HOSTS = [
  {
    dir: 'dsh-plugin/web',
    host: {
      label: 'DSH',
      title: 'AI Passport · 配网',
      eyebrow: 'AI PASSPORT / SETUP',
      notifyTitle: '来自 DSH 的测试',
      flasher: true,
      deviceStatus: false,
    },
  },
  {
    dir: 'kimi-code-plugin/setup-page',
    host: {
      label: 'Kimi Code',
      title: 'AI Passport · Kimi Code 配网',
      eyebrow: 'AI PASSPORT / KIMI CODE',
      lede: '用 USB-C 数据线连接设备，在浏览器里完成配网。Wi‑Fi 密码只在本页和 USB 串口之间传递，不经过 Kimi Code 或模型。',
      notifyTitle: '来自 Kimi Code 的测试',
      flasher: false,
      deviceStatus: true,
    },
  },
  {
    dir: 'claude-code-plugin/setup-page',
    host: {
      label: 'Claude Code',
      title: 'AI Passport · Claude Code 配网',
      eyebrow: 'AI PASSPORT / CLAUDE CODE',
      lede: '用 USB-C 数据线连接设备，在浏览器里完成配网。Wi‑Fi 密码只在本页和 USB 串口之间传递，不经过 Claude Code 或模型。',
      notifyTitle: '来自 Claude Code 的测试',
      flasher: false,
      deviceStatus: false,
    },
  },
]

const ASSETS = ['index.html', 'app.js', 'style.css']
const checkOnly = process.argv.includes('--check')

function render(asset, host) {
  const raw = fs.readFileSync(path.join(sourceDir, asset), 'utf8')
  if (asset !== 'index.html') return raw
  return raw.replace('__HOST_CONFIG__', JSON.stringify(host))
}

let stale = 0
for (const { dir, host } of HOSTS) {
  const targetDir = path.join(repoRoot, dir)
  for (const asset of ASSETS) {
    const target = path.join(targetDir, asset)
    const next = render(asset, host)
    const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null
    if (current === next) continue
    if (checkOnly) {
      console.error(`stale: ${path.relative(repoRoot, target)}`)
      stale += 1
      continue
    }
    fs.mkdirSync(targetDir, { recursive: true })
    fs.writeFileSync(target, next, 'utf8')
    console.log(`wrote ${path.relative(repoRoot, target)}`)
  }
}

if (checkOnly) {
  if (stale) {
    console.error(`\n${stale} generated file(s) are out of date. Run: node packages/shared/build.mjs`)
    process.exit(1)
  }
  console.log('generated setup pages are up to date')
}
