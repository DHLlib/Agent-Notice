import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const root = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const portArg = args.find((arg) => arg.startsWith('--port='))
const port = Number(portArg?.split('=')[1] || process.env.PORT || 8790)
const shouldOpen = !args.includes('--no-open')
const host = '127.0.0.1'
const url = `http://${host}:${port}/`

const types = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.ico', 'image/x-icon'],
  ['.bin', 'application/octet-stream'],
  ['.wasm', 'application/wasm'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
])

function send(res, status, body, type = 'text/plain; charset=utf-8', headOnly = false) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' })
  if (headOnly) res.end()
  else res.end(body)
}

const server = http.createServer((req, res) => {
  const headOnly = req.method === 'HEAD'
  if (req.method !== 'GET' && !headOnly) {
    send(res, 405, 'Method Not Allowed')
    return
  }

  let pathname
  try {
    pathname = decodeURIComponent(new URL(req.url || '/', url).pathname)
  } catch {
    send(res, 400, 'Bad Request')
    return
  }

  // 页面与四个插件共用同一份静态资源，脚本里写的是 /passport/xxx；
  // 独立刷机页挂在根路径，所以这里做一层别名，避免再复制一份 app.js。
  const PAGE_ALIASES = {
    '/passport': '/index.html',
    '/passport/': '/index.html',
    '/passport/app.js': '/app.js',
    '/passport/style.css': '/style.css',
  }
  if (PAGE_ALIASES[pathname]) pathname = PAGE_ALIASES[pathname]

  if (pathname.endsWith('/')) pathname += 'index.html'
  const candidate = path.resolve(root, `.${pathname}`)
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
    send(res, 403, 'Forbidden')
    return
  }

  let file = candidate
  try {
    if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html')
    const body = fs.readFileSync(file)
    send(res, 200, body, types.get(path.extname(file).toLowerCase()) || 'application/octet-stream', headOnly)
  } catch {
    send(res, 404, `Not found: ${pathname}`)
  }
})

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Try: node setup/serve.mjs --port=8791`)
  } else {
    console.error(error.message)
  }
  process.exit(1)
})

server.listen(port, host, () => {
  console.log('')
  console.log('  AI Passport setup')
  console.log('')
  console.log(`  Open this URL in Chrome or Edge:  ${url}`)
  console.log('')
  console.log('  Press Ctrl+C to stop.')
  console.log('')
  if (shouldOpen) {
    const platform = process.platform
    const command = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'open' : 'xdg-open'
    const commandArgs = platform === 'win32' ? ['/c', 'start', '', url] : [url]
    try {
      const child = spawn(command, commandArgs, { detached: true, stdio: 'ignore', windowsHide: true })
      child.unref()
    } catch {
      // The printed URL is enough when no browser is available.
    }
  }
})
