// packages/shared/test/golden.test.mjs
//
// P0 安全网：重构前后，同一组 conformance 用例必须产出逐字段相同的结果。
// golden 由 `node test/record-golden.mjs` 录制。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runAll } from './harness.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const goldenDir = path.join(here, 'golden')

const actual = await runAll()

for (const host of Object.keys(actual)) {
  test(`${host} matches recorded board behaviour`, () => {
    const file = path.join(goldenDir, `${host}.json`)
    assert.ok(fs.existsSync(file), `missing golden file: ${file} (run record-golden.mjs)`)
    const expected = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(actual[host], expected)
  })
}

test('every conformance case is covered by all hosts', () => {
  const hosts = Object.keys(actual)
  const caseNames = new Set()
  for (const host of hosts) for (const name of Object.keys(actual[host])) caseNames.add(name)
  for (const host of hosts) {
    for (const name of caseNames) {
      assert.ok(actual[host][name], `${host} produced no result for case "${name}"`)
    }
  }
})
