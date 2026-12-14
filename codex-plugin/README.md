# Agent Notice for Codex

把 OpenAI Codex 的会话状态推送到 FoloToy AI Passport 的实体看板。

```text
Codex hooks
  → state.json
  → agent-notice daemon（5 秒心跳）
  → http://<device>:8080/api/v1/sessions
  → 看板：Codex/项目、会话、运行/完成/失败
```

用 Codex 自己的 hooks 拿事件：`SessionStart`、`UserPromptSubmit`、`Stop`、`Interrupt`。状态机、看板协议、配置存储、局域网发现都复用 `packages/shared`，本插件只做 payload 映射和 Codex 侧的安装。

## 要求

- ChatGPT 桌面版（自带 Codex）或 Codex CLI 0.177+
- Node.js 18+
- 已刷入固件 0.4.4+ 的 AI Passport，与电脑在同一 2.4 GHz 局域网

## 安装

在仓库根目录执行：

```bash
node codex-plugin/install.mjs
```

它会做两件事：

1. 把 4 个事件处理器合并进 `~/.codex/hooks.json`（已有内容保留，第一次会先备份成 `hooks.json.bak`）；
2. **授予 hook 信任**。Codex 0.15x 起，用户级 `hooks.json` 的 hook 默认是 `untrusted`，在 `codex app-server` / 桌面版下会被**静默丢弃**；ChatGPT 桌面版不提供审查界面。这里走 Codex 自己的 RPC——`initialize` → `hooks/list` 拿每个 hook 的 `key` 与 `currentHash` → `config/batchWrite` 写 `hooks.state.<key>.trusted_hash` → 再 `hooks/list` 确认 `trustStatus == trusted`——和 TUI 的「Trust all」是同一套流程。

脚本需要找到 codex 可执行文件；找不到时用 `CODEX_BIN` 指定路径。

### 配置设备地址

```bash
node codex-plugin/setup.mjs
```

- 不带参数：先扫本机 `/24` 找 `AI Passport`，找到就用；找不到再交互询问；
- `--url http://192.168.1.20:8080 [--token ...]`：直接检查 `/api/v1/health` 并保存；
- `--clear`：清掉配置。

也可以在会话里什么都不做——第一次 hook 发现没有配置时，会在后台扫一遍局域网并自动写入 `~/.codex/agent-notice/config.json`。

## 事件映射

| Codex 事件 | 看板状态 |
| --- | --- |
| `SessionStart` | 空闲（不上屏） |
| `UserPromptSubmit` | 运行中（橙色） |
| `Stop` | 完成（绿色） |
| `Interrupt` | 空闲（不上屏） |

- 会话标签：第一条 `UserPromptSubmit` 的 `prompt`，最多 11 个字符；之后不会覆盖。
- 项目名：`cwd` 的最后一段（`\` 与 `/` 都识别）。
- Codex 没有单独的错误事件，也没有 `SessionEnd`；`Stop` 之后按看板规则保留 15 分钟。

## 数据位置

```text
~/.codex/agent-notice/config.json     # deviceUrl / token
~/.codex/agent-notice/state.json      # 会话状态
~/.codex/agent-notice/daemon.pid      # 5 秒心跳进程
~/.codex/agent-notice/daemon.lock
~/.codex/agent-notice/daemon.version
~/.codex/hooks.json                   # 4 个事件处理器
~/.codex/config.toml                  # [hooks.state."…"] trusted_hash（由 Codex 的 RPC 写入）
```

环境变量：`CODEX_HOME` 覆盖 `~/.codex`，`AGENT_NOTICE_HOME` 覆盖数据目录。`AGENT_NOTICE_DEVICE_URL` / `AGENT_NOTICE_TOKEN` 优先于配置文件（和其它宿主一致）。

## 已知限制

- **Windows 上 hook 命令不能带引号**：Codex 按空格拆命令行且不剥引号，带引号会 `Failed`。安装脚本在路径含空格时会先转成 8.3 短路径；转不了就报错，要求换到无空格路径。
- 没有配网页：Codex 不提供本地页面宿主。地址来自自动发现、`setup.mjs` 或环境变量。
- 没有错误事件：Codex 的 hooks 不区分失败结束，插件无法把某次会话标成失败。
- 标签只能用首条 prompt；Codex hooks 不暴露会话标题。
- 子 Agent 的事件也会经过 hooks；目前没有区分，主会话与子会话会各自占一行（Codex 的 `SessionStart` 没有 Claude 那样的 `agent_id` 标记）。

## 测试

```bash
node --test codex-plugin/test/core.test.mjs
```

看板行为与其它宿主共用同一份 conformance 用例（`packages/shared/test/golden/codex.json`）；Codex 缺少的错误/结束分支会记录为 `supported: false`。

## 文件

```text
install.mjs            注册 ~/.codex/hooks.json + 通过 app-server RPC 授予信任
setup.mjs              设备地址/token 配置（--url / --token / --clear，或自动发现）
daemon.mjs             thin launcher；5 秒循环在 shared/daemon.mjs
discover.mjs           后台 /24 发现，找到就写 config.json
hooks/agent-notice.mjs hook 入口；读 stdin，写状态，必要时拉起 daemon
lib/core.mjs           payload → 统一事件；状态、配置、daemon 管理
shared/                由 build.mjs 从 packages/shared 复制（勿手改）
test/core.test.mjs     事件映射与标签/项目名规则
```
