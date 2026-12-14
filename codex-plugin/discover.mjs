// 首次运行且没有配置时，由 hook 在后台拉起：扫一遍 /24，找到设备就写配置。
// Codex 没有配置页，所以这一步是自动的；找不到就等下一次会话再试。
import { discoverDevice, writeDeviceConfig } from './shared/discovery.mjs'
import { configPath, ensureDaemon, loadConfig } from './lib/core.mjs'

const found = await discoverDevice()
if (found && !loadConfig()) {
  writeDeviceConfig(configPath, found.url)
  ensureDaemon()
  console.log(`[agent-notice] discovered device at ${found.url}`)
}
