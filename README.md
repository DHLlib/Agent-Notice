<p align="right">
  <a href="README.zh-CN.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <img src="dsh-plugin/icon.svg" width="72" alt="Agent Notice icon">
</p>

<h1 align="center">Agent Notice</h1>

<p align="center">
  <strong>A tiny status board for your agents.</strong><br>
  Know which project and session is running, finished, or failed — without opening a laptop.
</p>

<p align="center">
  <a href="#quick-start"><img alt="Flash in browser" src="https://img.shields.io/badge/install-local%20flasher-5eead4?style=flat-square"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square"></a>
  <a href="firmware/README.md"><img alt="Firmware: ESP-IDF 5.5.3" src="https://img.shields.io/badge/firmware-ESP--IDF%205.5.3-blue?style=flat-square"></a>
  <a href="dsh-plugin/README.md"><img alt="DSH plugin" src="https://img.shields.io/badge/DSH%20plugin-0.4.1-5eead4?style=flat-square"></a>
  <a href="kimi-code-plugin/README.md"><img alt="Kimi Code plugin" src="https://img.shields.io/badge/Kimi%20Code%20plugin-0.1.18-7c3aed?style=flat-square"></a>
<a href="claude-code-plugin/README.md"><img alt="Claude Code plugin" src="https://img.shields.io/badge/Claude%20Code%20plugin-0.1.1-f59e0b?style=flat-square"></a>
<a href="openclaw-plugin/README.md"><img alt="OpenClaw plugin" src="https://img.shields.io/badge/OpenClaw%20plugin-0.1.2-0ea5e9?style=flat-square"></a>
<a href="hermes-plugin/README.md"><img alt="Hermes plugin" src="https://img.shields.io/badge/Hermes%20plugin-0.1.1-14b8a6?style=flat-square"></a>
  <a href="firmware/README.md"><img alt="Device: ESP32-C3" src="https://img.shields.io/badge/device-ESP32--C3-orange?style=flat-square"></a>
</p>

<p align="center">
  <a href="#quick-start"><strong>Install locally</strong></a> ·
  <a href="#supported-agents">Supported agents</a> ·
  <a href="docs/AGENT-GUIDE.md">Agent guide</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="firmware/README.md">Firmware</a> ·
  <a href="dsh-plugin/README.md">DSH plugin</a> ·
  <a href="kimi-code-plugin/README.md">Kimi Code plugin</a> ·
<a href="claude-code-plugin/README.md">Claude Code plugin</a> ·
<a href="openclaw-plugin/README.md">OpenClaw plugin</a> ·
<a href="hermes-plugin/README.md">Hermes plugin</a> ·
  <a href="https://github.com/DHLlib/Agent-Notice/issues">Issues</a>
</p>

---

<p align="center">
  <img src="assets/device.jpg" width="420" alt="Agent Notice running on a FoloToy AI Passport">
</p>

**Agent Notice** is a small, local-first companion for [DeepSeek Harness](https://github.com/deepseek-ai), [Kimi Code](https://github.com/MoonshotAI/kimi-code), [Claude Code](https://code.claude.com/), [OpenClaw](https://openclaw.ai/), and [Hermes](https://hermesagent.com/). It turns agent activity into a glanceable board on a 240×320 screen:

- group sessions by project;
- show the first 11 characters of the session title;
- mark running sessions orange, completed green, and failed red; idle sessions stay off the board;
- push state changes over the local network — never the assistant's full reply.

<p align="center">
  <img src="assets/device-sessions.jpg" width="300" alt="Session board on the device, grouped by agent and project">
  <img src="assets/device-agents.jpg" width="300" alt="Per-agent summary screen on the device">
</p>

Two screens share the same 240×320 display. On the left, the **session board** lists each source as `Agent/Project` and shows the session title, state and a 11-character label — DSH, Kimi Code and OpenClaw in the same view. On the right, the **agent summary** counts running / done / failed sessions per source and how long ago each one last reported (`刚刚` = just now), so a silent source is obvious at a glance.

It runs on the open-source **[FoloToy AI Passport](https://github.com/FoloToy/ai-passport)** hardware and consists of host plugins for DeepSeek Harness, Kimi Code, Claude Code, OpenClaw, and Hermes, plus a firmware patch.

> This is an independent community project. FoloToy AI Passport is a separate open-source project; this repository is not affiliated with FoloToy.

## Supported agents

| Agent | Status | Integration |
| --- | --- | --- |
| **DeepSeek Harness (DSH)** | ✅ Verified | [`dsh-plugin/`](dsh-plugin) |
| **Kimi Code** | ✅ Verified | [`kimi-code-plugin/`](kimi-code-plugin) |
| **Claude Code** | ⚠️ Experimental | [`claude-code-plugin/`](claude-code-plugin) |
| **OpenClaw** | ⚠️ Experimental | [`openclaw-plugin/`](openclaw-plugin) |
| **Hermes** | ⚠️ Experimental | [`hermes-plugin/`](hermes-plugin) |

DeepSeek Harness and Kimi Code are verified end-to-end with firmware **0.4.4**: session tracking,
`Agent/Project` grouping, running/done/error colors, the `/passport` setup page,
and multi-agent board merging. Claude Code, OpenClaw, and Hermes are experimental:
their state machines and hook adapters are tested, but the plugins have not yet been
loaded in the real host applications.

More agent runtimes can be supported by adding another host plugin and sending
the same snapshot to the device HTTP API; they are not marked verified until
tested on hardware. The firmware keeps at most **4 sources** and **8 sessions**
on screen, so running all five runtimes at once can evict the oldest source.

> **AI agents:** start with [`docs/AGENT-GUIDE.md`](docs/AGENT-GUIDE.md) for the
> install, setup, API, verification, and troubleshooting sequence.

## Why

A notification card is too much for a 240×320 display. A conversation summary is even worse.

Agent Notice answers only the questions that matter at a glance:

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

No "task complete" banner. No repeated platform name. No wall of text. Just `Agent/Project`, sessions, and a visible task state.

## How it works

```text
DSH / Kimi Code / Claude Code / OpenClaw / Hermes events
      │
      ▼
host plugin ── Agent/Project snapshot ── Wi-Fi ──► AI Passport
      │                                             │
      │                                             ├─ 240×320 board
      └─ /passport setup page ◄── USB Web Serial ───┘
```

The host plugins watch session lifecycle events:

| Event | Board state |
| --- | --- |
| DSH `turn/start` / Kimi `TurnStarted` / Claude `UserPromptSubmit` / OpenClaw `before_agent_run` / Hermes `pre_llm_call` | `running` (orange) |
| DSH `turn/end` + completed / Kimi `Stop` / Claude `Stop` / OpenClaw `agent_end` / Hermes `post_llm_call` | `done` (green) |
| DSH error/blocked / Kimi `StopFailure` / Claude `StopFailure` / OpenClaw `agent_end` with failure / Hermes failure | `error` (red) |
| aborted, interrupted, or never started / Claude `SessionStart` / OpenClaw `session_start` / Hermes `on_session_start` | hidden `idle` |

Project identity comes from the session's `cwd`; the session label is the platform's session title when available, otherwise the first real user message, truncated to 11 characters. Claude Code uses `session_title` when the `SessionStart` payload provides it. OpenClaw and Hermes prefer their hook `session_title` and otherwise fall back to the first prompt. Subagent sessions are excluded where the host exposes an agent marker. Each group is rendered as `Agent/Project`.

## Quick start

The device setup is independent of any Agent. You only need Chrome or Edge and a USB-C **data** cable.

### 1. Open the standalone setup page

From a checkout of this repository:

```bash
node setup/serve.mjs
```

It prints the exact URL and opens:

```text
http://127.0.0.1:8790/
```

If Node.js is unavailable, the Python fallback is:

```bash
python -m http.server 8790 --bind 127.0.0.1 --directory setup
# then open http://127.0.0.1:8790/ manually
```

The same `setup/` directory can be published as a static HTTPS site; Web Serial works on HTTPS and on localhost.

### 2. Flash and configure Wi-Fi

1. Click **Open flasher**, connect the AI Passport with a USB-C **data** cable, and choose the USB JTAG/serial port.
2. Keep the device connected until it reboots.
3. Return to the setup page, click **Connect device**, and enter a 2.4 GHz SSID and password.
4. Wait for the device to report its IP address.

The flasher writes the bootloader, partition table, and application; it does not erase NVS, so Wi-Fi settings survive firmware updates. ESP Web Tools is vendored into `setup/flasher/esp-web-tools/`, so the page does not depend on a CDN. Wi-Fi credentials travel only from the browser to the device over USB; they never pass through an Agent or model.

### 3. Install any Agent adapter

Install the adapter for the host you actually use. OpenClaw discovers the device on the LAN and creates its own config; the other adapters currently use their own setup page to save the device URL. No hardware pairing page is required.

<details>
<summary>Build the firmware from source instead</summary>

Apply the firmware patch to a FoloToy AI Passport checkout:

```bash
git clone https://github.com/FoloToy/ai-passport.git
cd ai-passport
git apply /path/to/Agent-Notice/firmware/agent-notice.patch
idf.py set-target esp32c3
idf.py build
```

Flash the app partition (this preserves Wi-Fi credentials in NVS):

```bash
esptool.py --chip esp32c3 -p COM3 -b 460800 \
  write_flash 0x10000 build/FoloToy-AI-Passport.bin
```

See [firmware/README.md](firmware/README.md) for the exact base commit, build environment, and HTTP protocol.

</details>

### 4. Install a host plugin

#### DeepSeek Harness

Install the bundle from [`dsh-plugin/`](dsh-plugin) using your DSH profile tooling, then open:

```text
http://127.0.0.1:<DSH-port>/passport
```

Use desktop Chrome or Edge. Open **DSH Settings → AI Passport** and click **在系统浏览器打开配置页**, or ask the agent to open `passport_setup`. The setup page opens in the system browser, where Web Serial is available. Connect the device over USB, join a 2.4 GHz Wi-Fi network, and the plugin saves the device URL for board updates.

#### Kimi Code

Kimi Code 2.7+ with Node.js 18+ on `PATH`:

```text
/plugins install <absolute-path-to-kimi-code-plugin>
/plugins enable agent-notice
/reload
```

Start a Kimi Code session. The first session after plugin install, reinstall, or update automatically starts the `/passport` setup page and opens it in the browser once, even if a device was configured before. This includes a same-version reinstall. Later sessions stay silent. No DSH installation is required.

To reopen the page later, use the plugin command:

```text
/agent-notice:setup
```

It stops any previous setup service, starts a fresh one in the background, opens
the browser, and returns immediately.

Manual fallback:

```bash
node kimi-code-plugin/setup-web.mjs --open
```

Or configure the device URL from the CLI:

```bash
node kimi-code-plugin/setup.mjs --url http://<device-ip>:8080
```

The hooks run locally, keep all project/session state in one file, and push a full snapshot through a 5-second daemon. See [kimi-code-plugin/README.md](kimi-code-plugin/README.md).

#### Claude Code (experimental)

Claude Code with plugin support and Node.js 18+ on `PATH`:

```bash
claude plugin marketplace add <absolute-path-to-Agent-Notice>
claude plugin install agent-notice@agent-notice
```

Or from a Claude Code session:

```text
/plugin marketplace add <absolute-path-to-Agent-Notice>
/plugin install agent-notice@agent-notice
```

Start a new session after installation. The first `SessionStart` opens the setup page
once; reopen it later with:

```text
/agent-notice:setup
```

Manual fallback:

```bash
node claude-code-plugin/setup-web.mjs --open
```

Claude Code passes `CLAUDE_PLUGIN_DATA` to hooks; state and device config live there.
See [claude-code-plugin/README.md](claude-code-plugin/README.md).

#### OpenClaw (experimental)

Install [`openclaw-plugin/`](openclaw-plugin) as a local OpenClaw plugin:

```bash
openclaw plugins install "<Agent-Notice path>/openclaw-plugin" --accept-capabilities
openclaw plugins enable agent-notice
openclaw config set plugins.entries.agent-notice.hooks.allowConversationAccess true --strict-json
openclaw plugins reload agent-notice
```

On first run, if `~/.openclaw/agent-notice.json` is missing, the plugin scans the
local `/24` subnet for `GET /api/v1/health` and writes the config automatically.
The token is left empty; add it manually if the device requires one.

The plugin uses `definePluginEntry` and typed `api.on` hooks for
`session_start` / `before_agent_run` / `agent_end` / `session_end`.
See [openclaw-plugin/README.md](openclaw-plugin/README.md).

#### Hermes (experimental)

Copy [`hermes-plugin/`](hermes-plugin) to `~/.hermes/plugins/agent-notice/`, add
`agent-notice` to `plugins.enabled` in `~/.hermes/config.yaml`, and configure:

```text
~/.hermes/agent-notice.json
```

```json
{ "deviceUrl": "http://<device-ip>:8080", "token": "" }
```

The plugin registers `on_session_start`, `pre_llm_call`, `post_llm_call`, and
`on_session_end` hooks. See [hermes-plugin/README.md](hermes-plugin/README.md).

### 3. Power on

The device boots directly into **Agent Link** and starts Wi-Fi and the HTTP board service. Long-press OK returns to the normal menu.

Start a DSH, Kimi Code, Claude Code, OpenClaw, or Hermes session and the board updates from the 5-second snapshot heartbeat.

## Repository layout

```text
dsh-plugin/          DSH Host plugin, setup page, tools, session tracking
kimi-code-plugin/    Kimi Code plugin, hooks, daemon, device setup
claude-code-plugin/  Claude Code plugin, hooks, daemon, device setup (experimental)
openclaw-plugin/     OpenClaw plugin, typed hooks, device config (experimental)
hermes-plugin/       Hermes Python plugin, hooks, device config (experimental)
firmware/            Firmware patch and apply/build instructions
setup/               Independent device setup: flasher + Wi-Fi (no Agent required)
setup/flasher/       Browser flasher and firmware artifacts, served by setup/
docs/AGENT-GUIDE.md  AI-agent usage, API, verification, troubleshooting
assets/device.jpg    Device photo used above
assets/device-sessions.jpg   Session board screenshot
assets/device-agents.jpg     Per-agent summary screenshot
LICENSE              MIT
```

## Board rules

- **Group** — `AgentName/Project`, e.g. `DSH/AI-passport` or `Kimi Code/login-page`
- **Session** — platform session title when available, otherwise the first real user message; max 11 characters
- **Running** — DSH `turn/start`, or Kimi Code `TurnStarted`
- **Done** — DSH `turn/end` with `completed`, or Kimi Code `Stop`
- **Error** — DSH error/blocked/max-tokens, or Kimi Code `StopFailure`
- **Idle (hidden)** — the session exists but has no active turn: before the first prompt, after Kimi Code `Interrupt`, or after a DSH aborted/interrupted turn. It is not sent to the board.
- **Sorting** — running first, then error, done; hidden idle sessions do not participate.
- **Retention** — completed/idle entries expire after 15 minutes; running entries go stale after 10 minutes without a heartbeat
- **Push mode** — full snapshot on state changes plus a 5 s heartbeat; no assistant response body is transferred
- **Multi-agent** — each host sends a `source`; the device merges DSH, Kimi Code, Claude Code, OpenClaw, and Hermes snapshots into one stable board, so alternating pushes do not flicker or retrigger audio
- **Audio cues** — short tones for ready, running, done, error, and manual notifications; heartbeats stay silent
- **Boot behavior** — the device boots directly into Agent Link and starts Wi-Fi/HTTP automatically; long-press OK opens the menu

## Security

- The DSH `/passport` page is served from the DSH loopback origin; the Kimi Code and Claude Code plugins each serve their own loopback `/passport` page. None of these pages exposes a LAN listener.
- Wi-Fi credentials move only from the page to the device over USB serial.
- The device URL and optional token are stored in DSH credentials, the Kimi Code home, Claude Code's `CLAUDE_PLUGIN_DATA`, `~/.openclaw/agent-notice.json`, or `~/.hermes/agent-notice.json`, not in this repository.
- The device HTTP API is intended for a trusted LAN. Set a token before exposing the device beyond that network.

## Acknowledgements

- [FoloToy AI Passport](https://github.com/FoloToy/ai-passport) — open wearable AI hardware and BSP.
- [DeepSeek Harness](https://github.com/deepseek-ai) — agent runtime and plugin host.
- [Kimi Code](https://github.com/MoonshotAI/kimi-code) — CLI agent with local plugin hooks.
- [Claude Code](https://code.claude.com/) — agent runtime with plugin hooks.
- [OpenClaw](https://openclaw.ai/) — open agent gateway with a typed plugin SDK.
- [Hermes](https://hermesagent.com/) — agent runtime with a Python plugin system.
- [LVGL](https://lvgl.io/) — embedded UI.
- [Noto Sans SC](https://fonts.google.com/noto/specimen/Noto+Sans+SC) — CJK glyphs, SIL Open Font License 1.1.

## License

[MIT](LICENSE) © 2026 DHLlib
