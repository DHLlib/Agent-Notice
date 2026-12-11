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
  <a href="dsh-plugin/README.md"><img alt="DSH plugin" src="https://img.shields.io/badge/DSH-plugin-0.3.3-5eead4?style=flat-square"></a>
  <a href="firmware/README.md"><img alt="Device: ESP32-C3" src="https://img.shields.io/badge/device-ESP32--C3-orange?style=flat-square"></a>
</p>

<p align="center">
  <a href="#quick-start"><strong>Install locally</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="firmware/README.md">Firmware</a> ·
  <a href="dsh-plugin/README.md">DSH plugin</a> ·
  <a href="https://github.com/DHLlib/Agent-Notice/issues">Issues</a>
</p>

---

<p align="center">
  <img src="assets/device.jpg" width="420" alt="Agent Notice running on a FoloToy AI Passport">
</p>

**Agent Notice** is a small, local-first companion for [DeepSeek Harness](https://github.com/deepseek-ai). It turns agent activity into a glanceable board on a 240×320 screen:

- group sessions by project;
- show the first 11 characters of the session title;
- mark running sessions orange, completed green, failed red, and idle grey;
- push state changes over the local network — never the assistant's full reply.

It runs on the open-source **[FoloToy AI Passport](https://github.com/FoloToy/ai-passport)** hardware and consists of a DSH Host plugin plus a firmware patch.

> This is an independent community project. FoloToy AI Passport is a separate open-source project; this repository is not affiliated with FoloToy.

## Why

A notification card is too much for a 240×320 display. A conversation summary is even worse.

Agent Notice answers only the questions that matter at a glance:

```text
AGENT                        2 运行
human
  kimi 和 deep               运行
AI-passport
  还没刷到COM3                运行
Home-Theater
  悬浮框右侧怎么有一片空        空闲
BettaFish
  分析一下这个项目的运行        空闲
```

No "task complete" banner. No repeated platform name. No wall of text. Just projects, sessions, and state.

## How it works

```text
DSH session events
      │
      ▼
dsh-plugin ── project/session snapshot ── Wi-Fi ──► AI Passport
      │                                                │
      │                                                ├─ 240×320 board
      └─ /passport setup page ◄── USB Web Serial ──────┘
```

The Host plugin watches session lifecycle events:

| DSH event | Board state |
| --- | --- |
| `turn/start` | `running` (orange) |
| `turn/end` + `completed` | `done` (green) |
| `turn/end` + error/blocked | `error` (red) |
| aborted or no activity | `idle` (grey) |

Project identity comes from the session's `cwd`; the session label is the first real user message, truncated to 11 characters. Subagent sessions are excluded.

## Quick start

### 1. Flash from the local DSH flasher

Start DSH and install the plugin from `dsh-plugin/`, then open:

```text
http://127.0.0.1:<DSH-port>/passport/flasher/
```

1. Connect the AI Passport with a USB-C **data** cable.
2. Click **Install Agent Notice** and choose the USB JTAG/serial port.
3. Keep the device connected until it reboots.

The flasher writes the bootloader, partition table, and application; it does not erase NVS, so Wi-Fi settings survive updates. ESP Web Tools is vendored into `flasher/esp-web-tools/`, so the page does not depend on a CDN.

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

### 2. Install the DSH plugin

Install the bundle from [`dsh-plugin/`](dsh-plugin) using your DSH profile tooling, then open:

```text
http://127.0.0.1:<DSH-port>/passport
```

Use desktop Chrome or Edge. Connect the device over USB, join a 2.4 GHz Wi-Fi network, and the plugin saves the device URL for board updates.

### 3. Power on

The device boots directly into **Agent Link** and starts Wi-Fi and the HTTP board service. Long-press OK returns to the normal menu.

Start a DSH session and the board updates from the 5-second snapshot heartbeat.

## Repository layout

```text
dsh-plugin/          DSH Host plugin, setup page, tools, session tracking
firmware/            Firmware patch and apply/build instructions
flasher/             Local browser flasher served at /passport/flasher/
assets/device.jpg    Device photo used above
LICENSE              MIT
```

## Board rules

- **Project** — basename of `session.header.cwd`
- **Session** — first real user message, max 11 characters
- **Running** — `turn/start` observed
- **Done** — `turn/end` with `completed`
- **Error** — `turn/end` with error/blocked/max-tokens
- **Idle** — aborted or no recent activity
- **Sorting** — running first, then error, done, idle
- **Retention** — completed/idle entries expire after 15 minutes when the next snapshot is built
- **Push mode** — full snapshot on state changes (80 ms coalescing) plus a 5 s heartbeat; no assistant response body is transferred
- **Audio cues** — short tones for ready, running, done, error, and manual notifications; heartbeats stay silent
- **Boot behavior** — the device boots directly into Agent Link and starts Wi-Fi/HTTP automatically; long-press OK opens the menu

## Security

- The setup page is served from the DSH loopback origin and does not expose a LAN listener.
- Wi-Fi credentials move only from the page to the device over USB serial.
- The device URL and optional token are stored in DSH credentials, not in this repository.
- The device HTTP API is intended for a trusted LAN. Set a token before exposing the device beyond that network.

## Acknowledgements

- [FoloToy AI Passport](https://github.com/FoloToy/ai-passport) — open wearable AI hardware and BSP.
- [DeepSeek Harness](https://github.com/deepseek-ai) — agent runtime and plugin host.
- [LVGL](https://lvgl.io/) — embedded UI.
- [Noto Sans SC](https://fonts.google.com/noto/specimen/Noto+Sans+SC) — CJK glyphs, SIL Open Font License 1.1.

## License

[MIT](LICENSE) © 2026 DHLlib
