# Agent Notice — 供 AI Agent 阅读的使用指南

本文写给 **AI Agent**，不是营销页。它描述如何安装、配置、验证和排障 Agent Notice。
人类用户也应能直接照着执行。

如果只是被要求安装插件，先执行仓库根目录 [`AGENTS.md`](../AGENTS.md) 中当前宿主对应的
安装提示词；本指南是完整的配置、验证和排障手册。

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
   - Claude Code：用 `/agent-notice:setup`；Codex：用 `node codex-plugin/setup-web.mjs --open`（没有斜杠命令）。
   - OpenClaw：用 `openclaw agent-notice url`，它会按需启动本机 loopback setup-server。
   - Hermes：用 `/agent-notice setup` 或 `hermes agent-notice setup`。
   - 需要调试时读描述文件，不要硬编码 `8787`。

   六家的配网页路径都是 `/passport`。每个宿主按需启动自己的 loopback setup-server
   （默认从 8787 顺延，DSH 使用进程内服务/系统分配端口）。描述文件里的 `url` 是
   唯一准确地址，可能带 `#cap=...` 本次 setup 服务会话凭据；该凭据在本次服务运行期间有效，
   必须完整交给发起安装的用户用于本机浏览器，不要截断、长期保存或转给他人。

4. **不要把设备凭据写进仓库或聊天。**
   设备 URL、token、Wi-Fi 密码都属于用户本地数据。六个宿主共享
   `~/.ai-passport.json`（Windows 为 `%USERPROFILE%\.ai-passport.json`），
   由 setup-server/配对内核写入；宿主私有旧配置文件只作为迁移输入保留，但可能仍含旧 token。
   token 还可能存在于 pending、环境覆盖和 Windows Codex 的临时启动文件中；不要为了排障复制或转发这些文件。
   配网页会话凭据按第 3 条只交给发起安装的用户；不要把它当设备 token 或公开分享。

5. **不要操作 FoloToy 的上游远程仓库。**
   固件源码的个人远程是 `DHLlib/AI-Passport-Firmware`；
   插件仓库是 `DHLlib/Agent-Notice`。

6. **没有用户明确要求，不要刷机、不要推送远程、不要改配置。**

7. **完成条件。**
   Agent 只能提醒用户刷机，不能自行刷写固件。只有设备已刷入 **0.4.6 或更高版本**、
   插件已加载、设备已完成 2.4 GHz Wi-Fi 配网并配对成功，才能报告设备已就绪；
   未刷固件时先按独立 `setup/` 页面或 `firmware/README.md` 引导用户刷机。
   未配网时，可在独立 `setup/` 页面先完成 Wi-Fi，或在安装宿主插件后通过配网页完成（token 操作仅限 USB）。
   无法直接读取设备状态时，让用户确认或在配网页/`GET /api/v1/health` 核对固件版本和
   `apiVersion`/`deviceId`/`tokenState`，不要臆测。

---

## 1. 选择接入方式

| 用户环境 | 做法 |
| --- | --- |
| 使用 DeepSeek Harness | 安装 `dsh-plugin/`，使用 DSH 工具或设置页 |
| 使用 Kimi Code | 安装 `kimi-code-plugin/`，使用 `/agent-notice:setup` |
| 使用 Claude Code | 安装 `claude-code-plugin/`（实验性），使用 `/agent-notice:setup` |
| 使用 OpenClaw | 安装 `openclaw-plugin/`（实验性），用 `openclaw agent-notice url` 取本机配置页地址 |
| 使用 Hermes | 安装 `hermes-plugin/`（实验性），用 `/agent-notice setup` 或 `hermes agent-notice setup` 打开 Python setup-server 配网页（原生 Windows 支持；WSL2/Docker/Termux/远端不支持） |
| 使用 Codex（ChatGPT 桌面版 / Codex CLI） | 安装 `codex-plugin/`，运行 `node codex-plugin/install.mjs`，或在 ChatGPT 插件页添加本仓库为市场后安装并点「全部信任」；未配置且全机级 marker 未占用时，安装后的首次消息会按 marker 打开配置页 |
| 只写自己的 Agent | 直接调用设备 HTTP API，不需要安装插件 |
| 还没有刷固件 | 先按 `setup/flasher/` 或 `firmware/README.md` 刷入最新固件（当前 0.4.6；共享配网需 0.4.6+） |

宿主判断优先看用户当前运行的 CLI：

```text
dsh / DeepSeek Harness  → DSH
kimi / kimi-code        → Kimi Code
claude                  → Claude Code
openclaw                → OpenClaw
hermes                  → Hermes
codex / ChatGPT 桌面版   → Codex
```

---

## 2. DeepSeek Harness（DSH）

### 2.1 安装

在 DSH 中，用 `plugin_manager` 工具安装本地 bundle：

- `action`：`install_bundle`
- `target`：`<Agent-Notice 绝对路径>/dsh-plugin`

如果当前 Agent 没有 `plugin_manager` 工具，让用户在 **Plugins → Add plugin** 中选择该目录。

安装后应存在 Host 插件：

```text
@local/passport-dsh
```

如果安装后新工具没有立即出现，新开一个 DSH 会话。

### 2.2 可用工具

| 工具 | 用途 |
| --- | --- |
| `passport_setup` | 通过插件的独立本地 setup 服务，在系统浏览器打开 `/passport` 配网页 |
| `passport_status` | 读取设备电量、Wi-Fi、IP、串口状态 |
| `passport_notify` | 发送一次性通知卡片 |

`passport_setup` 会直接调用系统浏览器，不需要用户知道 DSH 端口或 setup 服务端口。
工具结果里会包含配网页 URL；如果 URL 带 `#cap=...` 片段，这是本次 setup 服务启动生成的访问凭据（只在该服务运行期间有效），必须完整返回给用户，不要截掉、长期保存或转发给无关人员。

DSH 自己端口上的 `/passport` 受 DSH 会话鉴权保护，系统浏览器打开会得到 401；
它不是配网入口，不要手动拼这个地址。DSH 端口现在只保留插件设置页使用的桥接 API
（health/config/open）；页面由共享 setup-server 在独立 loopback 上提供。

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
5. 等待设备连接 Wi-Fi 并返回 IP 地址。

不要代用户填写 Wi-Fi 密码。

### 2.4 验证

配网服务端口从 `passport_setup` 返回的 URL 读取；不要使用 DSH Web 的端口，也不要扫描端口。
API 需要 URL fragment 里的会话能力（不是设备 token）。例如：

```bash
curl -H "X-Passport-Capability: <cap-from-#cap=>" \
  http://127.0.0.1:<setup-port>/passport/api/health
```

`<setup-port>` 取 `passport_setup` 返回的 URL 里的端口。

期望：

```json
{
  "ok": true,
  "plugin": "passport-dsh",
  "configured": true,
  "deviceUrl": "http://<device-ip>:8080"
}
```

如果 `configured=false`，共享配置里还没有当前设备。设备配置保存在
`%USERPROFILE%\.ai-passport.json`（macOS/Linux：`~/.ai-passport.json`），
DSH 旧的 credentials 记录会自动迁移并保留作为回滚来源。
如果第一个安装的宿主不是 DSH，DSH 旧 credentials 只有等 DSH 首次启动后由 DSH 适配器补交；
设置页/配置摘要会显示 `pendingAdapters` 中的 DSH 待补交提示，不会静默丢弃旧 token。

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
/reload
```

仅当尚未配置设备且全机级首次引导 marker 尚未被占用时，安装后第一次 Kimi 会话才会尝试自动打开配网页。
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

配网页的实际地址会在后台服务启动后写入
`~/.kimi-code/agent-notice/setup-web.json` 的 `url` 字段；需要把地址发给用户时读取该字段。
`url` 可能带 `#cap=...` 本次 setup 服务会话凭据，必须完整返回（包含 fragment）；不要长期保存或转发给无关人员。

### 3.3 手动网络配对

如果已经有设备 IP，可以不用网页：

```bash
node <plugin-root>/setup.mjs --url http://<device-ip>:8080
```

这条命令只走只读 health/auth 验证、保存已有 token（可选 `--token`）并发送一次测试通知；
网络流程不会生成、改写或清除设备端 token。设备已设置 token 但本机尚未保存时，可用 `--token`
提供该 token；要启用、更换或清除设备 token 必须通过 USB 配网（设备保持开放时不需要 `--token`）。
`--clear` 只清除当前设备选择，保留已保存设备和 token；`--status` 打印共享配置摘要。
使用 `--token` 时 token 可能出现在 shell 历史或进程列表；优先使用配网页或共享配置。
旧版 `~/.kimi-code/agent-notice/config.json` 会被自动迁移到共享配置，文件保留作回滚。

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
~/.ai-passport.json          # 当前设备、已保存设备和 token（共享）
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

安装后启动新会话。仅当尚未配置设备且全机级首次引导 marker 尚未被占用时，首次 `SessionStart` 才会尝试自动打开配网页；否则用下面的命令手动打开：

```text
/agent-notice:setup
```

会话状态和 setup 描述符保存在 `CLAUDE_PLUGIN_DATA`，通常是：

```text
~/.claude/plugins/data/agent-notice/
```

设备配置与其他宿主共享 `~/.ai-passport.json`；旧版
`CLAUDE_PLUGIN_DATA/config.json` 会被迁移并保留。`setup-web.json` 的 `url`
可能带 `#cap=...`，返回给用户时必须保留完整 URL。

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

## 5. OpenClaw（实验性）

### 5.1 安装

```bash
openclaw plugins install "<Agent-Notice 的绝对路径>/openclaw-plugin" --force --accept-capabilities
openclaw plugins enable agent-notice
```

- `--force`：本地路径不算 ClawHub 源，不加会被拒。
- `--accept-capabilities`：批准插件读取会话的契约（`allowConversationAccess`）。
- 如果 `plugins.entries.agent-notice.enabled` 之前是 `false`，重新安装不会把它改回启用；`plugins enable` 不能省。
- 安装后运行 `openclaw agent-notice url` 取得配网页地址，并把地址返回给用户。

### 5.2 配置页

地址由插件按需启动的 loopback setup-server 提供，例如：

```text
http://127.0.0.1:<setup 端口>/passport#cap=<本次 setup 服务会话凭据>
```

不要猜端口，直接运行：

```bash
openclaw agent-notice url
```

插件不再在 Gateway 上注册 `/passport`：本机其他进程请求 Gateway 路由并收到带 `#cap` 的
重定向会绕过 setup-server 的会话能力保护。页面/API 只来自 `openclaw agent-notice url`
返回的 loopback setup-server 地址。插件未安装时 Gateway 仍可能返回自己的 Control UI 兜底页。
OpenClaw 运行在容器/远端 Gateway 时，本机回环地址和 USB/浏览器不在同一侧，不属于支持范围。

### 5.3 配置与迁移

插件不再自动发现或写入设备配置。设备和 token 保存在共享配置：

```text
~/.ai-passport.json
```

旧的 `~/.openclaw/agent-notice.json` 会在启动时作为迁移输入读取，文件保留。
也可以使用环境变量覆盖（URL 和 token 必须完整绑定）。只设 URL 或只设非空 token 都视为
未配置，并在设置页/CLI `status`/日志中显示警告；绝不会借用共享文件里另一台设备的 token：

```text
AGENT_NOTICE_DEVICE_URL=http://<device-ip>:8080
AGENT_NOTICE_TOKEN=            # 设备没设 token 就留空
```

仅当未配置且全机级 marker 尚未被占用时，首次 hook/启动才会按 marker 启动一次 setup 引导；否则用上面的 URL 命令手动打开。

### 5.4 卸载残留

```bash
openclaw plugins uninstall agent-notice --force
```

卸载后配置里可能还残留 `plugins.entries.agent-notice`，导致重装或 reload 报配置问题。清掉：

```bash
openclaw config unset plugins.entries.agent-notice
```

---

## 6. Hermes（实验性）

### 6.1 安装

优先通过 Hermes CLI 安装：

```bash
hermes plugins install <Agent-Notice 的绝对路径>/hermes-plugin
```

如果 CLI 不可用，把 `hermes-plugin/` 复制到 Hermes 用户插件目录下的 `agent-notice/`：

- 原生 Windows 默认：`%LOCALAPPDATA%\hermes\plugins\agent-notice/`
- POSIX 默认：`~/.hermes/plugins/agent-notice/`
- 设置了 `HERMES_HOME` 时：`%HERMES_HOME%\plugins\agent-notice/`（POSIX 为 `$HERMES_HOME/plugins/agent-notice/`）

然后在对应数据根的 `config.yaml`（原生 Windows 默认 `%LOCALAPPDATA%\hermes\config.yaml`，POSIX 默认 `~/.hermes/config.yaml`）的 `plugins.enabled` 里启用：

```yaml
plugins:
  enabled:
    - agent-notice
```

启动 Hermes 后自动加载。

### 6.2 配置优先级

从高到低：

```text
1. AGENT_NOTICE_DEVICE_URL + AGENT_NOTICE_TOKEN（完整 URL+token 绑定）
2. 共享 ~/.ai-passport.json 的当前设备
```

插件不再自动发现或写设备配置。Hermes 实际数据根由 `HERMES_HOME` 指定；
原生 Windows 默认 `%LOCALAPPDATA%\hermes`，POSIX 默认 `~/.hermes`。
旧的 `agent-notice.json`（包括 Windows 上遗留的 `~/.hermes/agent-notice.json`）
会迁移到共享配置并保留。

### 6.3 事件映射

```text
on_session_start  → idle（不上屏）
pre_llm_call      → running
post_llm_call     → done / error
on_session_end    → 移除
```

Hermes 没有独立的“turn end”hook，这里用 `post_llm_call` 表示完成，工具循环中可能提前变绿。

### 6.4 配网页与命令

Hermes 使用 **Python stdlib 实现的协议兼容 setup-server** 提供同一份 `/passport` 页面，
不依赖 Node 插件运行时。显式入口：

```text
/agent-notice setup       # 会话内斜杠命令
hermes agent-notice setup # CLI 子命令
/agent-notice status      # 只读共享配置摘要（不显示 token）
/agent-notice migrate     # 重试旧配置迁移
```

命令会按需启动本机 loopback setup-server 并返回带 `#cap=...` 的地址，需要完整交给用户。
仅当未配置设备且全机级首次引导 marker 尚未被占用时，首个会话 hook 才会尝试自动打开配网页；否则用上面的命令手动打开。`register(ctx)` 不阻塞启动。
WSL2、Docker、Termux、SSH 远端和远端 Gateway 不共享用户目录、USB 与系统浏览器，
必须明确拒绝本机共享流程。

---

## 7. Codex

ChatGPT 桌面版（自带 Codex）或 Codex CLI 0.177+，Node.js 18+ 在 `PATH` 中。

接入以 **Codex 插件包**形式提供：`codex-plugin/` 本身是插件（清单在
`.codex-plugin/plugin.json`，事件来自随包的 `hooks/hooks.json`），仓库根目录的
`.agents/plugins/marketplace.json` 把它登记为本地 marketplace `agent-notice`。
不再向 `~/.codex/hooks.json` 写用户级 hook。

### 7.1 安装

在仓库根目录执行：

```bash
node codex-plugin/install.mjs
```

脚本依次：

1. 注册本地 marketplace（`codex plugin marketplace add <仓库根目录>`，已注册则跳过）；
2. 安装插件 `agent-notice@agent-notice`（已安装则跳过）；
3. 通过 Codex 自己的 app-server RPC 授予插件 hook 信任（`initialize` → `hooks/list` 取 `key` 与 `currentHash` → `config/batchWrite` 写入 `hooks.state.<key>.trusted_hash` → 再次 `hooks/list` 确认 `trustStatus == trusted`）。插件 hook 默认是 `untrusted`，Codex 会静默丢弃未信任的 hook；ChatGPT 桌面版在插件详情页提供「全部信任」，设置里的「钩子」页也能看到这些 hook；
4. 迁移：如果旧版曾把 handler 写进 `~/.codex/hooks.json`，把它们删掉（先备份为 `hooks.json.bak`），避免同一事件触发两次。

信任结果保存在 `~/.codex/config.toml` 的 `[hooks.state."agent-notice@agent-notice:hooks/hooks.json:…"]`。脚本需要找到 `codex` 可执行文件；找不到时用 `CODEX_BIN` 指定路径。安装完成后插件会出现在 ChatGPT 的插件页；如果没有看到，重启 ChatGPT 应用。

也可以完全不用终端，在 ChatGPT 桌面版里手动安装（截图见 [codex-plugin/README.md](../codex-plugin/README.md#手动安装chatgpt-桌面版)）：

1. **插件** → 右上角**添加** → **添加插件市场**，来源填仓库的绝对路径（例如 `D:\Project\AI-passport\Agent-Notice`），点**添加市场**；
2. 在插件列表里点 **Agent Notice** 右侧的 **+** 安装；
3. 进入插件详情页，点**全部信任**（4 个 hook 必须信任后才会运行）；
4. 新建会话或继续一个旧会话，发送任意消息；仅当尚未配置设备且全机级首次引导 marker 尚未被占用时，安装后的第一条 hook 事件才会尝试自动打开 `/passport` 配置页；否则用下面的命令手动打开。

要清理 Codex 侧安装，用 `node codex-plugin/uninstall.mjs`：它还会清掉 marketplace 注册、`[hooks.state]` 信任记录、插件缓存和 `~/.codex/agent-notice/`；加 `--keep-data` 只保留旧版 `config.json`。它不会修改共享的 `~/.ai-passport.json`，其他宿主仍可能继续使用该设备。ChatGPT 插件页的卸载只会删掉插件条目和缓存，上述残留不会自动清。

### 7.2 配置设备

插件自带 `/passport` 配置页：`setup-web.mjs` 使用 shared 的 setup-server，页面是生成到 `codex-plugin/setup-page/` 的静态文件，随插件包分发。

- **未配置且全机级首次引导 marker 尚未被占用时**，安装/更新后的第一条消息（新会话或旧会话里发都行）会在系统浏览器打开配置页，用 USB-C 数据线连接设备即可配网或保存地址；
- 想再次打开：在仓库根目录运行 `node codex-plugin/setup-web.mjs --open`；
- 也可以不用页面，做显式网络配对（只读验证 + 保存已有 token）：

```bash
node codex-plugin/setup.mjs --url http://<device-ip>:8080 --token <token>
node codex-plugin/setup.mjs --clear
```

`setup.mjs --token` 会让 token 出现在进程参数/命令历史中；优先使用配网页或共享配置。

设备配置保存在共享的 `~/.ai-passport.json`；旧版 `~/.codex/agent-notice/config.json`
会被迁移并保留。插件不再自动扫描 `/24` 或自动写入宿主配置。环境变量必须成对使用：

```text
AGENT_NOTICE_DEVICE_URL=http://<device-ip>:8080
AGENT_NOTICE_TOKEN=            # 设备没设 token 就留空
AGENT_NOTICE_NO_OPEN=1         # 跳过自动打开浏览器（CI / 测试用）
```

`CODEX_HOME` 覆盖 `~/.codex`，`AGENT_NOTICE_HOME` 覆盖数据目录 `~/.codex/agent-notice/`。
该目录仍保存 `state.json`、`setup-web.json`、daemon 的 `daemon.pid` 与旧 `config.json` 等；
首次引导 marker 现在是全机器级的 `~/.ai-passport/onboarding.json`。

### 7.3 事件映射

| Codex 事件 | 看板状态 |
| --- | --- |
| `SessionStart` | 空闲（不上屏） |
| `UserPromptSubmit` | 运行中（橙色） |
| `Stop` | 完成（绿色） |
| `Interrupt` | 空闲（不上屏） |

- 会话标签：第一条 `UserPromptSubmit` 的 `prompt`，最多 11 个字符，之后不会覆盖。
- 项目名：`cwd` 的最后一段（`\` 与 `/` 都识别）。
- Codex 没有错误 hook，也没有 `SessionEnd`；`Stop` 之后按看板规则保留 15 分钟。

### 7.4 限制

- **Windows 上 hook 命令不能带引号**：Codex 按空格拆命令行且不剥引号；插件 hook 用 `node ${PLUGIN_ROOT}/hooks/agent-notice.mjs`，插件缓存路径含空格时无法执行——目前不支持这种安装路径。
- 没有错误事件，也没有 `SessionEnd`：`Stop` 无法区分成功和失败，插件无法把某次会话标成失败。
- 标签只能取第一条 prompt；Codex hooks 不暴露会话标题。
- 子 Agent 的事件也会经过 hooks；Codex 的 `SessionStart` 没有 Claude 那样的 `agent_id` 标记，目前无法区分，主会话与子会话会各自占一行。

### 7.5 验证

先跑单测：

```bash
node --test codex-plugin/test/core.test.mjs
```

再发起一个真实 Codex 会话，检查：

```text
~/.codex/agent-notice/state.json
~/.codex/agent-notice/config.json
~/.ai-passport.json
```

`state.json` 应在会话后存在并随 `UserPromptSubmit` / `Stop` 更新；设备上应出现 `Codex/项目`。如果插件已安装但 `state.json` 不更新，按「排障」检查 `~/.codex/config.toml` 中的 `[hooks.state."agent-notice@agent-notice:hooks/hooks.json:…"]` 是否带 `trusted_hash`（未信任的 hook 会被静默丢弃），以及安装后是否重启过 ChatGPT 桌面版。

旧版本已在 ChatGPT 桌面版与 Codex CLI 上验证安装、hook 信任、会话状态和 daemon 推送；新版共享配置/配对内核、旧配置迁移、setup 服务的 API 安全与页面由自动化测试覆盖。新版流程（含真实宿主与真机 USB）尚未重新完成端到端真机验收；旧版本的自动发现已移除。

---

## 8. 设备 HTTP API

所有请求默认发往：

```text
http://<device-ip>:8080
```

设备在局域网内，不需要云端。

### 8.1 健康与状态

```bash
curl http://<device-ip>:8080/api/v1/health
curl http://<device-ip>:8080/api/v1/status
curl -H 'X-Passport-Token: <token>' http://<device-ip>:8080/api/v1/auth
```

`/health` 返回固件版本、`apiVersion`（当前为 `2`）、`deviceId`、`tokenState`、
`tokenRequired`、Wi-Fi 状态和 IP。
`/status` 返回电量、电压和串口状态。
`/auth` 是只读的 token 验证端点：匹配或设备开放返回 `200`，缺失/错误返回 `401`，
token 读取失败返回 `503`；不会发送通知。
`/health` 和 `/status` 不需要 token；缺少 `apiVersion`/`deviceId`/`tokenState` 的旧固件
不支持共享配网。

### 8.2 发送通知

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

`POST /api/v1/notify` 成功入队返回 `202`。通知队列固定为 8 条，不会丢弃旧通知；
队列满时 HTTP 返回 `503`，串口 `notify` 返回 `{"ok":false,"error":"queue full"}`。

### 8.3 推送会话看板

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
| `project` | 项目名取 `cwd` 的最后一段，同时识别 `\` 与 `/`，所以 Windows 与 POSIX 路径行为一致 |
| `session` | 会话标签；平台标题优先，其次首条用户 prompt，建议不超过 11 个字符 |
| `state` | `running` / `done` / `error`；`idle` 会被隐藏 |
| `id` | 可选，用于去重 |

设备限制：

- 每个 source 最多 8 个会话
- 最多 8 个 source
- 合并后最多显示 16 个会话（宿主推送前和固件合并时都会按排序截断，不会累积）
- 8 个来源槽全满时，新 source 的推送会被拒绝（返回 `tracked:false`），不会挤掉活跃来源；等某个来源 20 秒 TTL 到期释放槽位后再接纳
- 请求体最大 2048 字节
- 每个 source 20 秒没有推送会被淘汰
- 建议每 5 秒推送一次全量快照

`source` 相同的快照会覆盖该 source 的上一份；不同 source 会合并，不会互相覆盖。

`POST /api/v1/sessions` 返回 `202` 与 `{ ok, source, tracked, count }`。来源槽已满时，新来源得到 `tracked:false`、`count:0` 和 `reason:"source slots full"`；已有来源仍可正常更新，等某个来源 20 秒 TTL 到期后再接纳新来源。

设备上的会话页最多显示 16 条、Agent 统计页最多显示 8 个来源；内容超出一屏时用上下键滚动。两个页面都按实际条目按需创建 LVGL 行，切页时会释放另一页的行。

### 8.4 Token

如果设备设置了 token，`/api/v1/notify` 和 `/api/v1/sessions` 必须带：

```text
X-Passport-Token: <token>
```

`/api/v1/health` 和 `/api/v1/status` 不需要 token。
`/api/v1/auth` 检查设备 token。token 必须是 1–79 字节可见 ASCII（`0x21`–`0x7E`）；
设备没有设置或清除 token 的 HTTP 端点，只能通过 USB 串口的 `config.set`/`token.clear`
操作。网络配对只读验证已有 token。`tokenState: "error"` 时受保护接口返回 `503`，
不会退化为开放访问；缺失或错误的 token 返回 `401`。

---

## 9. 状态映射

| 事件 | 看板状态 |
| --- | --- |
| DSH `turn/start` / Kimi `TurnStarted` / Claude `UserPromptSubmit` / OpenClaw `before_agent_run` / Hermes `pre_llm_call` / Codex `UserPromptSubmit` | `running` |
| DSH turn completed / Kimi `Stop` / Claude `Stop` / OpenClaw 已结算 lifecycle `end` / Hermes `post_llm_call` / Codex `Stop` | `done` |
| DSH error / Kimi `StopFailure` / Claude `StopFailure` / OpenClaw 已结算 lifecycle `error` / Hermes 失败 | `error` |
| 未开始、中止、中断、空闲 / Claude `SessionStart` / OpenClaw `session_start` / Hermes `on_session_start` / Codex `SessionStart` / `Interrupt` | `idle`，不上屏 |

OpenClaw 的 `before_agent_run` / `agent_end` 是 attempt 级 hook，只在 `running` 和标签
刷新中使用；终态必须等 lifecycle 事件的 `executionSettled === true`。等待子任务的
yield end 保持 `running`，避免长会话反复出现 done → running → done。

`done` 不会自动变成 `idle`。插件会保留它，直到：

- 保留期到期：`done` / `error` 保留 15 分钟，`running` 保留 2 小时（宿主侧统一，
  见 `packages/shared/src/board.mjs`）；
- Kimi `SessionEnd` / Claude `SessionEnd` / Hermes `on_session_end`；
- 新的快照替换它。

`idle` 永不上屏：既不进入快照，也不参与保留。

---

## 10. 验证清单

安装完成后，只检查当前宿主及实际安装的宿主；不要为了满足清单去安装其余插件。

- [ ] 当前要使用的宿主插件已安装并启用（DSH / Kimi Code / Claude Code / OpenClaw / Hermes / Codex 中对应一项）
- [ ] 设备已刷入 Agent Notice 0.4.6 或更高版本固件
- [ ] 设备已连接 2.4 GHz Wi-Fi
- [ ] `GET /api/v1/health` 返回 `ok: true`、`apiVersion: 2`，且 `tokenState`/`tokenRequired` 与设备状态一致
- [ ] 若走共享配置/配网页流程：当前宿主的配网页已在系统浏览器打开过，共享配置
      `%USERPROFILE%\.ai-passport.json`（POSIX：`~/.ai-passport.json`）中 `activeDeviceId` 指向设备，
      且 `/passport/api/config` 不返回明文 token
- [ ] 若只用 CLI 显式网络配对或完整环境变量覆盖：配对命令成功，或 `AGENT_NOTICE_DEVICE_URL`/
      `AGENT_NOTICE_TOKEN` 成对设置（开放设备也需显式空 token），没有半截覆盖警告，
      且设备 `/api/v1/auth` 返回 `200`（或预期状态）
- [ ] 当前宿主的旧配置文件（如果存在）已迁移并保留；未安装宿主的旧文件无需检查
- [ ] `/passport` 页面能打开（地址里的 `#cap=...` 未截断），显示的是本插件页面
- [ ] 发起一个真实会话，看板出现 `Agent/Project`
- [ ] 会话结束后状态变为 `done`，颜色为绿色
- [ ] 如果安装了多个宿主并同时运行，看板不闪烁

以下宿主专属项仅在实际安装该宿主时检查：

- [ ] Claude Code：`CLAUDE_PLUGIN_DATA` 下生成了 `state.json`（实验性）
- [ ] OpenClaw：`openclaw agent-notice url` 能打印本机 loopback 地址，Gateway 日志没有插件加载报错
- [ ] Hermes：对应数据根的 `config.yaml` 中 `plugins.enabled` 含 `agent-notice`，hook 无异常；`/agent-notice setup` 能返回配网页地址
- [ ] Codex：发起真实会话后 `~/.codex/agent-notice/state.json` 已生成并更新
- [ ] Codex：共享配置中有当前设备，或设置了完整 URL+token 环境变量
- [ ] Codex：设备显示 `Codex/项目`

### 10.1 自测命令

改动共享实现或插件后，在仓库根目录跑：

```bash
node --test packages/shared/test/protocol.test.mjs packages/shared/test/golden.test.mjs \
  packages/shared/test/device-config.test.mjs packages/shared/test/setup-server.test.mjs
node --test dsh-plugin/test/setup-service.test.mjs kimi-code-plugin/test/core.test.mjs \
  claude-code-plugin/test/core.test.mjs codex-plugin/test/core.test.mjs \
  openclaw-plugin/test/board.test.mjs openclaw-plugin/test/discover.test.mjs \
  openclaw-plugin/test/setup-route.test.mjs
(cd hermes-plugin && PYTHONPATH=. python -m unittest discover -s test)
python packages/conformance/run_hermes.py --strict
node packages/shared/build.mjs --check
```

`--check` 只校验不写文件：插件里的 `shared/` 或生成页面与 `packages/shared/` 不一致时退出码为 1，
此时用 `node packages/shared/build.mjs` 重新生成。

---

## 11. 排障

| 现象 | 检查 | 处理 |
| --- | --- | --- |
| 配网页显示 “Web Serial 需要在本机地址打开” | 是否在 DSH 内置浏览器 | 改用系统 Chrome/Edge |
| DSH 端口上的 `/passport` 打开是 401 或打不开 | 是否用了 DSH Web 地址而不是插件配网服务 | DSH 插件必须加载；用 `passport_setup` 或设置页按钮，并打开工具返回的 `127.0.0.1:<setup-port>` URL。工具不出现时重载 `@local/passport-dsh` |
| `/passport` 打开却是 OpenClaw 的 Control UI | 仍在访问 Gateway 路由；插件已不再注册该路由 | 用 `openclaw agent-notice url` 打印本机 loopback setup-server 地址并完整打开（保留 `#cap=`）；检查 `plugins.entries.agent-notice.enabled` |
| 配网页 API 返回 401 `CAPABILITY_REQUIRED` | 是否直接打开基础 URL、截掉了 `#cap=...` 或复制的是旧描述符 | 从宿主设置/命令重新打开；不要从日志手拼地址 |
| 页面提示“本机共享配网不支持当前环境” | 是否在 WSL2 / SSH / 容器 / Termux / 远端 Gateway | 在宿主、USB 和浏览器同一登录环境中运行；不要把共享文件写到 WSL/容器内当作已就绪 |
| token 不一致（401）| 设备 `deviceId` 相同但本地 token 被拒绝 | 在配网页重新输入正确 token，或通过 USB 重新生成/清除；不要删除共享文件后重试 |
| 设备开放但本地仍有 token | `tokenRequired=false` | 页面确认“接受开放模式并清空本地 token”，或通过 USB 重新启用 token |
| 看板没有内容 | 是否只推了 `idle` | 推 `running` / `done` / `error` |
| 看板 20 秒后消失 | source 是否停止推送 | 保持 5 秒心跳 |
| 401 invalid token | 请求是否带 `X-Passport-Token` | 加正确 header；如确需关闭 token，只能在 USB 配网/串口流程中显式执行 `token.clear` |
| 413 body too large | 请求体是否超过 2048 字节 | 减少 session 数量或缩短标签 |
| Kimi 重装报 `EBUSY` | daemon 是否占用插件目录 | 先 `daemon.mjs --stop` 再重装 |
| Kimi hook 5 秒超时 | 插件版本是否过旧 | 更新插件；推送由 daemon 负责 |
| Codex 插件 hook 装了但没反应 | `~/.codex/config.toml` 的 `[hooks.state."agent-notice@agent-notice:…"]` 是否带 `trusted_hash`；安装后是否重启过 ChatGPT 桌面版 | 未信任的 hook 会被 Codex 静默丢弃；重新运行 `node codex-plugin/install.mjs` 授予信任，再重启应用 |
| setup 服务一直不退出 | 页面是否已关、插件是否已卸载 | DSH 的进程内 setup 服务随插件卸载或 DSH 退出而关闭；其余 JS 宿主的独立 setup 进程在 30 分钟无请求、插件文件被删除后 ≤5 秒或进程结束时退出；Hermes Python setup 服务在 30 分钟空闲后退出；都不是就先怀疑旧版本 |
| 配网页关掉后串口仍被占用 | 配置页是否还开着、后端是否已经停了 | 配置页在连续 3 次健康检查失败后会主动断开串口；否则先关页面或结束 setup 进程，再重连 |
| `/agent-notice:setup` 很慢 | Kimi 模型首 token 延迟 | 看 Kimi 日志；插件脚本只占约 1 秒 |
| 设备离线 | `health` 是否可达 | 检查 Wi-Fi、IP、防火墙 |

---

## 12. 给用户的回复模板

### 安装完成后

```text
插件已安装。设备状态：<固件 0.4.6+？/ Wi-Fi 已配？/ 已配对？>；待完成：<缺失步骤>。
配网页地址：<setup-url>（包含 #cap= 时不要删掉）。
请用 USB-C 数据线连接设备，然后在系统 Chrome/Edge 中完成需要的配网/配对步骤。
Wi-Fi 密码只会在配网页和 USB 串口之间传递，不会发给我。
```

### 设备未配置

```text
插件正常，但设备还没有保存地址。请打开 DSH 设置 → AI Passport，
在 Kimi Code / Claude Code 中执行 /agent-notice:setup，
或在 OpenClaw 中运行 openclaw agent-notice url 后打开那个地址。
Hermes 中执行 /agent-notice setup（或终端 hermes agent-notice setup）打开配网页。
Codex 的配置页会在未配置且全机级 marker 尚未被占用时，按安装后的第一条消息自动打开；
也可以用 node codex-plugin/setup-web.mjs --open 重新打开，或运行 node codex-plugin/setup.mjs --url ... 做显式网络配对。
```

### 验证完成

```text
已验证：设备已刷入 Agent Notice 0.4.6+ 固件，已连接 2.4 GHz Wi-Fi 并配对成功，
插件已连接，看板能显示 running/done/error。
Wi-Fi 密码没有进入对话或日志。
```

---

## 13. 仓库地图

```text
AGENTS.md             各宿主 AI Agent 的安装提示词
dsh-plugin/           DSH Host 插件、配网页、工具
kimi-code-plugin/     Kimi Code 插件、hooks、setup 服务、daemon
claude-code-plugin/   Claude Code 插件、hooks、setup 服务、daemon（实验性）
openclaw-plugin/      OpenClaw 插件、按需本机 setup 服务（不注册 Gateway /passport 路由）
hermes-plugin/        Hermes Python 插件、hooks、协议兼容 setup-server 与生成的配网页
codex-plugin/         Codex 插件包：hooks、安装/信任、配置页、设备配置
.agents/plugins/marketplace.json 本地 Codex marketplace 索引（插件路径 ./codex-plugin）
packages/shared/      看板、协议、共享设备配置/迁移/配对内核、设置服务器、daemon 的共享实现
packages/conformance/ 宿主无关的看板用例（Hermes 一侧由 Python runner 复跑）
.github/workflows/    CI
firmware/             固件补丁与构建说明
setup/                独立设备设置：刷机、Wi-Fi、固件产物
assets/               设备照片
```

各插件里的 `shared/` 是 `packages/shared/src/` 的副本，由
`node packages/shared/build.mjs` 复制过去，不要直接改副本。

`setup/` 下的 `index.html`、`app.js`、`style.css` 是生成产物，源在
`packages/shared/src/web/`；刷机页的固件产物来源提交记录在
`setup/flasher/firmware/BUILD.txt`。

固件源码与完整历史在：

```text
DHLlib/AI-Passport-Firmware
```

插件与固件产物在：

```text
DHLlib/Agent-Notice
```
