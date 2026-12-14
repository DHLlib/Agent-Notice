# Agent Notice for OpenClaw

把 OpenClaw 会话状态推送到 FoloToy AI Passport 看板。

> 实验性：基于 OpenClaw 插件 SDK 的 `definePluginEntry` / `api.on` 接口实现。
> 已在 OpenClaw 2026.12.10 中实际加载，4 个 typed hook 与 lifecycle 事件订阅均注册成功。

## 安装

把 `openclaw-plugin/` 作为本地插件包安装：

```bash
openclaw plugins install "<Agent-Notice 绝对路径>/openclaw-plugin" --force --accept-capabilities
openclaw plugins enable agent-notice
```

如果插件之前处于禁用状态，重新安装不会自动把它改回启用，`plugins enable` 这一步不能省略。
安装后用 `openclaw agent-notice url` 取得配置页地址。`--accept-capabilities` 会接受读取会话
内容的权限声明；如果 typed hook 没有运行，再检查 `plugins.entries.agent-notice.hooks.allowConversationAccess`。

插件清单：

```text
openclaw.plugin.json
package.json        openclaw.extensions → ./index.js
index.js            definePluginEntry + api.on
lib/board.mjs       会话状态与快照
lib/discover.mjs    局域网设备发现
```

## 配置

首次启动时如果没有配置文件，插件会自动扫描本机 `/24` 网段：

```text
GET http://<ip>:8080/api/v1/health
找到 device = "AI Passport"
→ 自动创建 ~/.openclaw/agent-notice.json
```

如果第一次没找到，插件会每 30 秒重试。也可以手动创建：

```text
~/.openclaw/agent-notice.json
```

```json
{
  "deviceUrl": "http://192.168.3.78:8080",
  "token": ""
}
```

自动发现只负责 IP，不会猜 token。设备设置了 token 时，需要手动补上。
`deviceUrl` 必须可被 OpenClaw Gateway 访问。

### 环境变量覆盖（优先级最高）

不想让插件写配置文件、或所在网段无法扫描时，直接给环境变量：

```bash
AGENT_NOTICE_DEVICE_URL=http://192.168.3.78:8080
AGENT_NOTICE_TOKEN=            # 设备没设 token 就留空
```

设置了 `AGENT_NOTICE_DEVICE_URL` 后，插件不再读配置文件、也不再自动发现。

## 事件映射

```text
session_start                          → idle（不上屏）
before_agent_run                       → running
agent_end                              → 只刷新标签，不改状态
已结算 lifecycle end                    → done
已结算 lifecycle error                  → error
等待子任务的 yield lifecycle end        → 忽略，保持 running
session_end                            → 移除
```

OpenClaw 的 `before_agent_run` / `agent_end` 是 attempt 级 hook：一次执行在模型重试、
模型回退，或 Agent 用 yield 等待子任务/后台结果时会多次触发。若把每个 `agent_end`
都当成 done，长会话会在 running 与 done 之间来回跳。

终态改由 `api.agent.events.registerAgentEventSubscription` 订阅的 lifecycle 事件给出，
只接受 `data.executionSettled === true` 的结果；`isAgentLifecycleYieldedWaiting`
为真的 end 保持 running。这样等待期间只推送 running，不再反复推送 done/running。

事件身份取 `ctx.sessionKey`，项目取 `ctx.workspaceDir`，标签优先
`event.session_title`，没有则第一条 `event.prompt`，最多 11 字符。

## 配置页

插件在 Gateway 上注册了 `/passport` 路由，用插件级鉴权并提供本机回环校验，因此不需要 Gateway token：

```
http://127.0.0.1:18789/passport
```

端口跟随 Gateway，不是插件固定的。想知道地址，直接问插件：

```bash
openclaw agent-notice url
# http://127.0.0.1:18789/passport
```

命令会出现在 `openclaw --help` 里（`agent-notice *  AI Passport 配置页地址`）。插件启动时也会把地址打到 Gateway 日志，但 Gateway 通常以后台服务运行，日志要自己去翻，所以优先用上面的命令。

端口来源依次是宿主传入的 `gateway.port`、`OPENCLAW_GATEWAY_PORT` 环境变量、`~/.openclaw/openclaw.json` 的 `gateway.port`、默认 `18789`。

⚠️ **装了、被禁用或没装都返回 200**：Gateway 对未知路径有 SPA 兜底，访问 `/passport` 可能得到 OpenClaw Control UI 的骨架页而不是 404。判断是不是本插件的页面，看响应里有没有 `passport-host`：真正的页面 `<title>` 是「AI Passport · 配网」，不是「OpenClaw Control」。

页面复用 `packages/shared/src/web`（与 DSH / Kimi / Claude 同一份），可以完成：串口取设备地址、查看设备是否在线与固件版本、手动填写或清除设备地址。所有写操作都落在 `~/.openclaw/agent-notice.json`。

## 心跳

- 看板内容变化时推送完整快照。
- 内容没变时只发送 `{ "presence": true }`，设备只刷新 `last_seen`，不重建看板、不触发音效。
- 每 60 秒强制重发一次完整看板：设备可能重启过，只发 presence 会让屏幕一直空着。
- attempt 级的重试、回退与 yield 等待不会让状态在 done/running 之间跳变。
- `done` / `error` 会话保留 15 分钟；`running` 超过 2 小时无事件清理。
- 插件 reload 时清理旧 timer。

## 限制

- 自动发现只扫描本机接口所在的 `/24` 网段。
- 子 Agent / 后台 trigger 目前按普通会话处理。

## 测试

```bash
node --test openclaw-plugin/test/board.test.mjs openclaw-plugin/test/discover.test.mjs
```
