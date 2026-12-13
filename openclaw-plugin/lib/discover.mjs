import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEVICE_PORT = 8080
export const DEVICE_NAME = 'AI Passport'
const SCAN_CONCURRENCY = 48
const PROBE_TIMEOUT_MS = 250

function isIpv4(value) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(String(value || ''))
}

export function localIpv4Subnets(interfaces = os.networkInterfaces()) {
  const subnets = new Set()
  for (const addresses of Object.values(interfaces || {})) {
    for (const address of addresses || []) {
      const family = String(address?.family ?? '')
      if (family !== 'IPv4' && family !== '4') continue
      if (address.internal || !isIpv4(address.address)) continue
      const octets = address.address.split('.').map(Number)
      if (octets[0] === 127) continue
      if (octets[0] === 169 && octets[1] === 254) continue
      if (octets[0] === 0) continue
      subnets.add(`${octets[0]}.${octets[1]}.${octets[2]}`)
    }
  }
  return [...subnets]
}

export function candidateHosts(subnets) {
  const hosts = new Set()
  for (const subnet of subnets) {
    for (let host = 1; host <= 254; host += 1) hosts.add(`${subnet}.${host}`)
  }
  return [...hosts]
}

export async function probeDevice(ip, {
  port = DEVICE_PORT,
  timeoutMs = PROBE_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') return null
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(`http://${ip}:${port}/api/v1/health`, {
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

export async function discoverDevice({
  interfaces = os.networkInterfaces(),
  port = DEVICE_PORT,
  timeoutMs = PROBE_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  concurrency = SCAN_CONCURRENCY,
} = {}) {
  const hosts = candidateHosts(localIpv4Subnets(interfaces))
  for (let start = 0; start < hosts.length; start += concurrency) {
    const batch = hosts.slice(start, start + concurrency)
    const results = await Promise.all(
      batch.map((ip) => probeDevice(ip, { port, timeoutMs, fetchImpl })),
    )
    const found = results.find(Boolean)
    if (found) return found
  }
  return null
}

export function writeDeviceConfig(configPath, url) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const temporary = `${configPath}.tmp`
  fs.writeFileSync(temporary, `${JSON.stringify({ deviceUrl: url, token: '' }, null, 2)}\n`, 'utf8')
  fs.renameSync(temporary, configPath)
}
