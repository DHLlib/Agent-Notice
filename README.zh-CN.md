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
  <a href="firmware/README.md"><img alt="设备：ESP32-C3" src="https://img.shields.io/badge/device-ESP32--C3-orange?style=flat-square"></a>
</p>

<p align="center">
  <a href="#快速开始"><strong>本地安装</strong></a> ·
  <a href="#支持的-agent">支持的 Agent</a> ·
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
  <img src="assets/device.jpg" width="420" alt="运行在 FoloToy AI Passport 上的 Agent Notice">
</p>

**Agent Notice** 是一个本地优先的小型伴侣，面向 [DeepSeek Harness](https://github.com/deepseek-ai)、[Kimi Code](https://github.com/MoonshotAI/kimi-code)、[Claude Code](https://code.claude.com/)、[OpenClaw](https://openclaw.ai/) 和 [Hermes](https://hermesagent.com/)。它把 Agent 的活动变成一块 240×320 的桌面看板，一眼就能看懂：

- 按项目分组展示会话；
- 显示会话标题的前 11 个字符；
- 运行中为橙色，已完成为绿色，失败为红色；空闲会话不上屏；
- 通过局域网推送状态变化，不传 Assistant 的完整回复。

<p align="center">
  <img src="assets/device-sessions.jpg" width="300" alt="设备上的会话看板，按 Agent 与项目分组">
  <img src="assets/device-agents.jpg" width="300" alt="设备上的 Agent 统计页">
</p>

同一块 240×320 屏幕上有两个页面。左边是**会话看板**：每个来源占一行 `Agent/Project`，下面是会话标题、状态和 11 字标签——DSH、Kimi Code、OpenClaw 可以同时出现在一屏。右边是 **Agent 统计**：按来源统计运行 / 完成 / 失败的数量，以及最近一次上报距今多久（`刚刚` 表示正在持续上报），哪个来源掉线一眼就能看出来。

它运行在开源硬件 **[FoloToy AI Passport](https://github.com/FoloToy/ai-passport)** 上，由 DeepSeek Harness、Kimi Code、Claude Code、OpenClaw 和 Hermes 的宿主插件，以及一个固件补丁组成。

> 这是一个独立的社区项目。FoloToy AI Passport 是另一个开源项目，本仓库与 FoloToy 没有隶属关系。

## 支持的 Agent

| Agent | 状态 | 接入 |
| --- | --- | --- |
| **DeepSeek Harness (DSH)** | ✅ 已验证 | [`dsh-plugin/`](dsh-plugin) |
| **Kimi Code** | ✅ 已验证 | [`kimi-code-plugin/`](kimi-code-plugin) |
| **Claude Code** | ⚠️ 实验性 | [`claude-code-plugin/`](claude-code-plugin) |
| **OpenClaw** | ⚠️ 实验性 | [`openclaw-plugin/`](openclaw-plugin) |
| **Hermes** | ⚠️ 实验性 | [`hermes-plugin/`](hermes-plugin) |

DeepSeek Harness 和 Kimi Code 均已在固件 **0.4.4** 上完成端到端验证：会话追踪、`Agent/项目` 分组、运行/完成/失败颜色、`/passport` 配网页，以及多 Agent 看板合并。Claude Code、OpenClaw 和 Hermes 为实验性支持：状态机与 hook 适配已测试，但尚未在真实宿主中加载验证。

其他 Agent runtime 可以通过新增宿主插件、并向设备 HTTP API 发送相同的快照来接入；在硬件上验证之前，不会标记为已验证。固件最多保留 **4 个来源**、**8 个会话**，五个 runtime 同时运行可能挤掉最旧的来源。

> **AI Agent：** 请从 [`docs/AGENT-GUIDE.md`](docs/AGENT-GUIDE.md) 开始，里面包含安装、配网、API、验证和排障步骤。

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
DSH / Kimi Code / Claude Code / OpenClaw / Hermes 事件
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
| DSH `turn/start` / Kimi `TurnStarted` / Claude `UserPromptSubmit` / OpenClaw `before_agent_run` / Hermes `pre_llm_call` | `running`（橙色） |
| DSH `turn/end` 且完成 / Kimi `Stop` / Claude `Stop` / OpenClaw `agent_end` / Hermes `post_llm_call` | `done`（绿色） |
| DSH 错误/阻塞 / Kimi `StopFailure` / Claude `StopFailure` / OpenClaw `agent_end` 失败 / Hermes 失败 | `error`（红色） |
| 中止、中断或从未开始 / Claude `SessionStart` / OpenClaw `session_start` / Hermes `on_session_start` | 隐藏的 `idle` |

项目名来自会话的 `cwd`；会话标签优先使用平台会话标题，没有标题时使用首条真实用户消息，并截断到 11 个字符。子 Agent 会话会被排除。每组渲染为 `Agent/项目`。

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

### 3. 安装任意 Agent 适配器

安装你实际使用的宿主插件。OpenClaw 会自动发现设备并创建配置；其他适配器目前仍通过自己的设置页保存设备地址。不需要硬件配对页面。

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

用 DSH profile 工具安装 [`dsh-plugin/`](dsh-plugin) bundle，然后打开：

```text
http://127.0.0.1:<DSH-port>/passport
```

使用桌面版 Chrome 或 Edge。打开 **DSH 设置 → AI Passport**，点击 **在系统浏览器打开配置页**；也可以让 Agent 调用 `passport_setup`。配网页会在系统浏览器中打开，那里才能使用 Web Serial。用 USB 连接设备、加入 2.4 GHz Wi-Fi，插件会保存设备地址用于看板更新。

#### Kimi Code

需要 Kimi Code 2.7+，Node.js 18+ 在 `PATH` 中：

```text
/plugins install <kimi-code-plugin 的绝对路径>
/plugins enable agent-notice
/plugins reload
```

启动一个 Kimi Code 会话。安装、重装或更新后的首次会话会自动启动 `/passport` 配网页并在浏览器打开一次，即使之前已经配置过设备；同版本重装也会打开。之后的会话保持安静。不需要安装 DSH。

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

安装后启动新会话。首次 `SessionStart` 会自动打开配网页；之后可用：

```text
/agent-notice:setup
```

手动兜底：

```bash
node claude-code-plugin/setup-web.mjs --open
```

Claude Code 会向 hook 传入 `CLAUDE_PLUGIN_DATA`，状态与设备配置保存在该目录。详见 [claude-code-plugin/README.md](claude-code-plugin/README.md)。

#### OpenClaw（实验性）

把 [`openclaw-plugin/`](openclaw-plugin) 作为本地插件安装：

```bash
openclaw plugins install "<Agent-Notice 路径>/openclaw-plugin" --accept-capabilities
openclaw plugins enable agent-notice
openclaw config set plugins.entries.agent-notice.hooks.allowConversationAccess true --strict-json
openclaw plugins reload agent-notice
```

首次运行时如果 `~/.openclaw/agent-notice.json` 不存在，插件会扫描本机所在
`/24` 网段的 `GET /api/v1/health`，找到 AI Passport 后自动创建配置。
token 留空；设备设置了 token 时需要手动补。

插件使用 `definePluginEntry` 和 `api.on` 的
`session_start` / `before_agent_run` / `agent_end` / `session_end`。
详见 [openclaw-plugin/README.md](openclaw-plugin/README.md)。

#### Hermes（实验性）

把 [`hermes-plugin/`](hermes-plugin) 放到 `~/.hermes/plugins/agent-notice/`，
在 `~/.hermes/config.yaml` 的 `plugins.enabled` 中加入 `agent-notice`，然后配置：

```text
~/.hermes/agent-notice.json
```

```json
{ "deviceUrl": "http://<device-ip>:8080", "token": "" }
```

插件注册 `on_session_start`、`pre_llm_call`、`post_llm_call`、`on_session_end`。
详见 [hermes-plugin/README.md](hermes-plugin/README.md)。

### 3. 开机

设备会直接启动到 **Agent Link**，自动连接 Wi-Fi 并启动 HTTP 看板服务。长按 OK 返回普通菜单。

启动 DSH、Kimi Code、Claude Code、OpenClaw 或 Hermes 会话，看板会随 5 秒快照心跳更新。

## 仓库结构

```text
dsh-plugin/          DSH 宿主插件、配网页、工具、会话追踪
kimi-code-plugin/    Kimi Code 插件、hooks、daemon、设备配置
claude-code-plugin/  Claude Code 插件、hooks、daemon、设备配置（实验性）
openclaw-plugin/     OpenClaw 插件、typed hooks、设备配置（实验性）
hermes-plugin/       Hermes Python 插件、hooks、设备配置（实验性）
firmware/            固件补丁与构建说明
setup/               独立设备设置：刷机 + Wi-Fi（不依赖 Agent）
setup/flasher/       浏览器烧录页与固件产物
docs/AGENT-GUIDE.md  面向 AI Agent 的使用、API、验证与排障
assets/device.jpg    上方使用的设备照片
assets/device-sessions.jpg   会话看板截图
assets/device-agents.jpg     Agent 统计截图
LICENSE              MIT
```

## 看板规则

- **分组** — `Agent名/项目`，例如 `DSH/AI-passport` 或 `Kimi Code/login-page`
- **会话** — 优先平台会话标题，没有标题时使用首条真实用户消息；最多 11 个字符
- **运行中** — DSH `turn/start`，或 Kimi Code `TurnStarted`
- **已完成** — DSH `turn/end` 且 `completed`，或 Kimi Code `Stop`
- **失败** — DSH error/blocked/max-tokens，或 Kimi Code `StopFailure`
- **空闲（隐藏）** — 会话存在但没有活跃 turn：首条 prompt 之前、Kimi Code `Interrupt` 之后，或 DSH turn 被中止/中断之后。不会发送到看板。
- **排序** — 运行中优先，然后失败、完成；隐藏的空闲会话不参与
- **保留** — 完成/空闲条目 15 分钟后过期；运行中的条目 10 分钟没有心跳后过期
- **推送模式** — 状态变化时推送完整快照，外加 5 秒心跳；不传输 Assistant 回复正文
- **多 Agent** — 每个宿主发送 `source`；设备会把 DSH、Kimi Code、Claude Code、OpenClaw 和 Hermes 的快照合并成稳定看板，交替推送不会闪烁或重复触发声音
- **声音提示** — ready、running、done、error 和手动通知有短提示音；心跳保持安静
- **启动行为** — 设备直接进入 Agent Link，自动启动 Wi-Fi/HTTP；长按 OK 打开菜单

## 安全

- DSH `/passport` 页面由 DSH 的 loopback origin 提供；Kimi Code 和 Claude Code 插件各自提供自己的 loopback `/passport` 页面。三者都不会监听局域网。
- Wi-Fi 凭据只从页面通过 USB 串口写入设备。
- 设备 URL 和可选 token 保存在 DSH credentials、Kimi Code home、Claude Code 的 `CLAUDE_PLUGIN_DATA`、`~/.openclaw/agent-notice.json` 或 `~/.hermes/agent-notice.json` 中，不进入本仓库。
- 设备 HTTP API 面向可信局域网。如果要暴露到局域网之外，请先设置 token。

## 致谢

- [FoloToy AI Passport](https://github.com/FoloToy/ai-passport) — 开源可穿戴 AI 硬件与 BSP。
- [DeepSeek Harness](https://github.com/deepseek-ai) — Agent runtime 与插件宿主。
- [Kimi Code](https://github.com/MoonshotAI/kimi-code) — 带本地插件 hooks 的 CLI Agent。
- [Claude Code](https://code.claude.com/) — 带插件 hooks 的 Agent runtime。
- [OpenClaw](https://openclaw.ai/) — 带 typed plugin SDK 的开源 Agent 网关。
- [Hermes](https://hermesagent.com/) — 带 Python 插件系统的 Agent runtime。
- [LVGL](https://lvgl.io/) — 嵌入式 UI。
- [Noto Sans SC](https://fonts.google.com/noto/specimen/Noto+Sans+SC) — 中文字形，SIL Open Font License 1.1。

## License

[MIT](LICENSE) © 2026 DHLlib
