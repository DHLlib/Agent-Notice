#!/usr/bin/env node
// packages/shared/build.mjs
//
// 把唯一的设置页源（src/web）按各宿主配置生成为可直接分发的静态文件。
// 六个宿主都是「复制安装」，所以产物必须随包提交；CI 用 --check 校验产物是最新的。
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
      backend: true,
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
      backend: true,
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
      backend: true,
      deviceStatus: false,
    },
  },
  {
    // OpenClaw 通过 Gateway 路由提供页面，同样需要一份随包分发的静态资源。
    dir: 'openclaw-plugin/web',
    host: {
      label: 'OpenClaw',
      title: 'AI Passport · OpenClaw 配网',
      eyebrow: 'AI PASSPORT / OPENCLAW',
      lede: '用 USB-C 数据线连接设备，在浏览器里完成配网。Wi‑Fi 密码只在本页和 USB 串口之间传递，不经过 OpenClaw 或模型。',
      notifyTitle: '来自 OpenClaw 的测试',
      flasher: false,
      backend: true,
      deviceStatus: true,
    },
  },
  {
    dir: 'codex-plugin/setup-page',
    host: {
      label: 'Codex',
      title: 'AI Passport · Codex 配网',
      eyebrow: 'AI PASSPORT / CODEX',
      lede: '用 USB-C 数据线连接设备，在浏览器里完成配网。Wi‑Fi 密码只在本页和 USB 串口之间传递，不经过 Codex 或模型。',
      notifyTitle: '来自 Codex 的测试',
      flasher: false,
      backend: true,
      deviceStatus: true,
    },
  },
  {
    // Hermes 用 Python 实现协议兼容的 setup-server，页面资源同样由这里生成。
    dir: 'hermes-plugin/setup-page',
    host: {
      label: 'Hermes',
      title: 'AI Passport · Hermes 配网',
      eyebrow: 'AI PASSPORT / HERMES',
      lede: '用 USB-C 数据线连接设备，在浏览器里完成配网。Wi‑Fi 密码只在本页和 USB 串口之间传递，不经过 Hermes 或模型。',
      notifyTitle: '来自 Hermes 的测试',
      flasher: false,
      backend: true,
      deviceStatus: true,
    },
  },
  {
    // 独立刷机页：没有插件后端，所以不显示设备地址卡片与插件状态，只留刷机入口。
    dir: 'setup',
    host: {
      label: 'AI Passport',
      title: 'AI Passport · 配网',
      eyebrow: 'AI PASSPORT / SETUP',
      notifyTitle: '来自 AI Passport 的测试',
      flasher: true,
      flasherUrl: 'flasher/',
      assetBase: '',
      backend: false,
      deviceStatus: false,
      deviceCard: false,
      pluginHealth: false,
      backLink: false,
    },
  },
]

const ASSETS = ['index.html', 'app.js', 'style.css']
const checkOnly = process.argv.includes('--check')

// 共享源码按目录原样复制到各插件。三个宿主都是「复制安装」，
// 所以插件包内必须自带这些模块；不做打包，保持相对 import 即可。
const SHARED_TARGETS = ['dsh-plugin/shared', 'kimi-code-plugin/shared', 'claude-code-plugin/shared', 'openclaw-plugin/shared', 'codex-plugin/shared']
const SHARED_SOURCES = fs.readdirSync(path.join(here, 'src')).filter((name) => name.endsWith('.mjs'))

function render(asset, host) {
  const raw = fs.readFileSync(path.join(sourceDir, asset), 'utf8')
  if (asset !== 'index.html') return raw
  let out = raw.replace('__HOST_CONFIG__', JSON.stringify(host))
  // 插件后端都挂在 /passport 下；独立刷机页要能放在任意静态路径（GitHub Pages、
  // 对象存储的子目录），所以给它相对路径。
  const base = host.assetBase ?? '/passport/'
  out = out.replaceAll('/passport/app.js', `${base}app.js`).replaceAll('/passport/style.css', `${base}style.css`)
  return out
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

for (const sharedDir of SHARED_TARGETS) {
  const targetDir = path.join(repoRoot, sharedDir)
  for (const name of SHARED_SOURCES) {
    const target = path.join(targetDir, name)
    const next = fs.readFileSync(path.join(here, 'src', name), 'utf8')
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

// 刷机页必须随 DSH 插件一起分发：插件被复制安装到 profile 的 node_modules 后，
// 就读不到仓库根目录的 setup/flasher 了。这里把整个目录原样镜像过去。
const FLASHER_SOURCE = path.join(repoRoot, 'setup', 'flasher')
const FLASHER_TARGET = path.join(repoRoot, 'dsh-plugin', 'flasher')

function listFiles(dir, prefix = '') {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...listFiles(path.join(dir, entry.name), relative))
    else files.push(relative)
  }
  return files.sort()
}

function syncFlasher() {
  const source = listFiles(FLASHER_SOURCE)
  const target = fs.existsSync(FLASHER_TARGET) ? listFiles(FLASHER_TARGET) : []
  const sameSet = source.length === target.length && source.every((name, index) => name === target[index])
  const upToDate =
    sameSet &&
    source.every((name) =>
      fs.readFileSync(path.join(FLASHER_SOURCE, name)).equals(fs.readFileSync(path.join(FLASHER_TARGET, name))),
    )
  if (upToDate) return

  if (checkOnly) {
    console.error(`stale: ${path.relative(repoRoot, FLASHER_TARGET)} (${source.length} files)`)
    stale += 1
    return
  }

  // 先清空再复制：源目录里删掉的文件不能在产物里留下来。
  fs.rmSync(FLASHER_TARGET, { recursive: true, force: true })
  for (const name of source) {
    const destination = path.join(FLASHER_TARGET, name)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.copyFileSync(path.join(FLASHER_SOURCE, name), destination)
  }
  console.log(`mirrored setup/flasher -> dsh-plugin/flasher (${source.length} files)`)
}

syncFlasher()

if (checkOnly) {
  if (stale) {
    console.error(`\n${stale} generated file(s) are out of date. Run: node packages/shared/build.mjs`)
    process.exit(1)
  }
  console.log('generated setup pages are up to date')
}
