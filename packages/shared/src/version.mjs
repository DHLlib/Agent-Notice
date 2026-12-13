// packages/shared/src/version.mjs
//
// 插件版本只应该有一个来源：宿主自己读取的清单文件。
// 之前 health 接口写死了 '0.1.18' / '0.1.1'，清单里却是 0.1.17 / 0.1.0，
// 于是「插件报的版本」和「宿主以为安装的版本」各说各话。
import fs from 'node:fs'
import path from 'node:path'

/** 从候选清单文件里读出版本号；读不到就返回空串，由调用方决定怎么兜底。 */
export function readPluginVersion(pluginDir, candidates = ['package.json']) {
  for (const relative of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(pluginDir, relative), 'utf8'))
      const version = parsed?.version
      if (typeof version === 'string' && version.trim()) return version.trim()
    } catch {
      // 清单不存在或不是合法 JSON，继续试下一个候选。
    }
  }
  return ''
}
