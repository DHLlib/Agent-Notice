# Agent Notice — 供 AI Agent 阅读的使用指南

本文写给 **AI Agent**，不是营销页。它描述如何安装、配置、验证和排障 Agent Notice。
人类用户也应能直接照着执行。

使用方式：

1. 先读「0. 硬性规则」和「1. 选择接入方式」。
2. 只读你当前宿主对应的章节。
3. 按「验证清单」跑完，再向用户报告结果。
4. 遇到失败，按「排障」逐项检查，不要猜端口或跳过验证。

---

## 0. 硬性规则

这些规则优先于后续任何步骤：

1. **Wi-Fi 密码只能从配网页经 USB 串口写入设备。**
   不要把密码放进聊天、模型上下文、脚本参数、日志或仓库文件。
   让用户在网页里输入。

2. **DSH 内置浏览器不能配网。**
   DSH 内置页面的 origin 是 `app://`，Web Serial 不可用。
   必须使用系统 Chrome 或 Edge 打开 `http://127.0.0.1:<port>/passport`。

3. **不要自己猜 DSH / setup 服务端口。**
   - DSH：用 `passport_setup` 工具，或设置页的打开按钮。
   - Kimi：用 `/agent-notice:setup`，它会复用或替换 setup 服务。
   - 需要调试时读描述文件，不要硬编码 `8787`。

4. **不要把凭据写进仓库。**
   设备 URL、token、Wi-Fi 密码都属于用户本地数据。

5. **不要操作 FoloToy 的上游远程仓库。**
   固件源码的个人远程是 `DHLlib/AI-Passport-Firmware`；
   插件仓库是 `DHLlib/Agent-Notice`。

6. **没有用户明确要求，不要刷机、不要推送远程、不要改配置。**

---

## 1. 选择接入方式

| 用户环境 | 做法 |
| --- | --- |
| 使用 DeepSeek Harness | 安装 `dsh-plugin/`，使用 DSH 工具或设置页 |
| 使用 Kimi Code | 安装 `kimi-code-plugin/`，使用 `/agent-notice:setup` |
| 使用 Claude Code | 安装 `claude-code-plugin/`（实验性），使用 `/agent-notice:setup` |
| 使用 OpenClaw | 安装 `openclaw-plugin/`（实验性），配置 `~/.openclaw/agent-notice.json` |
| 使用 Hermes | 安装 `hermes-plugin/`（实验性），配置 `~/.hermes/agent-notice.json` |
| 只写自己的 Agent | 直接调用设备 HTTP API，不需要安装插件 |
| 还没有刷固件 | 先按 `setup/flasher/` 或 `firmware/README.md` 刷入 0.4.x |

宿主判断优先看用户当前运行的 CLI：

```text
dsh / DeepSeek Harness  → DSH
kimi / kimi-code        → Kimi Code
claude                  → Claude Code
openclaw                → OpenClaw
hermes                  → Hermes
```

---

## 2. DeepSeek Harness（DSH）

### 2.1 安装

把仓库里的 `dsh-plugin/` 作为 DSH bundle 安装到当前 profile，然后重新加载该 bundle。

安装后应存在 Host 插件：

```text
@local/passport-dsh
```

### 2.2 可用工具

| 工具 | 用途 |
| --- | --- |
| `passport_setup` | 在系统浏览器打开 `/passport` 配网页 |
| `passport_status` | 读取设备电量、Wi-Fi、IP、串口状态 |
| `passport_notify` | 发送一次性通知卡片 |

`passport_setup` 会直接调用系统浏览器，不需要用户知道 DSH 端口。

### 2.3 配置设备

告诉用户：

```text
打开 DSH 设置 → AI Passport → 在系统浏览器打开配置页
```

或让 Agent 调用：

```text
passport_setup
```

然后在系统 Chrome/Edge 中：

1. USB-C 数据线连接设备。
2. 选择正确的串口。
3. 输入 2.4 GHz Wi-Fi SSID 和密码。
4. 点击保存并连接。
5. 等设备重启并联网。

不要代用户填写 Wi-Fi 密码。

### 2.4 验证

DSH 端口从当前 DSH Web GUI 的地址栏读取，或让用户提供；不要扫描端口。

```text
GET http://127.0.0.1:<DSH-port>/passport/api/health
```

期望：

```json
{
  "ok": true,
  "plugin": "passport-dsh",
  "configured": true,
  "deviceUrl": "http://<device-ip>:8080"
}
```

如果 `configured=false`，配网页还没有保存设备地址。

---

## 3. Kimi Code

### 3.1 前置

- Kimi Code CLI 2.7+
- Node.js 18+ 在 `PATH`
- 使用系统 Chrome 或 Edge

### 3.2 安装

在 Kimi Code 中执行：

```text
/plugins install <Agent-Notice 仓库的绝对路径>/kimi-code-plugin
/plugins enable agent-notice
/plugins reload
```

安装后第一次 Kimi 会话会自动打开一次配网页。
之后使用命令重新打开：

```text
/agent-notice:setup
```

该命令会：

1. 结束旧 setup 服务；
2. 删除旧 `setup-web.json`；
3. 后台启动新的 setup 服务；
4. 用系统浏览器打开配网页；
5. 立即返回。

它不会等待浏览器加载完成。Kimi 的模型回合本身可能还要几秒，这是 Kimi 的延迟，不是插件在等待。

### 3.3 手动配置设备地址

如果已经有设备 IP，可以不用网页：

```bash
node <plugin-root>/setup.mjs --url http://<device-ip>:8080
```

### 3.4 停止 daemon

```bash
node <plugin-root>/daemon.mjs --stop
```

### 3.5 验证

```bash
curl http://<device-ip>:8080/api/v1/health
```

再检查本机状态：

```text
~/.kimi-code/agent-notice/config.json
~/.kimi-code/agent-notice/state.json
~/.kimi-code/agent-notice/setup-web.json
```

`setup-web.json` 只在 setup 服务运行时存在。

---

## 4. Claude Code（实验性）

要求：

```text
Claude Code 支持插件与 hooks
Node.js 18+ 在 PATH
```

安装：

```bash
claude plugin marketplace add <Agent-Notice 的绝对路径>
claude plugin install agent-notice@agent-notice
```

或在 Claude Code 会话里：

```text
/plugin marketplace add <Agent-Notice 的绝对路径>
/plugin install agent-notice@agent-notice
```

安装后启动新会话。首次 `SessionStart` 会自动打开配网页；之后可用：

```text
/agent-notice:setup
```

状态保存在 `CLAUDE_PLUGIN_DATA`，通常是：

```text
~/.claude/plugins/data/agent-notice/
```

Claude Code 的 hook 事件映射：

```text
SessionStart      → idle（不上屏）
UserPromptSubmit  → running
Stop              → done
StopFailure       → error
Interrupt         → idle（不上屏）
SessionEnd        → 移除
```

会话标签优先取 `SessionStart` 的 `session_title`，没有则取第一条
`UserPromptSubmit` 的 prompt，最多 11 个字符。

**这是实验性接入。** 本仓库没有在真实 Claude Code 安装中加载验证过；
如果用户的 Claude Code 没有加载 hook、`state.json` 不更新，不要继续猜，
先按 `claude-code-plugin/README.md` 检查安装与 `CLAUDE_PLUGIN_DATA`。

---

## 5. 设备 HTTP API

所有请求默认发往：

```text
http://<device-ip>:8080
```

设备在局域网内，不需要云端。

### 4.1 健康与状态

```bash
curl http://<device-ip>:8080/api/v1/health
curl http://<device-ip>:8080/api/v1/status
```

`/health` 返回固件版本、Wi-Fi 状态和 IP。
`/status` 返回电量、电压和串口状态。

### 4.2 发送通知

```bash
curl -X POST http://<device-ip>:8080/api/v1/notify \
  -H 'Content-Type: application/json' \
  -H 'X-Passport-Token: <token>' \
  -d '{"title":"构建完成","summary":"Agent Notice 已更新","status":"success"}'
```

字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `title` | 是 | 标题，最多 64 字节 |
| `summary` | 否 | 内容，最多 300 字节 |
| `status` | 否 | `success` / `error` / `info` |

### 4.3 推送会话看板

```bash
curl -X POST http://<device-ip>:8080/api/v1/sessions \
  -H 'Content-Type: application/json' \
  -H 'X-Passport-Token: <token>' \
  -d '{
    "source": "MyAgent",
    "sessions": [
      {
        "id": "session-1",
        "project": "AI-passport",
        "session": "修复构建错误",
        "state": "running"
      }
    ]
  }'
```

字段规则：

| 字段 | 说明 |
| --- | --- |
| `source` | 宿主名，例如 `DSH`、`Kimi Code`；默认 `Agent` |
| `project` | 项目名，来自工作目录 basename |
| `session` | 会话标签；平台标题优先，其次首条用户 prompt，建议不超过 11 个字符 |
| `state` | `running` / `done` / `error`；`idle` 会被隐藏 |
| `id` | 可选，用于去重 |

设备限制：

- 每个 source 最多 8 个会话
- 最多 4 个 source
- 合并后最多显示 12 个会话
- 请求体最大 2048 字节
- 每个 source 20 秒没有推送会被淘汰
- 建议每 5 秒推送一次全量快照

`source` 相同的快照会覆盖该 source 的上一份；不同 source 会合并，不会互相覆盖。

### 4.4 Token

如果设备设置了 token，`/api/v1/notify` 和 `/api/v1/sessions` 必须带：

```text
X-Passport-Token: <token>
```

`/api/v1/health` 和 `/api/v1/status` 不需要 token。

---

## 6. 状态映射

| 事件 | 看板状态 |
| --- | --- |
| DSH `turn/start` / Kimi `TurnStarted` / Claude `UserPromptSubmit` | `running` |
| DSH turn completed / Kimi `Stop` / Claude `Stop` | `done` |
| DSH error / Kimi `StopFailure` / Claude `StopFailure` | `error` |
| 未开始、中止、中断、空闲 / Claude `SessionStart` | `idle`，不上屏 |

`done` 不会自动变成 `idle`。插件会保留它，直到：

- 15 分钟保留期到期；
- Kimi `SessionEnd` / Claude `SessionEnd`；
- 新的快照替换它。

---

## 7. 验证清单

全部通过才算完成：

- [ ] DSH / Kimi / Claude Code 插件已安装并启用
- [ ] 配网页已在系统浏览器打开过
- [ ] 设备已连接 2.4 GHz Wi-Fi
- [ ] `GET /api/v1/health` 返回 `ok: true`
- [ ] DSH health 返回 `configured: true`，或 Kimi/Claude `config.json` 已写入
- [ ] 发起一个真实会话，看板出现 `Agent/Project`
- [ ] 会话结束后状态变为 `done`，颜色为绿色
- [ ] 多 Agent 同时运行时看板不闪烁
- [ ] Claude Code：`CLAUDE_PLUGIN_DATA` 下生成了 `state.json`（实验性）

---

## 8. 排障

| 现象 | 检查 | 处理 |
| --- | --- | --- |
| 配网页显示 “Web Serial 需要在本机地址打开” | 是否在 DSH 内置浏览器 | 改用系统 Chrome/Edge |
| `/passport` 打不开 | DSH 插件是否加载 | 重载 `@local/passport-dsh` |
| 看板没有内容 | 是否只推了 `idle` | 推 `running` / `done` / `error` |
| 看板 20 秒后消失 | source 是否停止推送 | 保持 5 秒心跳 |
| 401 invalid token | 请求是否带 `X-Passport-Token` | 加 header 或清空设备 token |
| 413 body too large | 请求体是否超过 2048 字节 | 减少 session 数量或缩短标签 |
| Kimi 重装报 `EBUSY` | daemon 是否占用插件目录 | 先 `daemon.mjs --stop` 再重装 |
| Kimi hook 5 秒超时 | 插件版本是否过旧 | 更新插件；推送由 daemon 负责 |
| Kimi setup 服务一直不退出 | 是否是旧版本进程 | 新版会在页面关闭/30 分钟空闲后退出 |
| `/agent-notice:setup` 很慢 | Kimi 模型首 token 延迟 | 看 Kimi 日志；插件脚本只占约 1 秒 |
| 设备离线 | `health` 是否可达 | 检查 Wi-Fi、IP、防火墙 |

---

## 9. 给用户的回复模板

### 安装完成后

```text
插件已安装。请用 USB-C 数据线连接设备，然后在系统 Chrome/Edge 中完成 Wi-Fi 配网。
Wi-Fi 密码只会在配网页和 USB 串口之间传递，不会发给我。
```

### 设备未配置

```text
插件正常，但设备还没有保存地址。请打开 DSH 设置 → AI Passport，
或在 Kimi Code 中执行 /agent-notice:setup。
```

### 验证完成

```text
已验证：设备在线，插件已连接，看板能显示 running/done/error。
Wi-Fi 密码没有进入对话或日志。
```

---

## 10. 仓库地图

```text
dsh-plugin/          DSH Host 插件、配网页、工具
kimi-code-plugin/    Kimi Code 插件、hooks、setup 服务、daemon
claude-code-plugin/  Claude Code 插件、hooks、setup 服务、daemon（实验性）
firmware/            固件补丁与构建说明
setup/               独立设备设置：刷机、Wi-Fi、固件产物
assets/              设备照片
```

固件源码与完整历史在：

```text
DHLlib/AI-Passport-Firmware
```

插件与固件产物在：

```text
DHLlib/Agent-Notice
```
