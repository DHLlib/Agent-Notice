// 卸载时的配置清理：Codex 自己只删除插件条目和缓存，
// marketplace 注册、hooks.state 信任记录与插件数据目录都要额外清理。
// 这里是不碰文件系统的纯函数，方便单测。

function isAgentNoticeSection(header) {
  return (
    /^\[marketplaces\.(?:"agent-notice"|agent-notice)\]/.test(header) ||
    /^\[plugins\.(?:"agent-notice@agent-notice"|agent-notice@agent-notice)\]/.test(header) ||
    /^\[hooks\.state\.(?:"|')?agent-notice@agent-notice/.test(header)
  )
}

export function stripAgentNoticeSections(text) {
  const lines = String(text).split(/\r?\n/)
  const kept = []
  let skipping = false
  let removed = 0
  for (const line of lines) {
    if (line.startsWith('[')) {
      const ours = isAgentNoticeSection(line)
      if (ours) removed += 1
      skipping = ours
      if (skipping) continue
    }
    if (skipping) continue
    kept.push(line)
  }

  // 空掉的 [hooks.state] 父表也一并去掉，避免留下空壳。
  for (let index = 0; index < kept.length; index += 1) {
    if (kept[index].trim() !== '[hooks.state]') continue
    let end = index + 1
    while (end < kept.length && !kept[end].startsWith('[')) end += 1
    const hasContent = kept.slice(index + 1, end).some((line) => line.trim() !== '')
    if (!hasContent) {
      kept.splice(index, end - index)
      removed += 1
    }
  }

  let result = kept.join('\n').replace(/\n{3,}/g, '\n\n')
  if (result && !result.endsWith('\n')) result += '\n'
  return { text: result, removed }
}

export function removeLegacyAgentNoticeHandlers(content) {
  let config
  try {
    config = JSON.parse(content)
  } catch {
    return { text: content, removed: 0 }
  }
  if (!config || typeof config !== 'object' || !config.hooks || typeof config.hooks !== 'object') {
    return { text: content, removed: 0 }
  }
  let removed = 0
  for (const [event, groups] of Object.entries(config.hooks)) {
    if (!Array.isArray(groups)) continue
    const keptGroups = []
    for (const group of groups) {
      const handlers = Array.isArray(group?.hooks) ? group.hooks : []
      const kept = handlers.filter((handler) => {
        const command = typeof handler?.command === 'string'
          ? handler.command.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
          : ''
        if (command.includes('hooks/agent-notice.mjs')) {
          removed += 1
          return false
        }
        return true
      })
      if (kept.length) keptGroups.push({ ...group, hooks: kept })
    }
    config.hooks[event] = keptGroups
  }
  return { text: removed ? `${JSON.stringify(config, null, 2)}\n` : content, removed }
}
