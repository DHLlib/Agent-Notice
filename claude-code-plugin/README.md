# Agent Notice for Claude Code

把 Claude Code 会话状态推送到 FoloToy AI Passport 的实体看板。

```text
Claude Code hooks
  → state.json
  → agent-notice daemon
  → http://<device>:8080/api/v1/sessions
  → 看板：Agent/项目、会话、运行/完成/失败
```

> 实验性支持：当前没有在真实 Claude Code 环境里加载验证过。
> 核心状态机、hook 端到端和 Node 测试已验证；插件加载、`/agent-notice:setup`
> 和真机推送需要在一台装有 Claude Code 的机器上再跑一遍。

## 要求

- Node.js 18+
- Claude Code 版本支持插件与 hooks
- 已刷入固件 0.4.6+ 的 AI Passport（0.4.5+ 支持 8 个来源 / 16 个会话）

## 安装

在仓库根目录注册本地 marketplace：

```bash
claude plugin marketplace add <Agent-Notice 绝对路径>
claude plugin install agent-notice@agent-notice
```

或在 Claude Code 会话里：

```text
/plugin marketplace add <Agent-Notice 绝对路径>
/plugin install agent-notice@agent-notice
```

安装后启动新会话，或运行 `/reload-plugins`。

## 配网

仅当尚未配置设备且全机器级 marker 尚未被占用时，首次 `SessionStart` 会按全机器级 marker 自动打开配置页（多个宿主只弹一次）。也可以手动运行：

```text
/agent-notice:setup
```

配置页通过 USB Web Serial 把 Wi-Fi 凭据直接写入设备；密码不经过 Claude、hook 或模型。
页面中的网络配对只验证/保存设备已有 token；生成、改写或清除设备 token 只能通过 USB 配网。

## 状态映射

| Claude Code 事件 | 看板状态 |
|---|---|
| `SessionStart` | 空闲（不显示） |
| `UserPromptSubmit` | 运行中 |
| `Stop` | 完成 |
| `StopFailure` | 失败 |
| `Interrupt` | 空闲（不显示） |
| `SessionEnd` | 移除 |

会话标签优先用 `session_title`，没有时用第一条用户 prompt，最多 11 个字符。
项目名取 `cwd` 的最后一段，同时识别 `\` 与 `/`，所以 Windows 与 POSIX 路径结果一致。

## 数据位置

Claude Code 会注入 `CLAUDE_PLUGIN_DATA`，通常是：

```text
~/.claude/plugins/data/agent-notice/
```

这里保存：

```text
config.json        # 旧版设备配置，只作为迁移输入保留
state.json
daemon.pid
daemon.version
setup-web.json
onboarding.json    # 旧版宿主 marker（新引导使用全机器级 ~/.ai-passport/onboarding.json）
```

设备配置与其他宿主共享 `~/.ai-passport.json`（Windows 为 `%USERPROFILE%\.ai-passport.json`）。
`setup-web.json` 的 `url` 可能带 `#cap=...` 本次 setup 服务会话凭据，返回给用户时必须保留完整 URL；不要长期保存或转发给无关人员。

没有 `CLAUDE_PLUGIN_DATA` 时回退到：

```text
~/.claude/plugins/data/agent-notice/
```

## 已知限制

- 关闭配置页会关闭 Web Serial，ESP32-C3 原生 USB 会触发一次复位；这是硬件行为。
- daemon 的安装自检依赖插件目录中的 `.claude-plugin/plugin.json`；Claude Code 插件被禁用但目录仍存在时，daemon 不会立刻退出。
- 尚未验证 Claude Code Desktop / Kimi Work 等其他宿主。

## 测试

```bash
cd claude-code-plugin
node --test test/core.test.mjs
```
