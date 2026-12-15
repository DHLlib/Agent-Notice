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
<a href="codex-plugin/README.md"><img alt="Codex plugin" src="https://img.shields.io/badge/Codex%20plugin-0.1.2-94a3b8?style=flat-square"></a>
  <a href="firmware/README.md"><img alt="Device: ESP32-C3" src="https://img.shields.io/badge/device-ESP32--C3-orange?style=flat-square"></a>
</p>

<p align="center">
  <a href="#quick-start"><strong>Install locally</strong></a> ·
  <a href="#supported-agents">Supported agents</a> ·
  <a href="AGENTS.md">Agent prompts</a> ·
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
  <img src="assets/device-sessions.jpg" width="300" alt="Session board on the device, grouped by agent and project">
  <img src="assets/device-agents.jpg" width="300" alt="Per-agent summary screen on the device">
</p>

<p align="center">Two screens on the same 240×320 display: the <b>session board</b> and the <b>agent summary</b>.</p>

**Agent Notice** is a small, local-first companion for [DeepSeek Harness](https://github.com/deepseek-ai), [Kimi Code](https://github.com/MoonshotAI/kimi-code), [Claude Code](https://code.claude.com/), [OpenClaw](https://openclaw.ai/), [Hermes](https://hermesagent.com/), and [Codex](https://openai.com/codex/). It turns agent activity into a glanceable board on a 240×320 screen:

- group sessions by project;
- show the first 11 characters of the session title;
- mark running sessions orange, completed green, and failed red; idle sessions stay off the board;
- push state changes over the local network — never the assistant's full reply.

The session board lists each source as `Agent/Project` and shows the session title and state — DSH, Kimi Code and OpenClaw in the same view. The agent summary counts running / done / failed sessions per source and how long ago each one last reported (`刚刚` = just now), so a silent source is obvious at a glance. Both pages scroll vertically when they do not fit on the screen.

It runs on the open-source **[FoloToy AI Passport](https://github.com/FoloToy/ai-passport)** hardware and consists of host plugins for DeepSeek Harness, Kimi Code, Claude Code, OpenClaw, Hermes, and Codex, plus a firmware patch.

> This is an independent community project. FoloToy AI Passport is a separate open-source project; this repository is not affiliated with FoloToy.

## Supported agents

| Agent | Status | Integration |
| --- | --- | --- |
| **DeepSeek Harness (DSH)** | ✅ Verified | [`dsh-plugin/`](dsh-plugin) |
| **Kimi Code** | ✅ Verified | [`kimi-code-plugin/`](kimi-code-plugin) |
| **Claude Code** | ⚠️ Experimental | [`claude-code-plugin/`](claude-code-plugin) |
| **OpenClaw** | ✅ Verified | [`openclaw-plugin/`](openclaw-plugin) |
| **OpenAI Codex** | ✅ Verified | [`codex-plugin/`](codex-plugin) |
| **Hermes** | ⚠️ Experimental | [`hermes-plugin/`](hermes-plugin) |

DeepSeek Harness, Kimi Code, OpenClaw, and Codex are verified end-to-end with firmware **0.4.4**:
session tracking, `Agent/Project` grouping, running/done/error colors, the `/passport`
setup page where the host provides one, and multi-agent board merging. OpenClaw was
installed in a real OpenClaw and verified end-to-end: plugin install, LAN auto-discovery,
board pushes, and `/passport` served by the Gateway. Codex was verified in the ChatGPT
desktop app: hook installation, the hook trust grant, a real conversation whose session
appeared on the device as running and then done, and daemon push to the device. Claude Code
and Hermes are experimental: their state machines and hook adapters are tested, but they
have not yet been loaded in their real hosts. Firmware **0.4.5** raises the board to
8 sources / 16 sessions, rejects new sources instead of evicting active ones while all
eight slots are busy, and makes both board pages scroll; those changes were verified on
hardware for capacity, source admission, TTL cleanup, and scrolling.

More agent runtimes can be supported by adding another host plugin and sending
the same snapshot to the device HTTP API; they are not marked verified until
tested on hardware. The firmware keeps at most **8 sources**, **16 sessions** in
total and **8 sessions per source** on screen (`AGENT_NOTIFY_SOURCE_MAX 8`,
`AGENT_NOTIFY_SESSION_MAX 16`, `AGENT_NOTIFY_SOURCE_SESSIONS 8`), and drops a
silent source after 20 seconds. All six supported runtimes fit at once; a new
source is rejected while all eight slots are busy, rather than evicting an
active one.

> **AI agents:** if you are asked to install Agent Notice, read [`AGENTS.md`](AGENTS.md)
> and follow the section for your host. For the full setup, API, verification, and
> troubleshooting sequence, see [`docs/AGENT-GUIDE.md`](docs/AGENT-GUIDE.md).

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
DSH / Kimi Code / Claude Code / OpenClaw / Hermes / Codex events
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
| DSH `turn/start` / Kimi `TurnStarted` / Claude `UserPromptSubmit` / OpenClaw `before_agent_run` / Hermes `pre_llm_call` / Codex `UserPromptSubmit` | `running` (orange) |
| DSH `turn/end` + completed / Kimi `Stop` / Claude `Stop` / OpenClaw settled lifecycle `end` / Hermes `post_llm_call` / Codex `Stop` | `done` (green) |
| DSH error/blocked / Kimi `StopFailure` / Claude `StopFailure` / OpenClaw settled lifecycle `error` / Hermes failure | `error` (red) |
| aborted, interrupted, or never started / Claude `SessionStart` / OpenClaw `session_start` / Hermes `on_session_start` / Codex `SessionStart` / `Interrupt` | hidden `idle` |

OpenClaw's `before_agent_run` / `agent_end` hooks are attempt-level. Only a lifecycle
event with `executionSettled: true` finishes a session; a yielded end that waits on
children or background work keeps it `running`.

Project identity is the last path segment of the session's `cwd`, splitting on both `\` and `/`, so Windows and POSIX paths behave the same; the session label is the platform's session title when available, otherwise the first real user message, truncated to 11 characters. Claude Code uses `session_title` when the `SessionStart` payload provides it. OpenClaw and Hermes prefer their hook `session_title` and otherwise fall back to the first prompt. Subagent sessions are excluded where the host exposes an agent marker. Each group is rendered as `Agent/Project`.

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

Install the adapter for the host you actually use. OpenClaw and Hermes auto-discover the device by scanning the local `/24` subnet. DSH, Kimi Code, and Claude Code open a `/passport` page; once the USB port is connected, the page reads the device address over the serial protocol (`wifi.status`) and saves it, and a manual field remains for a device that is attached elsewhere. All four page-hosting adapters serve the same page source. No hardware pairing page is required.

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

Install the bundle from [`dsh-plugin/`](dsh-plugin) using your DSH profile tooling, then open **DSH Settings → AI Passport** and click **在系统浏览器打开配置页**, or ask the agent to call `passport_setup`. The plugin starts its own loopback setup service and opens a URL such as:

```text
http://127.0.0.1:<setup-port>/passport
```

Do not open DSH's own `/passport` URL: it requires a DSH session and returns 401 in a system browser. Use desktop Chrome or Edge for the plugin's setup service, where Web Serial is available. Connect the device over USB, join a 2.4 GHz Wi-Fi network, and the plugin saves the device URL for board updates.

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

#### OpenClaw

Install [`openclaw-plugin/`](openclaw-plugin) as a local OpenClaw plugin:

```bash
openclaw plugins install "<Agent-Notice path>/openclaw-plugin" --force --accept-capabilities
openclaw plugins enable agent-notice
```

`--force` is required because a local path is not a ClawHub source, and
`--accept-capabilities` approves the conversation-read contract. Reinstalling over an
existing disabled plugin keeps it disabled, so run `openclaw plugins enable agent-notice`
to make sure it is active.

The setup page is `http://127.0.0.1:<gateway-port>/passport`; find the port with
`openclaw gateway status`, or just run `openclaw agent-notice url`. On first run with
no config, the plugin scans the local `/24` subnet for `GET /api/v1/health` and writes
`~/.openclaw/agent-notice.json` automatically. The token is left empty; add it manually
if the device requires one.

Uninstalling leaves a disabled `plugins.entries.agent-notice` entry behind; remove it
with `openclaw config unset plugins.entries.agent-notice`. `/passport` returns HTTP 200
even when the plugin is not installed (the Gateway serves its Control UI for unknown
paths), so confirm you have the real page by the presence of `passport-host` in the
HTML (its document title is "AI Passport · 配网", not "OpenClaw Control").

The plugin uses `definePluginEntry` and typed `api.on` hooks for
`session_start` / `before_agent_run` / `agent_end` / `session_end`, plus the
Agent lifecycle subscription for settled outcomes (OpenClaw's `agent_end` is
attempt-level, so it cannot decide done/error on its own).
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

#### Codex

ChatGPT desktop app (which bundles Codex) or Codex CLI 0.177+, with Node.js 18+ on `PATH`. From the repository root:

```bash
node codex-plugin/install.mjs
```

`codex-plugin/` is a Codex plugin package (`.codex-plugin/plugin.json` + bundled
`hooks/hooks.json`); the repository root carries the local marketplace index
(`.agents/plugins/marketplace.json`). The installer registers that marketplace, installs
`agent-notice@agent-notice`, grants the plugin's hooks trust through Codex's app-server RPC
(`hooks/list` → `config/batchWrite`; plugin hooks are untrusted by default and Codex drops
them silently until trusted — in the ChatGPT app use **Trust all** on the plugin detail
page), and removes handlers an older version
wrote to `~/.codex/hooks.json`. The plugin then appears on the ChatGPT Plugins page; restart
the app if it does not. To remove everything, run `node codex-plugin/uninstall.mjs` — the
app's own uninstall leaves the marketplace registration, hook trust records and
`~/.codex/agent-notice/` behind.

**Manual install in the ChatGPT desktop app**

1. Open **Plugins**, click **Add** → **Add plugin marketplace**, enter the absolute path of this repository (for example `D:\Project\AI-passport\Agent-Notice`), and click **Add marketplace**.

   <img src="codex-plugin/assets/install/01-add-marketplace.png" width="560" alt="Adding the repository as a plugin marketplace">

2. In the marketplace list, click **+** next to **Agent Notice** to install the plugin.

   <img src="codex-plugin/assets/install/02-install-plugin.png" width="560" alt="Installing the Agent Notice plugin">

3. After installation, open the plugin detail page and click **Trust all** (全部信任) so the four bundled hooks can run.

   <img src="codex-plugin/assets/install/03-trust-hooks.png" width="560" alt="Trusting the bundled hooks">

4. Send any message — a new conversation, or the next message in an existing one; the first hook event after install opens the `/passport` setup page.

   <img src="codex-plugin/assets/install/04-open-setup.png" width="560" alt="First session triggers the setup page">

The first Codex message after install (and after a plugin update) opens the bundled
`/passport` setup page in the system browser — a new conversation works, and so does the
next message in an existing conversation. Connect the device over USB-C and
configure Wi-Fi. Reopen it later with `node codex-plugin/setup-web.mjs --open`, or configure
without the page: `node codex-plugin/setup.mjs --url http://<ip>:8080 [--token <token>]`
(`--clear` removes it). If no config exists, the first hook also starts a background `/24`
scan and writes `~/.codex/agent-notice/config.json`.

Codex events: `SessionStart` → idle (hidden), `UserPromptSubmit` → running, `Stop` → done,
`Interrupt` → idle. Codex has no error hook and no `SessionEnd`.

Known limitations: Codex splits hook commands on spaces without stripping quotes, so a
plugin cache path containing spaces is not supported; there are no error or end events; and
subagent sessions are not filtered out. See [codex-plugin/README.md](codex-plugin/README.md).

### 5. Power on

The device boots directly into **Agent Link** and starts Wi-Fi and the HTTP board service. Long-press OK returns to the normal menu.

Start a DSH, Kimi Code, Claude Code, OpenClaw, Hermes, or Codex session and the board updates from the 5-second snapshot heartbeat.

## Repository layout

```text
AGENTS.md            AI-agent install prompts for each supported host
dsh-plugin/          DSH Host plugin, setup page, tools, session tracking
kimi-code-plugin/    Kimi Code plugin, hooks, daemon, device setup
claude-code-plugin/  Claude Code plugin, hooks, daemon, device setup (experimental)
openclaw-plugin/     OpenClaw plugin, typed hooks, device config
hermes-plugin/       Hermes Python plugin, hooks, device config (experimental)
codex-plugin/        Codex plugin package: hooks, install/trust, setup page, device setup
.agents/plugins/marketplace.json Local Codex marketplace index (plugin path ./codex-plugin)
firmware/            Firmware patch and apply/build instructions
setup/               Independent device setup: flasher + Wi-Fi (no Agent required)
setup/flasher/       Browser flasher and firmware artifacts, served by setup/
dsh-plugin/flasher/  Byte-identical mirror of setup/flasher, so the DSH plugin works when it is copy-installed
packages/shared/     Shared board, protocol, config, discovery, setup server, daemon (generated into each plugin's shared/)
packages/conformance/ Host-agnostic board cases, shared by Node and Python
.github/workflows/   CI: per-host unit tests + cross-host consistency checks
docs/AGENT-GUIDE.md  AI-agent usage, API, verification, troubleshooting
assets/device-sessions.jpg   Session board screenshot
assets/device-agents.jpg     Per-agent summary screenshot
LICENSE              MIT
```

The `setup/` page files (`index.html`, `app.js`, `style.css`) are generated from
`packages/shared/src/web`; change the source there and run
`node packages/shared/build.mjs` instead of editing the copies by hand.
`setup/flasher/firmware/BUILD.txt` records which firmware commit the flasher
binaries were built from.

## Board rules

- **Group** — `AgentName/Project`, e.g. `DSH/AI-passport` or `Kimi Code/login-page`
- **Session** — platform session title when available, otherwise the first real user message; max 11 characters
- **Project** — last segment of `cwd` (both `\` and `/`), max 14 characters
- **Running** — DSH `turn/start`, Kimi Code `TurnStarted`, Claude Code `UserPromptSubmit`, OpenClaw `before_agent_run`, Hermes `pre_llm_call`, Codex `UserPromptSubmit`
- **Done** — DSH `turn/end` with `completed`, Kimi Code `Stop`, Claude Code `Stop`, OpenClaw settled lifecycle `end`, Hermes `post_llm_call`, Codex `Stop`
- **Error** — DSH error/blocked/max-tokens, Kimi Code `StopFailure`, Claude Code `StopFailure`, OpenClaw settled lifecycle `error`, Hermes failure
- **Idle (hidden)** — the session exists but has no active turn: before the first prompt, after Kimi Code `Interrupt`, after a DSH aborted/interrupted turn, or on Codex `SessionStart` / `Interrupt`. It is not sent to the board.
- **Sorting** — group by project (a project's rank is its best state) → source → project → state → session label → id, so projects with running work come first; hidden idle sessions do not participate.
- **Retention** — idle is never sent; running entries are kept for 2 hours, and done/error entries for 15 minutes
- **Capacity** — at most **8** sources, **8** sessions per source and **16** sessions on the merged board; hosts and the firmware truncate in the ordering above, so extra entries never accumulate
- **Source slots** — at most 8 sources; when all are busy, a new source is rejected (`tracked:false`) instead of evicting an active one, and a source that stops pushing frees its slot after 20 seconds
- **Push mode** — full snapshot on state changes plus a 5 s heartbeat; no assistant response body is transferred
- **Multi-agent** — each host sends a `source`; the device merges DSH, Kimi Code, Claude Code, OpenClaw, Hermes, and Codex snapshots into one stable board, so alternating pushes do not flicker or retrigger audio
- **Audio cues** — short tones for ready, running, done, error, and manual notifications; heartbeats stay silent
- **Boot behavior** — the device boots directly into Agent Link and starts Wi-Fi/HTTP automatically; long-press OK opens the menu

## Testing

Run the suites locally from the repository root:

```bash
node --test packages/shared/test/protocol.test.mjs packages/shared/test/golden.test.mjs
node --test openclaw-plugin/test/*.test.mjs
node --test kimi-code-plugin/test/core.test.mjs
node --test claude-code-plugin/test/core.test.mjs
node --test codex-plugin/test/core.test.mjs
PYTHONPATH=hermes-plugin python -m unittest discover -s hermes-plugin/test
# PowerShell: $env:PYTHONPATH='hermes-plugin'; python -m unittest discover -s hermes-plugin/test
python packages/conformance/run_hermes.py --strict
node packages/shared/build.mjs --check
```

CI ([`.github/workflows/tests.yml`](.github/workflows/tests.yml)) runs these on every push, and
`build.mjs --check` fails when a generated page or shared copy is stale.

## Security

- The DSH `/passport` page is served from the DSH loopback origin; the Kimi Code and Claude Code plugins each serve their own loopback `/passport` page. None of these pages exposes a LAN listener.
- OpenClaw serves the page on its Gateway with a plugin-level route (not the Gateway token) and rejects every non-loopback request with 403. The standalone `setup/` page is a local static server that also binds `127.0.0.1`.
- Wi-Fi credentials move only from the page to the device over USB serial.
- The device URL and optional token are stored in DSH credentials, the Kimi Code home, Claude Code's `CLAUDE_PLUGIN_DATA`, `~/.openclaw/agent-notice.json`, `~/.codex/agent-notice/config.json`, or `~/.hermes/agent-notice.json`, not in this repository.
- The device HTTP API is intended for a trusted LAN. Set a token before exposing the device beyond that network.

## Acknowledgements

- [FoloToy AI Passport](https://github.com/FoloToy/ai-passport) — open wearable AI hardware and BSP.
- [DeepSeek Harness](https://github.com/deepseek-ai) — agent runtime and plugin host.
- [Kimi Code](https://github.com/MoonshotAI/kimi-code) — CLI agent with local plugin hooks.
- [Claude Code](https://code.claude.com/) — agent runtime with plugin hooks.
- [OpenClaw](https://openclaw.ai/) — open agent gateway with a typed plugin SDK.
- [Hermes](https://hermesagent.com/) — agent runtime with a Python plugin system.
- [Codex](https://openai.com/codex/) — OpenAI's coding agent with lifecycle hooks.
- [LVGL](https://lvgl.io/) — embedded UI.
- [Noto Sans SC](https://fonts.google.com/noto/specimen/Noto+Sans+SC) — CJK glyphs, SIL Open Font License 1.1.

## License

[MIT](LICENSE) © 2026 DHLlib
