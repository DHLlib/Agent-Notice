// packages/shared/test/record-golden.mjs
//
// 录制当前各宿主实现对 conformance 用例的实际输出。
// 只在「确知行为要变」时才重跑它，并在提交里说明变了什么。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runAll } from './harness.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const goldenDir = path.join(here, 'golden')

const result = await runAll()
fs.mkdirSync(goldenDir, { recursive: true })

for (const [host, cases] of Object.entries(result)) {
  const file = path.join(goldenDir, `${host}.json`)
  fs.writeFileSync(file, `${JSON.stringify(cases, null, 2)}\n`, 'utf8')
  console.log(`recorded ${host}: ${Object.keys(cases).length} case(s) -> ${path.relative(process.cwd(), file)}`)
}
