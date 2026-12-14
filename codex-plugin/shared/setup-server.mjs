// packages/shared/src/setup-server.mjs
//
// 设置页 HTTP 服务的唯一实现。各插件都是「复制安装」，所以这里做成工厂：
// 页面目录、配置存储、设备探活全部由宿主描述符传入，本文件不 import 任何宿主代码。
//
// 对外契约（页面 app.js 按这些路径写死，改动等于改协议）：
//   GET  /                     302 → /passport
//   GET  /passport[/]          setup-page/index.html
//   GET  /passport/app.js      setup-page/app.js
//   GET  /passport/style.css   setup-page/style.css
//   GET  /passport/api/health  插件是否加载、是否已配置
//   GET  /passport/api/device  仅宿主提供了 probeDevice 时才存在，否则落到 404
//   POST /passport/api/config  保存设备地址（写入宿主自己的配置存储）
//   POST /passport/api/clear   清除配置
//   POST /passport/api/close   3 秒后退出后台服务
// 所有响应都带 no-store；页面文件另外带 CSP 与 nosniff，避免本地页被缓存或嗅探。
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'

const DEFAULT_PORT = 8787
const MAX_BODY = 16 * 1024
const IDLE_TIMEOUT_MS = 30 * 60 * 1000
const LISTEN_RETRIES = 10
const DESCRIPTOR_NAME = 'setup-web.json'

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(JSON.stringify(body))
}

function contentType(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8'
  if (file.endsWith('.css')) return 'text/css; charset=utf-8'
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8'
  return 'application/octet-stream'
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      body += chunk
      if (body.length > MAX_BODY) {
        reject(new Error('body too large'))
        request.destroy()
      }
    })
    request.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}) } catch (error) { reject(error) }
    })
    request.on('error', reject)
  })
}

function openBrowser(url) {
  const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    spawn(command, args, { detached: true, stdio: 'ignore' }).unref()
  } catch {
    // 无图形环境时，打印出来的 URL 仍然可以手动打开。
  }
}

/**
 * 启动设置页服务。
 *
 * descriptor:
 *   version             /passport/api/health 里报告的版本号（各宿主既有值不同）
 *   pageRoot            静态页面目录，通常是 <plugin>/setup-page
 *   dataDir             描述符文件所在目录，与宿主的其他状态文件同处一处
 *   configPath          仅用于 config 接口回显，便于页面告诉用户写到了哪里
 *   loadConfig/saveConfig/clearConfig  宿主自己的配置存储（含环境变量优先级）
 *   normalizeDeviceUrl  设备地址归一化，与推送时用同一套规则
 *   probeDevice         可选：返回设备在线状态，没有就不提供 /passport/api/device
 *   defaultPort         被占用时的起始端口，默认 8787
 */
export function startSetupServer(descriptor) {
  const {
    version = '',
    pageRoot,
    dataDir,
    configPath = '',
    loadConfig,
    saveConfig,
    clearConfig,
    normalizeDeviceUrl,
    probeDevice,
    defaultPort = DEFAULT_PORT,
  } = descriptor ?? {}
  if (!pageRoot) throw new Error('setup server requires a page root')
  if (!dataDir) throw new Error('setup server requires a data directory')
  if (typeof loadConfig !== 'function' || typeof saveConfig !== 'function' || typeof clearConfig !== 'function') {
    throw new Error('setup server requires a config store')
  }
  if (typeof normalizeDeviceUrl !== 'function') {
    throw new Error('setup server requires a device URL normalizer')
  }

  const descriptorPath = path.join(dataDir, DESCRIPTOR_NAME)
  const openOnStart = process.argv.includes('--open') && process.env.AGENT_NOTICE_NO_OPEN !== '1'

  let lastActivity = Date.now()
  let shutdownTimer = null

  function touchActivity() {
    lastActivity = Date.now()
    if (shutdownTimer) {
      clearTimeout(shutdownTimer)
      shutdownTimer = null
    }
  }

  function scheduleShutdown(delayMs) {
    if (shutdownTimer) clearTimeout(shutdownTimer)
    shutdownTimer = setTimeout(() => {
      cleanupDescriptor()
      process.exit(0)
    }, delayMs)
  }

  // 描述符让 setup-open / 用户知道后台服务在哪个端口；只由写它的进程负责删除。
  function writeDescriptor(port) {
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(descriptorPath, JSON.stringify({
      pid: process.pid,
      url: `http://127.0.0.1:${port}/passport`,
      port,
      startedAt: new Date().toISOString(),
    }, null, 2))
  }

  function cleanupDescriptor() {
    try {
      const current = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'))
      if (Number(current.pid) === process.pid) fs.rmSync(descriptorPath, { force: true })
    } catch {}
  }

  function serveFile(response, file) {
    try {
      const data = fs.readFileSync(path.join(pageRoot, file))
      response.writeHead(200, {
        'Content-Type': contentType(file),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
      })
      response.end(data)
    } catch {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end('not found')
    }
  }

  async function handleApi(request, response, pathname) {
    if (pathname === '/passport/api/health' && request.method === 'GET') {
      const config = loadConfig()
      sendJson(response, 200, {
        ok: true,
        version,
        configured: Boolean(config),
        deviceUrl: config?.deviceUrl || '',
      })
      return true
    }

    // 设备探活是宿主能力：没有 probeDevice 的宿主不该凭空多出一个 200 响应。
    if (probeDevice && pathname === '/passport/api/device' && request.method === 'GET') {
      const result = await probeDevice(loadConfig())
      sendJson(response, 200, { ok: true, ...result })
      return true
    }

    if (pathname === '/passport/api/close' && request.method === 'POST') {
      sendJson(response, 200, { ok: true })
      scheduleShutdown(3000)
      return true
    }

    if (pathname === '/passport/api/config' && request.method === 'GET') {
      // 设置页打开时要能读回已保存的地址，否则设备卡片一直显示「读取失败」。
      try {
        const current = loadConfig()
        sendJson(response, 200, {
          ok: true,
          configured: Boolean(current),
          deviceUrl: current?.deviceUrl ?? '',
          token: current?.token ?? '',
          configPath,
        })
      } catch (error) {
        sendJson(response, 500, { ok: false, error: error?.message || String(error) })
      }
      return true
    }

    if (pathname === '/passport/api/config' && request.method === 'POST') {
      try {
        const body = await readJson(request)
        const deviceUrl = normalizeDeviceUrl(body.deviceUrl)
        const token = typeof body.token === 'string' ? body.token.trim() : ''
        saveConfig({ deviceUrl, token })
        sendJson(response, 200, { ok: true, deviceUrl, configPath })
      } catch (error) {
        sendJson(response, 400, { ok: false, error: error?.message || String(error) })
      }
      return true
    }

    if (pathname === '/passport/api/clear' && request.method === 'POST') {
      try {
        clearConfig()
        sendJson(response, 200, { ok: true, configured: false })
      } catch (error) {
        sendJson(response, 500, { ok: false, error: error?.message || String(error) })
      }
      return true
    }

    return false
  }

  async function handleRequest(request, response) {
    touchActivity()
    try {
      const pathname = new URL(request.url, 'http://127.0.0.1').pathname
      if (await handleApi(request, response, pathname)) return

      if (pathname === '/') {
        response.writeHead(302, { Location: '/passport' })
        response.end()
        return
      }
      if (pathname === '/passport' || pathname === '/passport/') {
        serveFile(response, 'index.html')
        return
      }
      if (pathname === '/passport/app.js') {
        serveFile(response, 'app.js')
        return
      }
      if (pathname === '/passport/style.css') {
        serveFile(response, 'style.css')
        return
      }

      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end('not found')
    } catch (error) {
      sendJson(response, 500, { ok: false, error: error?.message || String(error) })
    }
  }

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      cleanupDescriptor()
      process.exit(0)
    })
  }
  process.on('exit', cleanupDescriptor)

  // 插件被卸载后这个进程还会赖着不走：端口继续占着，页面里连着的串口也不会释放，
  // 用户换到别的宿主配置时就打不开设备了。插件目录被删掉即视为卸载，立刻退出。
  // 判据只看页面目录是否存在——用「安装注册表」判断会误杀仓库里直接跑的开发实例。
  setInterval(() => {
    if (fs.existsSync(pageRoot)) return
    console.log('Agent Notice plugin files are gone; stopping the setup page.')
    cleanupDescriptor()
    process.exit(0)
  }, 5_000).unref()

  // 默认端口被别的插件占用时顺延，最多试 LISTEN_RETRIES 次，免得用户看到 EADDRINUSE。
  function listen(port, attemptsLeft) {
    const server = http.createServer(handleRequest)
    server.once('error', (error) => {
      if (error?.code === 'EADDRINUSE' && attemptsLeft > 0) {
        server.close()
        listen(port + 1, attemptsLeft - 1)
        return
      }
      console.error(`Setup page failed: ${error.message}`)
      process.exitCode = 1
    })
    server.listen(port, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${port}/passport`
      writeDescriptor(port)
      touchActivity()
      setInterval(() => {
        if (Date.now() - lastActivity > IDLE_TIMEOUT_MS) {
          cleanupDescriptor()
          process.exit(0)
        }
      }, 60_000).unref()
      console.log(`Agent Notice setup page: ${url}`)
      console.log('The background service stops when the page closes or after 30 minutes idle.')
      if (openOnStart) openBrowser(url)
    })
  }

  listen(Number(argValue('--port')) || defaultPort, LISTEN_RETRIES)
}
