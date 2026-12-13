// packages/shared/src/discovery.mjs
//
// 局域网设备发现的唯一 JS 实现。openclaw-plugin/lib/discover.mjs 只做再导出，
// 这样 index.js 的 import 路径和已有测试都不用动。
//
// Hermes 是 Python 插件，import 不了这里；hermes-plugin/agent_notice.py 里的
// usable_ipv4_subnet / local_subnets / candidate_hosts / probe_device /
// discover_device / write_device_config 必须与这里保持同一套算法：
//   - 只扫本机接口所在网段的 /24，跳过回环、未指定和 APIPA；
//   - 每个网段最多 254 个候选地址，按地址顺序分批，48 个一批；
//   - 单个探测 250ms 超时，扫完一批才发下一批，第一批命中就停；
//   - 只有确认 device = "AI Passport" 才算找到，什么都没找到时不写任何文件。
// 改这里的规则或数值时请同步改 Python 侧，两侧的测试用例是一一对应的。
//
// 安全边界：不枚举全网、不无限重试、并发与超时都有上限，避免在开发机上
// 触发防火墙告警或把网段打满。
import os from 'node:os'
import { createFileConfigStore } from './config.mjs'

export const DEVICE_PORT = 8080
export const DEVICE_NAME = 'AI Passport'
export const HEALTH_PATH = '/api/v1/health'

// 这两个数值 Python 侧各有一份（PROBE_TIMEOUT_SECONDS / SCAN_WORKERS）。
export const PROBE_TIMEOUT_MS = 250
export const SCAN_CONCURRENCY = 48

function isIpv4(value) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(String(value || '').trim())
}

/**
 * 把一个 IPv4 地址归到可扫描的 /24 前缀，不可用时返回 null。
 *
 * 为什么单独抽出来：Python 拿不到 os.networkInterfaces()，判定逻辑只能各写一份，
 * 抽成纯函数后两侧可以用同一张地址表覆盖（回环 / APIPA / 0.x / IPv6 / 越界）。
 */
export function usableIpv4Subnet(address) {
  const text = String(address || '').trim()
  if (!isIpv4(text)) return null
  const octets = text.split('.').map(Number)
  // 正则只保证“三段点分数字”，255 以上或前导零这类脏数据在这里拦掉。
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null
  if (octets[0] === 0 || octets[0] === 127) return null
  if (octets[0] === 169 && octets[1] === 254) return null
  return octets.slice(0, 3).join('.')
}

/** 本机所有可用 IPv4 地址所属的 /24 前缀（去重、排序）。 */
export function localIpv4Subnets(interfaces = os.networkInterfaces()) {
  const subnets = new Set()
  for (const addresses of Object.values(interfaces || {})) {
    for (const address of addresses || []) {
      const family = String(address?.family ?? '')
      if (family !== 'IPv4' && family !== '4') continue
      if (address.internal) continue
      const subnet = usableIpv4Subnet(address.address)
      if (subnet) subnets.add(subnet)
    }
  }
  // 排序是为了让多网段机器每次扫描顺序一致，和 Python 的 sorted() 对齐；
  // 否则“先找到哪台设备”会随接口枚举顺序变化。
  return [...subnets].sort()
}

/** 把网段前缀展开成候选主机地址；只扫 1..254，不碰网络地址和广播地址。 */
export function candidateHosts(subnets = []) {
  const hosts = new Set()
  for (const subnet of subnets || []) {
    for (let host = 1; host <= 254; host += 1) hosts.add(`${subnet}.${host}`)
  }
  return [...hosts]
}

/** 探测单个地址；只有 AI Passport 的健康响应才算命中。 */
export async function probeDevice(ip, {
  port = DEVICE_PORT,
  timeoutMs = PROBE_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') return null
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(`http://${ip}:${port}${HEALTH_PATH}`, {
      signal: controller.signal,
    })
    if (!response.ok) return null
    const health = await response.json()
    if (health?.device !== DEVICE_NAME) return null
    return { url: `http://${ip}:${port}`, firmware: health.firmware || '' }
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * 在局域网里找第一台 AI Passport；找不到返回 null。
 *
 * 按批扫描而不是一次把所有地址丢给 Promise.all：每批最多 48 个并发，
 * 一个 /24 最多 6 批，避免瞬间打开上百个 socket。命中后当前批的其余探测
 * 也会结束（Promise.all），和 Python 侧 pool.map 的语义一致。
 */
export async function discoverDevice({
  interfaces = os.networkInterfaces(),
  port = DEVICE_PORT,
  timeoutMs = PROBE_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  concurrency = SCAN_CONCURRENCY,
} = {}) {
  const hosts = candidateHosts(localIpv4Subnets(interfaces))
  // 防御 <=0 的并发：步长会变成 0 导致死循环。
  const batchSize = Math.max(1, Math.floor(concurrency) || 1)
  for (let start = 0; start < hosts.length; start += batchSize) {
    const batch = hosts.slice(start, start + batchSize)
    const results = await Promise.all(
      batch.map((ip) => probeDevice(ip, { port, timeoutMs, fetchImpl })),
    )
    const found = results.find(Boolean)
    if (found) return found
  }
  return null
}

/**
 * 把发现的地址写进配置文件。
 *
 * 写盘逻辑不再自己实现：shared/config.mjs 是文件型配置的唯一实现（临时文件 +
 * rename、字段归一），发现模块只负责把地址交给它，避免两份写盘代码再次漂移。
 * Python 侧 write_device_config 保持同样的 JSON 形状和 os.replace 原子替换。
 */
export function writeDeviceConfig(configPath, url) {
  createFileConfigStore({ file: configPath }).save({ deviceUrl: url, token: '' })
}
