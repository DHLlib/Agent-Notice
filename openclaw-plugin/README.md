# Agent Notice for OpenClaw

把 OpenClaw 会话状态推送到 FoloToy AI Passport 看板。

> 实验性：基于 OpenClaw 插件 SDK 的 `definePluginEntry` / `api.on` 接口实现。
> 旧版已在 OpenClaw 2026.12.10 中实际加载，4 个 typed hook 与 lifecycle 事件订阅均注册成功；当前共享配网改造后的流程尚未在真实宿主完成端到端复验。

## 安装

把 `openclaw-plugin/` 作为本地插件包安装：

```bash
openclaw plugins install "<Agent-Notice 绝对路径>/openclaw-plugin" --force --accept-capabilities
openclaw plugins enable agent-notice
```

如果插件之前处于禁用状态，重新安装不会自动把它改回启用，`plugins enable` 这一步不能省略。
安装后用 `openclaw agent-notice url` 取得配置页地址。`--accept-capabilities` 会接受读取会话
内容的权限声明；如果 typed hook 没有运行，再检查 `plugins.entries.agent-notice.hooks.allowConversationAccess`。

使用前确认设备已刷入 Agent Notice **0.4.6+** 固件，并与宿主处于同一 2.4 GHz 局域网。

插件清单：

```text
openclaw.plugin.json
package.json        openclaw.extensions → ./index.js
index.js            definePluginEntry + api.on
lib/board.mjs       会话状态与快照
lib/discover.mjs    局域网设备发现
lib/onboarding.mjs  按需启动本机 setup-server
setup-web.mjs       共享 setup-server 启动包装器（协议/内核来自 shared）
```

## 配置

插件不再自动扫描 `/24`，也不再把设备写入 `~/.openclaw/agent-notice.json`。
设备和按设备保存的 token 使用与其他宿主共享的：

```text
~/.ai-passport.json
```

旧版 `~/.openclaw/agent-notice.json` 会在启动/迁移时作为输入读取，文件保留用于回滚。
配对、token 验证和测试通知全部由 setup-server/配对内核完成；旧的 `lib/discover.mjs`
只作为共享发现函数的兼容再导出保留，插件运行路径不再调用它。

### 环境变量覆盖（优先级最高）

需要临时覆盖时使用完整 URL+token 绑定：

```bash
AGENT_NOTICE_DEVICE_URL=http://192.168.3.78:8080
AGENT_NOTICE_TOKEN=            # 设备没设 token 就留空
```

只设 URL 或只设非空 token 都是半截覆盖，会被视为未配置并在设置页/CLI 的 `status`/日志中显示警告，
绝不会借用共享文件里另一台设备的 token；请同时设置或同时取消两个环境变量。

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

插件按需启动自己的 loopback setup-server。不要猜端口，直接运行：

```bash
openclaw agent-notice url
# http://127.0.0.1:<setup-port>/passport#cap=<本次 setup 服务会话凭据>
```

命令会按需启动本机 setup-server 并输出描述符里的完整 URL（含 `#cap=`）。插件不在
Gateway 进程内提供页面/API，也**不再注册 `/passport` 路由**：向未经会话能力认证的本机调用方
重定向带 `#cap` 的地址会绕过 setup-server 的能力保护。页面和 API 只来自共享
`packages/shared` 的 loopback setup-server；`/passport` 在 Gateway 上回到未注册状态。

⚠️ 不要再用 `http://127.0.0.1:<gateway-port>/passport`；它不再由本插件提供。请使用
`openclaw agent-notice url` 返回的本机地址，并保留 `#cap=...`。

页面复用 `packages/shared/src/web`（与 DSH / Kimi / Claude / Codex / Hermes 同一份），
提供【识别 COM】和【网络扫描】、设备 token 状态、显式 token 动作、服务端代配对与
短时 token 查看。网络配对对设备 token 只读；只有 USB 串口配网能生成/清除/改写 token。
所有设备配置写操作都落在共享 `~/.ai-passport.json`。

## 心跳

- 看板内容变化时推送完整快照。
- 内容没变时只发送 `{ "presence": true }`，设备只刷新 `last_seen`，不重建看板、不触发音效。
- 每 60 秒强制重发一次完整看板：设备可能重启过，只发 presence 会让屏幕一直空着。
- attempt 级的重试、回退与 yield 等待不会让状态在 done/running 之间跳变。
- `done` / `error` 会话保留 15 分钟；`running` 超过 2 小时无事件清理。
- 插件 reload 时清理旧 timer。

## 限制

- 远端或容器中的 Gateway 不共享本机用户目录、USB 与系统浏览器；本机共享流程会失败/提示不支持，需要让 OpenClaw 与设备、浏览器运行在同一登录环境。
- 子 Agent / 后台 trigger 目前按普通会话处理。

## 测试

```bash
node --test openclaw-plugin/test/board.test.mjs openclaw-plugin/test/discover.test.mjs openclaw-plugin/test/setup-route.test.mjs
```
