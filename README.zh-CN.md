<p align="right">
  <strong>简体中文</strong> · <a href="README.md">English</a>
</p>

<p align="center">
  <img src="dsh-plugin/icon.svg" width="72" alt="Agent Notice 图标">
</p>

<h1 align="center">Agent Notice</h1>

<p align="center">
  <strong>给你的 Agent 一块小小的状态看板。</strong><br>
  不用打开电脑，也能知道哪个项目、哪个会话正在运行、已完成或失败。
</p>

<p align="center">
  <a href="#快速开始"><img alt="本地烧录页" src="https://img.shields.io/badge/install-local%20flasher-5eead4?style=flat-square"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square"></a>
  <a href="firmware/README.md"><img alt="Firmware: ESP-IDF 5.5.3" src="https://img.shields.io/badge/firmware-ESP--IDF%205.5.3-blue?style=flat-square"></a>
  <a href="dsh-plugin/README.md"><img alt="DSH 插件" src="https://img.shields.io/badge/DSH%20plugin-0.4.1-5eead4?style=flat-square"></a>
  <a href="kimi-code-plugin/README.md"><img alt="Kimi Code 插件" src="https://img.shields.io/badge/Kimi%20Code%20plugin-0.1.18-7c3aed?style=flat-square"></a>
  <a href="claude-code-plugin/README.md"><img alt="Claude Code 插件" src="https://img.shields.io/badge/Claude%20Code%20plugin-0.1.1-f59e0b?style=flat-square"></a>
  <a href="openclaw-plugin/README.md"><img alt="OpenClaw 插件" src="https://img.shields.io/badge/OpenClaw%20plugin-0.1.2-0ea5e9?style=flat-square"></a>
  <a href="hermes-plugin/README.md"><img alt="Hermes 插件" src="https://img.shields.io/badge/Hermes%20plugin-0.1.1-14b8a6?style=flat-square"></a>
  <a href="codex-plugin/README.md"><img alt="Codex 插件" src="https://img.shields.io/badge/Codex%20plugin-0.1.2-94a3b8?style=flat-square"></a>
  <a href="firmware/README.md"><img alt="设备：ESP32-C3" src="https://img.shields.io/badge/device-ESP32--C3-orange?style=flat-square"></a>
</p>

<p align="center">
  <a href="#快速开始"><strong>本地安装</strong></a> ·
  <a href="#支持的-agent">支持的 Agent</a> ·
  <a href="AGENTS.md">Agent 提示词</a> ·
  <a href="docs/AGENT-GUIDE.md">Agent 教程</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="firmware/README.md">固件</a> ·
  <a href="dsh-plugin/README.md">DSH 插件</a> ·
  <a href="kimi-code-plugin/README.md">Kimi Code 插件</a> ·
  <a href="claude-code-plugin/README.md">Claude Code 插件</a> ·
  <a href="openclaw-plugin/README.md">OpenClaw 插件</a> ·
  <a href="hermes-plugin/README.md">Hermes 插件</a> ·
  <a href="https://github.com/DHLlib/Agent-Notice/issues">Issues</a>
</p>

---

<p align="center">
  <img src="assets/device-sessions.jpg" width="300" alt="设备上的会话看板，按 Agent 与项目分组">
  <img src="assets/device-agents.jpg" width="300" alt="设备上的 Agent 统计页">
</p>

<p align="center">同一块 240×320 屏幕上的两个页面：<b>会话看板</b>与 <b>Agent 统计</b>。</p>

**Agent Notice** 是一个本地优先的小型伴侣，面向 [DeepSeek Harness](https://github.com/deepseek-ai)、[Kimi Code](https://github.com/MoonshotAI/kimi-code)、[Claude Code](https://code.claude.com/)、[OpenClaw](https://openclaw.ai/)、[Hermes](https://hermesagent.com/) 和 [Codex](https://openai.com/codex/)。它把 Agent 的活动变成一块 240×320 的桌面看板，一眼就能看懂：

- 按项目分组展示会话；
- 显示会话标题的前 11 个字符；
- 运行中为橙色，已完成为绿色，失败为红色；空闲会话不上屏；
- 通过局域网推送状态变化，不传 Assistant 的完整回复。

左边是**会话看板**：每个来源占一行 `Agent/Project`，下面是会话标题和状态——DSH、Kimi Code、OpenClaw 可以同时出现在一屏。右边是 **Agent 统计**：按来源统计运行 / 完成 / 失败的数量，以及最近一次上报距今多久（`刚刚` 表示正在持续上报），哪个来源掉线一眼就能看出来。两个页面内容超出屏幕时都可以上下滚动。

它运行在开源硬件 **[FoloToy AI Passport](https://github.com/FoloToy/ai-passport)** 上，由 DeepSeek Harness、Kimi Code、Claude Code、OpenClaw、Hermes 和 Codex 的宿主插件，以及一个固件补丁组成。

> 这是一个独立的社区项目。FoloToy AI Passport 是另一个开源项目，本仓库与 FoloToy 没有隶属关系。

## 支持的 Agent

| Agent | 状态 | 接入 |
| --- | --- | --- |
| **DeepSeek Harness (DSH)** | ✅ 已验证 | [`dsh-plugin/`](dsh-plugin) |
| **Kimi Code** | ✅ 已验证 | [`kimi-code-plugin/`](kimi-code-plugin) |
| **Claude Code** | ⚠️ 实验性 | [`claude-code-plugin/`](claude-code-plugin) |
| **OpenClaw** | ⚠️ 实验性 | [`openclaw-plugin/`](openclaw-plugin) |
| **OpenAI Codex** | ✅ 已验证 | [`codex-plugin/`](codex-plugin) |
| **Hermes** | ⚠️ 实验性 | [`hermes-plugin/`](hermes-plugin) |

状态表示宿主支持成熟度；各项验证的范围见下方说明。

在共享设备配置/setup-server 改造之前，DeepSeek Harness、Kimi Code、OpenClaw 和 Codex 在固件 **0.4.4** 上完成过端到端验证：会话追踪、`Agent/项目` 分组、运行/完成/失败颜色、宿主提供时的 `/passport` 配网页，以及多 Agent 看板合并。OpenClaw 插件曾在真实 OpenClaw 宿主中安装并完成验证：插件安装、局域网自动发现、看板推送，以及由 Gateway 提供的 `/passport` 配网页。Codex 曾在 ChatGPT 桌面版中完成验证：hook 安装、hook 信任授予、真实会话在看板上出现并由运行中变为完成、以及 daemon 推送到设备。Claude Code 和 Hermes 为实验性支持：状态机与 hook 适配已测试，但尚未在真实宿主中加载验证。固件 **0.4.5** 将看板扩展到 8 个来源 / 16 个会话，8 个来源槽全满时拒绝新来源而不是挤掉活跃来源，并让两个看板页面都支持滚动；容量、来源准入、TTL 回收和滚动均已在真机验证。新的共享配置、迁移、配对 token 状态机和 setup-server 安全由自动化测试覆盖，尚未在真实宿主与真机 USB 上重新端到端验收。

固件 **0.4.6** 增加共享设备配置所需的设备协议：`apiVersion: 2`、稳定的 `deviceId`、fail-closed 的 `tokenState`/`tokenRequired`、只读 `/api/v1/auth`、串口 `token.clear` 和显式的队列满错误。固件宿主测试与 ESP-IDF 5.5.3 构建已通过，`setup/flasher/` 中的固件产物和 `firmware/agent-notice.patch` 已同步到 0.4.6；但新配网流程在真实宿主、浏览器 Web Serial 和真机上的验收仍待完成。

其他 Agent runtime 可以通过新增宿主插件、并向设备 HTTP API 发送相同的快照来接入；在硬件上验证之前，不会标记为已验证。固件最多保留 **8 个来源**、整板 **16 个会话**、每个来源 **8 个会话**（`AGENT_NOTIFY_SOURCE_MAX 8`、`AGENT_NOTIFY_SESSION_MAX 16`、`AGENT_NOTIFY_SOURCE_SESSIONS 8`），静默超过 20 秒的来源会被丢弃。六个已支持的 runtime 可以同时在线；8 个来源槽全满时，新来源会被拒绝，不会挤掉活跃来源。

> **AI Agent：** 如果用户要求你安装 Agent Notice，请先读 [`AGENTS.md`](AGENTS.md)，按自己所在宿主的章节执行；完整的配网、API、验证和排障见 [`docs/AGENT-GUIDE.md`](docs/AGENT-GUIDE.md)。

## 为什么做这个

一张通知卡片对 240×320 的屏幕来说太大了，一段会话摘要更糟。

Agent Notice 只回答一眼需要知道的问题：

```text
AGENT                        2 运行
DSH/human
  kimi 和 deep               运行
DSH/AI-passport
  还没刷到COM3                运行
Kimi Code/login-page
  把登录页改成分栏             完成
Kimi Code/payments
  修复支付回调                 失败
```

没有 "task complete" 横幅，不重复平台名，不堆大段文字。只有 `Agent/项目`、会话，以及清晰的任务状态。

## 工作原理

```text
DSH / Kimi Code / Claude Code / OpenClaw / Hermes / Codex 事件
      │
      ▼
宿主插件 ── Agent/项目 快照 ── Wi-Fi ──► AI Passport
      │                                      │
      │                                      ├─ 240×320 看板
      └─ /passport 配网页 ◄── USB Web Serial ┘
```

宿主插件监听会话生命周期事件：

| 事件 | 看板状态 |
| --- | --- |
| DSH `turn/start` / Kimi `TurnStarted` / Claude `UserPromptSubmit` / OpenClaw `before_agent_run` / Hermes `pre_llm_call` / Codex `UserPromptSubmit` | `running`（橙色） |
| DSH `turn/end` 且完成 / Kimi `Stop` / Claude `Stop` / OpenClaw 已结算 lifecycle `end` / Hermes `post_llm_call` / Codex `Stop` | `done`（绿色） |
| DSH 错误/阻塞 / Kimi `StopFailure` / Claude `StopFailure` / OpenClaw 已结算 lifecycle `error` / Hermes 失败 | `error`（红色） |
| 中止、中断或从未开始 / Claude `SessionStart` / OpenClaw `session_start` / Hermes `on_session_start` / Codex `SessionStart` / `Interrupt` | 隐藏的 `idle` |

OpenClaw 的 `before_agent_run` / `agent_end` 是 attempt 级 hook；只有 lifecycle 事件的
`executionSettled: true` 才算终态。等待子任务或后台结果的 yield end 保持 `running`。

项目名取会话 `cwd` 的最后一段路径（按 `\` 和 `/` 两种分隔符切分，Windows 与 POSIX 路径表现一致）；会话标签优先使用平台会话标题，没有标题时使用首条真实用户消息，并截断到 11 个字符。子 Agent 会话会被排除。每组渲染为 `Agent/项目`。

## 快速开始

设备设置不依赖任何 Agent。只需要 Chrome 或 Edge，以及一根 USB-C **数据线**。

### 1. 打开独立设置页

在仓库目录运行：

```bash
node setup/serve.mjs
```

启动器会打印并自动打开：

```text
http://127.0.0.1:8790/
```

没有 Node.js 时用 Python 兜底：

```bash
python -m http.server 8790 --bind 127.0.0.1 --directory setup
# 然后手动打开 http://127.0.0.1:8790/
```

`setup/` 也可以直接发布成静态 HTTPS 站点；Web Serial 在 HTTPS 和 localhost 都可用。

### 2. 刷机并连接 Wi-Fi

1. 点击 **打开刷机页**，用 USB-C **数据线**连接 AI Passport，选择 USB JTAG/串口。
2. 保持连接，直到设备重启。
3. 回到设置页，点击 **连接设备**，填写 2.4 GHz SSID 和密码。
4. 等待设备返回 IP 地址。

烧录页会写入 bootloader、分区表和应用程序；不会擦除 NVS，所以 Wi-Fi 设置可以保留。ESP Web Tools 已经内置在 `setup/flasher/esp-web-tools/`，页面不依赖 CDN。Wi-Fi 密码只在浏览器和设备 USB 串口之间传递，不经过任何 Agent 或模型。

### 3. 共享设备配置与配对

六个宿主现在共用同一份本机设备配置 `%USERPROFILE%\.ai-passport.json`（macOS/Linux 为 `~/.ai-passport.json`）和同一套配对规则，不再由宿主自动扫描 `/24` 或自动写入私有配置。每个宿主按需启动自己的 loopback setup-server，提供由 `packages/shared/src/web` 生成的同一份 `/passport` 配网页（Hermes 用 Python 实现协议兼容的 setup-server，页面资源仍来自同一份源）。页面提供【识别 COM】和【网络扫描】：串口配网必须由用户点击触发浏览器串口选择器，网络配对只验证/保存设备已有 token。旧固件（缺少 `apiVersion`/`deviceId`/`tokenState`）需要先升级。新的共享配置/配对流程已由自动化测试覆盖，但尚未在真实宿主和真机 USB 上完成端到端验收。

<details>
<summary>或者从源码编译固件</summary>

把固件补丁应用到 FoloToy AI Passport 的 checkout：

```bash
git clone https://github.com/FoloToy/ai-passport.git
cd ai-passport
git apply /path/to/Agent-Notice/firmware/agent-notice.patch
idf.py set-target esp32c3
idf.py build
```

只烧录应用分区（保留 NVS 中的 Wi-Fi 凭据）：

```bash
esptool.py --chip esp32c3 -p COM3 -b 460800 \
  write_flash 0x10000 build/FoloToy-AI-Passport.bin
```

准确的基线提交、构建环境和 HTTP 协议见 [firmware/README.md](firmware/README.md)。

</details>

### 4. 安装宿主插件

#### DeepSeek Harness

用 DSH profile 工具安装 [`dsh-plugin/`](dsh-plugin) bundle，然后打开 **DSH 设置 → AI Passport**，点击 **在系统浏览器打开配置页**；也可以让 Agent 调用 `passport_setup`。插件会启动自己的本地 setup 服务，并打开类似下面的地址：

```text
http://127.0.0.1:<setup-port>/passport
```

不要打开 DSH 自己端口上的 `/passport`：它需要 DSH 会话，在系统浏览器里会返回 401。请用桌面版 Chrome 或 Edge 打开插件的 setup 服务地址（若带 `#cap=...` 必须保留），那里才能使用 Web Serial。用 USB 连接设备、加入 2.4 GHz Wi-Fi 后，配对结果写入共享的 `~/.ai-passport.json` 供所有宿主使用；旧 DSH credentials 记录会被迁移并保留。

#### Kimi Code

需要 Kimi Code 2.7+，Node.js 18+ 在 `PATH` 中：

```text
/plugins install <kimi-code-plugin 的绝对路径>
/plugins enable agent-notice
/reload
```

启动一个 Kimi Code 会话。仅当尚未配置设备且全机器级首次引导 marker 尚未被占用时，安装/更新后的首次会话才会启动 `/passport` 配网页并在浏览器打开一次；多个宿主安装在同一台机器上也只弹一次。如果页面没有自动打开，用下面的命令手动打开。不需要安装 DSH。

之后重新打开配网页：

```text
/agent-notice:setup
```

它会结束旧 setup 服务、在后台启动新服务、打开浏览器，然后立即返回。

手动兜底：

```bash
node kimi-code-plugin/setup-web.mjs --open
```

也可以直接从 CLI 配置设备地址：

```bash
node kimi-code-plugin/setup.mjs --url http://<device-ip>:8080
```

Hooks 在本机运行，项目/会话状态保存在一个文件里，由每 5 秒运行一次的 daemon 推送完整快照。详见 [kimi-code-plugin/README.md](kimi-code-plugin/README.md)。

#### Claude Code（实验性）

需要支持插件与 hooks 的 Claude Code，以及 `PATH` 中的 Node.js 18+：

```bash
claude plugin marketplace add <Agent-Notice 的绝对路径>
claude plugin install agent-notice@agent-notice
```

或在 Claude Code 会话中：

```text
/plugin marketplace add <Agent-Notice 的绝对路径>
/plugin install agent-notice@agent-notice
```

安装后启动新会话。仅当尚未配置设备且全机器级首次引导 marker 尚未被占用时，首次 `SessionStart` 才会尝试自动打开配网页；否则用下面的命令手动打开：

```text
/agent-notice:setup
```

手动兜底：

```bash
node claude-code-plugin/setup-web.mjs --open
```

Claude Code 会向 hook 传入 `CLAUDE_PLUGIN_DATA`，会话状态和 setup 描述符保存在该目录；设备配置和其他宿主共享 `~/.ai-passport.json`，旧 `config.json` 会被迁移并保留。详见 [claude-code-plugin/README.md](claude-code-plugin/README.md)。

#### OpenClaw（实验性）

把 [`openclaw-plugin/`](openclaw-plugin) 作为本地插件安装：

```bash
openclaw plugins install "<Agent-Notice 路径>/openclaw-plugin" --force --accept-capabilities
openclaw plugins enable agent-notice
```

`--force` 是必需的：本地路径不是 ClawHub 来源；`--accept-capabilities` 用于接受读取会话内容的权限声明。如果插件之前处于禁用状态，重新安装会保留禁用状态，需要显式执行 `openclaw plugins enable agent-notice`。

直接运行 `openclaw agent-notice url`：插件会按需启动自己的 loopback setup-server 并打印带 `#cap=...` 会话能力的地址（本次 setup 服务运行期间有效）。插件不再在 Gateway 进程内提供页面，也不再注册 `/passport` 路由（向未经能力认证的本机调用方重定向带 `#cap` 的地址会绕过会话能力保护）。插件不再自动扫描 `/24` 或写 `~/.openclaw/agent-notice.json`（旧文件只作为迁移输入保留）。远端/容器 Gateway 不支持本机共享流程。

卸载后会残留一个被禁用的 `plugins.entries.agent-notice` 配置项，用 `openclaw config unset plugins.entries.agent-notice` 删除。Gateway 已不再注册 `/passport`；如果该路径显示的是 Gateway 的 Control UI 兜底页，说明没有使用插件本机 setup-server 的地址。请使用 `openclaw agent-notice url` 打印的地址，并检查本机页面里的 `passport-host`。

插件使用 `definePluginEntry` 和 `api.on` 的
`session_start` / `before_agent_run` / `agent_end` / `session_end`，
并订阅 Agent lifecycle 事件来确定已结算的终态（OpenClaw 的 `agent_end` 是 attempt 级，不能单独决定 done/error）。
详见 [openclaw-plugin/README.md](openclaw-plugin/README.md)。

#### Hermes（实验性）

安装 [`hermes-plugin/`](hermes-plugin) 并在 Hermes 配置里启用后，在会话中执行
`/agent-notice setup`（或终端运行 `hermes agent-notice setup`）。Hermes 用 Python stdlib
实现与 JS 宿主协议兼容的 setup-server，提供同一份 `/passport` 页面；不依赖未文档化的 Node
插件运行时。原生 Windows 默认数据根是 `%LOCALAPPDATA%\hermes`（可用 `HERMES_HOME` 覆盖），
POSIX 默认 `~/.hermes`。旧的 `agent-notice.json` 会迁移到共享配置。原生 Windows 是支持环境；
WSL2、Docker、Termux、SSH 远端和远端 Gateway 会明确提示不支持本机共享流程。
插件注册 `on_session_start`、`pre_llm_call`、`post_llm_call`、`on_session_end`，以及
`/agent-notice` 斜杠命令和 `hermes agent-notice` CLI 子命令；`register(ctx)` 不阻塞启动。
详见 [hermes-plugin/README.md](hermes-plugin/README.md)。

#### Codex

ChatGPT 桌面版（自带 Codex）或 Codex CLI 0.177+，`PATH` 中需有 Node.js 18+。在仓库根目录执行：

```bash
node codex-plugin/install.mjs
```

`codex-plugin/` 是一个 Codex 插件包（`.codex-plugin/plugin.json` + 随包的
`hooks/hooks.json`），仓库根目录的 `.agents/plugins/marketplace.json` 把它登记成本地
marketplace。安装脚本依次注册该 marketplace、安装 `agent-notice@agent-notice`、通过
Codex 自己的 app-server RPC（`hooks/list` → `config/batchWrite`）授予插件 hook 信任
（插件 hook 默认 untrusted，Codex 会静默丢弃未信任的 hook；ChatGPT 桌面版在插件详情页提供「全部信任」），并删掉
旧版写入 `~/.codex/hooks.json` 的 handler。安装后插件会出现在 ChatGPT 的插件页；没看到
就重启应用。要移除 Codex 侧安装，请运行 `node codex-plugin/uninstall.mjs`；它会清理
marketplace 注册、hook 信任记录、插件缓存和 `~/.codex/agent-notice/`。它不会修改共享的
`~/.ai-passport.json`，因为其他宿主可能仍在使用该设备。

**手动安装（ChatGPT 桌面版）**

1. 打开**插件**页，点右上角**添加** → **添加插件市场**，来源填仓库的绝对路径（例如 `D:\Project\AI-passport\Agent-Notice`），点**添加市场**。

   <img src="codex-plugin/assets/install/01-add-marketplace.png" width="560" alt="添加插件市场">

2. 在市场列表里找到 **Agent Notice**，点右侧的 **+** 安装插件。

   <img src="codex-plugin/assets/install/02-install-plugin.png" width="560" alt="安装 Agent Notice 插件">

3. 安装完成后进入插件详情页，点**全部信任**，允许随包的 4 个 hook 运行。

   <img src="codex-plugin/assets/install/03-trust-hooks.png" width="560" alt="全部信任 hooks">

4. 新建会话或继续一个旧会话，发送任意消息；未配置且全机器级首次引导 marker 尚未被占用时，安装后的第一条 hook 事件会按全机器级 marker 用系统浏览器打开 `/passport` 配置页。

   <img src="codex-plugin/assets/install/04-open-setup.png" width="560" alt="首次会话打开配置页">

未配置且全机器级首次引导 marker 尚未被占用时，安装/更新后的第一条 Codex 消息（新会话或继续旧会话都行）会按全机器级 marker 在系统浏览器打开随包的
`/passport` 配置页，用 USB-C 数据线连接设备即可配网或保存地址。之后可以用
`node codex-plugin/setup-web.mjs --open` 重新打开；也可以不用页面做显式网络配对：
`node codex-plugin/setup.mjs --url http://<ip>:8080 [--token <token>]`（`--clear` 只清除当前设备选择）。
插件不再自动扫描 `/24` 或写 `~/.codex/agent-notice/config.json`；设备配置保存在共享的
`~/.ai-passport.json`，旧文件会被迁移并保留。

事件映射：`SessionStart` → 空闲（不上屏），`UserPromptSubmit` → 运行中，`Stop` → 完成，
`Interrupt` → 空闲。Codex 没有错误 hook，也没有 `SessionEnd`。

已知限制：Codex 按空格拆命令且不剥引号，所以插件缓存路径不能含空格；没有错误/结束事件；
子 Agent 会话不会过滤。详见 [codex-plugin/README.md](codex-plugin/README.md)。

### 5. 开机

设备会直接启动到 **Agent Link**，自动连接 Wi-Fi 并启动 HTTP 看板服务。长按 OK 返回普通菜单。

启动 DSH、Kimi Code、Claude Code、OpenClaw、Hermes 或 Codex 会话，看板会随 5 秒快照心跳更新。

## 仓库结构

```text
AGENTS.md            各宿主 AI Agent 的安装提示词
dsh-plugin/          DSH 宿主插件、配网页、工具、会话追踪
kimi-code-plugin/    Kimi Code 插件、hooks、daemon、设备配置
claude-code-plugin/  Claude Code 插件、hooks、daemon、设备配置（实验性）
openclaw-plugin/     OpenClaw 插件、typed hooks、设备配置
hermes-plugin/       Hermes Python 插件、hooks、设备配置（实验性）
codex-plugin/        Codex 插件包：hooks、安装/信任、配置页、设备配置
.agents/plugins/marketplace.json 本地 Codex marketplace 索引（插件路径 ./codex-plugin）
firmware/            固件补丁与构建说明
setup/               独立设备设置：刷机 + Wi-Fi（不依赖 Agent）
setup/flasher/       浏览器烧录页与固件产物
dsh-plugin/flasher/  setup/flasher 的逐字节镜像，保证 DSH 插件被复制安装时也能提供刷机页
packages/shared/     看板、协议、配置、发现、设置服务器、daemon 的共享实现（生成到各插件的 shared/）
packages/conformance/ 宿主无关的看板用例，Node 与 Python 共用
.github/workflows/   CI：各宿主单测 + 跨宿主一致性检查
docs/AGENT-GUIDE.md  面向 AI Agent 的使用、API、验证与排障
assets/device-sessions.jpg   会话看板截图
assets/device-agents.jpg     Agent 统计截图
LICENSE              MIT
```

`setup/` 下的 `index.html`、`app.js`、`style.css` 由 `packages/shared/src/web` 生成：请修改源文件并运行 `node packages/shared/build.mjs`，不要手改生成物。`setup/flasher/firmware/BUILD.txt` 记录烧录产物对应的固件提交。

## 看板规则

- **分组** — `Agent名/项目`，例如 `DSH/AI-passport` 或 `Kimi Code/login-page`
- **会话** — 优先平台会话标题，没有标题时使用首条真实用户消息；最多 11 个字符
- **项目** — `cwd` 的最后一段（`\` 与 `/` 都识别），最多 14 个字符
- **运行中** — DSH `turn/start`、Kimi Code `TurnStarted`、Claude Code `UserPromptSubmit`、OpenClaw `before_agent_run`、Hermes `pre_llm_call`、Codex `UserPromptSubmit`
- **已完成** — DSH `turn/end` 且 `completed`、Kimi Code `Stop`、Claude Code `Stop`、OpenClaw 已结算 lifecycle `end`、Hermes `post_llm_call`、Codex `Stop`
- **失败** — DSH error/blocked/max-tokens、Kimi Code `StopFailure`、Claude Code `StopFailure`、OpenClaw 已结算 lifecycle `error`、Hermes 失败
- **空闲（隐藏）** — 会话存在但没有活跃 turn：首条 prompt 之前、Kimi Code `Interrupt` 之后、DSH turn 被中止/中断之后，或 Codex `SessionStart` / `Interrupt`。不会发送到看板。
- **排序** — 先按项目分组（项目优先级取组内最好的状态）→ 来源 → 项目 → 状态 → 会话标签 → id，因此有运行中任务的项目排在最前；隐藏的空闲会话不参与
- **保留** — 空闲会话永不上屏；运行中的条目保留 2 小时，完成/失败条目保留 15 分钟
- **容量** — 最多 **8** 个来源、每个来源最多 **8** 个会话、合并后整板最多 **16** 个会话；宿主与固件都按上面的排序在超限时截断，多余条目不会堆积
- **来源槽** — 最多 8 个来源；全满时新来源会被拒绝（`tracked:false`），不会挤掉活跃来源；停止推送的来源 20 秒后释放槽位
- **推送模式** — 状态变化时推送完整快照，外加 5 秒心跳；不传输 Assistant 回复正文
- **多 Agent** — 每个宿主发送 `source`；设备会把 DSH、Kimi Code、Claude Code、OpenClaw、Hermes 和 Codex 的快照合并成稳定看板，交替推送不会闪烁或重复触发声音
- **声音提示** — ready、running、done、error 和手动通知有短提示音；心跳保持安静
- **启动行为** — 设备直接进入 Agent Link，自动启动 Wi-Fi/HTTP；长按 OK 打开菜单

## 测试

在仓库根目录运行：

```bash
node --test packages/shared/test/protocol.test.mjs packages/shared/test/golden.test.mjs \
  packages/shared/test/device-config.test.mjs packages/shared/test/setup-server.test.mjs
node --test dsh-plugin/test/setup-service.test.mjs
node --test openclaw-plugin/test/*.test.mjs
node --test kimi-code-plugin/test/core.test.mjs
node --test claude-code-plugin/test/core.test.mjs
node --test codex-plugin/test/core.test.mjs
PYTHONPATH=hermes-plugin python -m unittest discover -s hermes-plugin/test
# PowerShell：$env:PYTHONPATH='hermes-plugin'; python -m unittest discover -s hermes-plugin/test
python packages/conformance/run_hermes.py --strict
node packages/shared/build.mjs --check
```

CI（[`.github/workflows/tests.yml`](.github/workflows/tests.yml)）在每次 push 时运行这些测试；`build.mjs --check` 会在生成的页面或共享副本过期时失败。

## 安全

- DSH、Kimi Code、Claude Code、Codex、OpenClaw 按需各自启动只绑定 `127.0.0.1` 的 loopback setup-server；Hermes 使用 Python stdlib 实现同协议的 loopback 服务。OpenClaw 不在 Gateway 上注册 `/passport`，从 `openclaw agent-notice url` 获取带本次 setup 服务会话能力的本机地址。
- setup-server 每次启动生成高熵会话凭据，通过 URL fragment 交给页面。该凭据在本次 setup 服务退出前一直有效，不是单次请求消费；只交给发起安装的用户及其本机浏览器，不要存入仓库、日志或转给第三方。API 要求 `X-Passport-Capability`；写操作再要求页面注入的 CSRF token；校验 Host/Origin、Content-Type 和请求体大小，设置 CSP/nosniff/no-store。通用配置 API 不返回设备 token，token 值不写入日志。只有 setup 页面可以显示 token：查看已保存 token 需要用户显式、短时、单次的两段授权；新生成的 token 会在配网流程中向用户显示。能力/CSRF 只能防网页，不防同一系统账户下的其他进程（明确威胁边界）。
- 网络扫描目标由服务端从本机接口决定，排除虚拟/VPN 网卡并提示；页面不能提交任意目标。串口配网返回的 IP 只能在 provisioning 会话内、绑定串口确认的 deviceId 且为私网 IPv4:8080 时提交。
- Wi-Fi 凭据只从页面通过 USB 串口写入设备。
- `~/.ai-passport.json` 是设备配置的权威存储（当前设备选择、已保存地址和按设备 token），目录/文件尽量收紧为 0700/0600（Windows 依赖用户目录 ACL）。token 还可能出现在保留作回滚的旧宿主配置、`~/.ai-passport/pending/` 待完成事务、`AGENT_NOTICE_*` 环境覆盖、支持 `--token` 的 CLI 参数，以及 Windows 上 Codex 传入 token 覆盖时短暂创建的启动用 `.cmd` 中。旧宿主配置不会被改写；待完成事务先落盘再写设备。Wi-Fi 密码不保存、不写日志。
- 设备 token 只接受 1–79 字节可见 ASCII（0x21–0x7E）；空格、控制字符、非 ASCII 和超长值由软件/固件拒绝，不会截断。
- 设备返回 401 时宿主不清除共享配置，而是把 `token-invalid` 限频记录到 `~/.ai-passport/device-issues.json`（不含 token）；`--status`、`/agent-notice status`、`openclaw agent-notice status` 和配网页会提示打开配网页重新配对。
- 设备 HTTP API 面向可信局域网，不要直接暴露到公网。token 只提供局域网访问控制，不提供传输加密，且 `/api/v1/health`、`/api/v1/status` 始终免鉴权。需要远程访问时，请使用 VPN 或带 TLS 的受控反向代理。

## 致谢

- [FoloToy AI Passport](https://github.com/FoloToy/ai-passport) — 开源可穿戴 AI 硬件与 BSP。
- [DeepSeek Harness](https://github.com/deepseek-ai) — Agent runtime 与插件宿主。
- [Kimi Code](https://github.com/MoonshotAI/kimi-code) — 带本地插件 hooks 的 CLI Agent。
- [Claude Code](https://code.claude.com/) — 带插件 hooks 的 Agent runtime。
- [OpenClaw](https://openclaw.ai/) — 带 typed plugin SDK 的开源 Agent 网关。
- [Hermes](https://hermesagent.com/) — 带 Python 插件系统的 Agent runtime。
- [Codex](https://openai.com/codex/) — OpenAI 的编码 Agent，提供生命周期 hooks。
- [LVGL](https://lvgl.io/) — 嵌入式 UI。
- [Noto Sans SC](https://fonts.google.com/noto/specimen/Noto+Sans+SC) — 中文字形，SIL Open Font License 1.1。

## License

[MIT](LICENSE) © 2026 DHLlib
