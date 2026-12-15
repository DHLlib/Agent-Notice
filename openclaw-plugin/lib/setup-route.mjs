// openclaw-plugin/lib/setup-route.mjs
//
// The setup page/API live on the plugin's own loopback setup-server and require
// a per-launch session capability delivered only through the URL fragment.
// The Gateway no longer exposes a /passport route: a loopback-only redirect
// would hand the capability fragment to any local caller and bypass that
// protection. Use `openclaw agent-notice url` to get the session-scoped URL.
//
// resolveSetupUrl is kept only for backwards-compatible tooling/tests that
// report the Gateway origin; it is not used to serve the setup page.
import fs from 'node:fs'

const DEFAULT_GATEWAY_PORT = 18789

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
