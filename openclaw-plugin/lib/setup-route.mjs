// openclaw-plugin/lib/setup-route.mjs
//
// OpenClaw 没有「插件自己起端口」这条路，页面挂在 Gateway 的 HTTP 路由上：
//   api.registerHttpRoute({ path: '/passport', auth: 'plugin', match: 'prefix' })
// auth 选 plugin 而不是 gateway：后者要求浏览器带 Gateway bearer token，
// 而普通页面导航发不出 Authorization 头。我们自己校验来源必须是本机回环。
import fs from 'node:fs'
import path from 'node:path'
import { probeHealth } from '../shared/protocol.mjs'

const MAX_BODY_BYTES = 16 * 1024
const DEFAULT_GATEWAY_PORT = 18789
const PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"

const ASSETS = new Map([
  ['/passport/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/passport/style.css', ['style.css', 'text/css; charset=utf-8']],
])

function isLoopback(request) {
  const address = request.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * 找到配置页所在的可访问地址。
 * Gateway 的端口不是我们定的：优先用宿主直接给我们的配置对象，
 * 其次读 Gateway 自己注入的环境变量，再读 openclaw.json，最后回落到默认值。
 */
export function resolveSetupUrl({ config, env = process.env, configFile } = {}) {
  let port = Number(config?.gateway?.port) || Number(env.OPENCLAW_GATEWAY_PORT) || 0
  if (!port && configFile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'))
      port = Number(parsed?.gateway?.port) || 0
    } catch {
      // 配置文件缺失或损坏时用默认端口。
    }
  }
  return `http://127.0.0.1:${port || DEFAULT_GATEWAY_PORT}/passport`
}

function sendJson(response, status, body) {
  const payload = `${JSON.stringify(body)}\n`
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  response.end(payload)
}

function sendText(response, status, text, type = 'text/plain; charset=utf-8') {
  response.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' })
  response.end(text)
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (error) {
        reject(error)
      }
    })
    request.on('error', reject)
  })
}

/**
 * 生成 Gateway 路由处理器。
 * @param {object} options
 * @param {string} options.pageRoot  随包分发的设置页目录
 * @param {string} options.version   健康检查里报的插件版本
 * @param {object} options.store     共享配置存储（createFileConfigStore 的返回值）
 */
export function createSetupRoute({ pageRoot, version, store }) {
  function serveAsset(response, file, type) {
    try {
      const data = fs.readFileSync(path.join(pageRoot, file))
      response.writeHead(200, {
        'Content-Type': type,
        'Content-Length': data.byteLength,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': PAGE_CSP,
      })
      response.end(data)
    } catch {
      sendText(response, 404, 'not found')
    }
  }

  return async function handleSetupRoute(request, response) {
    // Gateway 只监听 127.0.0.1，这一层再挡一次，避免以后改成对外监听时裸奔。
    if (!isLoopback(request)) {
      sendText(response, 403, 'forbidden')
      return true
    }

    const pathname = new URL(request.url ?? '/passport', 'http://127.0.0.1').pathname
    const method = request.method ?? 'GET'

    if (pathname === '/' || pathname === '') {
      response.writeHead(302, { Location: '/passport' })
      response.end()
      return true
    }

    if ((pathname === '/passport' || pathname === '/passport/') && method === 'GET') {
      serveAsset(response, 'index.html', 'text/html; charset=utf-8')
      return true
    }

    const asset = ASSETS.get(pathname)
    if (asset && method === 'GET') {
      serveAsset(response, asset[0], asset[1])
      return true
    }

    if (pathname === '/passport/api/health' && method === 'GET') {
      const config = store.load()
      sendJson(response, 200, { ok: true, version, configured: Boolean(config), deviceUrl: config?.deviceUrl ?? '' })
      return true
    }

    if (pathname === '/passport/api/device' && method === 'GET') {
      const config = store.load()
      if (!config) {
        sendJson(response, 200, { ok: true, configured: false, online: false })
        return true
      }
      const result = await probeHealth(config, { timeoutMs: 1500 })
      const json = result.json ?? null
      sendJson(response, 200, {
        ok: true,
        configured: true,
        online: Boolean(result.ok && json?.ok),
        deviceUrl: config.deviceUrl,
        firmware: json?.firmware,
        error: result.ok ? undefined : (result.error ?? `HTTP ${result.status}`),
      })
      return true
    }

    if (pathname === '/passport/api/config' && method === 'GET') {
      const config = store.load()
      sendJson(response, 200, {
        ok: true,
        configured: Boolean(config),
        deviceUrl: config?.deviceUrl ?? '',
        token: config?.token ?? '',
        configPath: store.path,
      })
      return true
    }

    if (pathname === '/passport/api/config' && method === 'POST') {
      try {
        const body = await readJson(request)
        const saved = store.save({ deviceUrl: body.deviceUrl, token: body.token })
        sendJson(response, 200, { ok: true, deviceUrl: saved.deviceUrl, configPath: store.path })
      } catch (error) {
        sendJson(response, 400, { ok: false, error: error?.message || String(error) })
      }
      return true
    }

    if (pathname === '/passport/api/clear' && method === 'POST') {
      try {
        store.clear()
        sendJson(response, 200, { ok: true, configured: false })
      } catch (error) {
        sendJson(response, 500, { ok: false, error: error?.message || String(error) })
      }
      return true
    }

    sendText(response, 404, 'not found')
    return true
  }
}
