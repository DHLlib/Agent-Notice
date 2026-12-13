import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  candidateHosts,
  discoverDevice,
  localIpv4Subnets,
  probeDevice,
  writeDeviceConfig,
} from '../lib/discover.mjs'

test('local subnets ignore loopback, IPv6, APIPA, and virtual internal addresses', () => {
  const subnets = localIpv4Subnets({
    wifi: [{ address: '192.168.3.78', family: 'IPv4', internal: false }],
    vpn: [{ address: '10.8.0.2', family: 4, internal: false }],
    loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    linkLocal: [{ address: '169.254.10.2', family: 'IPv4', internal: false }],
    v6: [{ address: 'fe80::1', family: 'IPv6', internal: false }],
  })
  assert.deepEqual(subnets.sort(), ['10.8.0', '192.168.3'])
  assert.equal(candidateHosts(['192.168.3']).length, 254)
})

test('probe accepts only an AI Passport health response', async () => {
  const good = await probeDevice('192.168.3.78', {
    fetchImpl: async () => ({ ok: true, json: async () => ({ device: 'AI Passport', firmware: '0.4.3' }) }),
  })
  assert.equal(good.url, 'http://192.168.3.78:8080')
  assert.equal(good.firmware, '0.4.3')

  const other = await probeDevice('192.168.3.79', {
    fetchImpl: async () => ({ ok: true, json: async () => ({ device: 'router' }) }),
  })
  assert.equal(other, null)
})

test('discover returns the matching device from a subnet scan', async () => {
  const device = await discoverDevice({
    interfaces: { wifi: [{ address: '192.168.50.2', family: 'IPv4', internal: false }] },
    fetchImpl: async (url) => {
      if (url === 'http://192.168.50.7:8080/api/v1/health') {
        return { ok: true, json: async () => ({ device: 'AI Passport', firmware: '0.4.3' }) }
      }
      throw new Error('refused')
    },
  })
  assert.equal(device.url, 'http://192.168.50.7:8080')
})

test('writeDeviceConfig creates the config atomically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-'))
  const file = path.join(dir, 'nested', 'agent-notice.json')
  writeDeviceConfig(file, 'http://192.168.3.78:8080')
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    deviceUrl: 'http://192.168.3.78:8080',
    token: '',
  })
  fs.rmSync(dir, { recursive: true, force: true })
})
