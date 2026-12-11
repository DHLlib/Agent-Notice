# Agent Notice

A small, local-first notification bridge for FoloToy AI Passport, composed of:

- `dsh-plugin/` — a DeepSeek Harness (DSH) Host plugin that exposes the `/passport` setup page, agent tools, and the project/session board.
- `firmware/agent-notice.patch` — the device-side firmware change, applied on top of the FoloToy AI Passport firmware.

The device screen is a compact project/session board, not a notification article:

```text
AGENT                        1 运行
AI-passport
  还没刷到COM3                运行
Home-Theater
  悬浮框右侧怎么有一片空        空闲
```

## Design

- One DSH Agent can own multiple projects and sessions.
- Project identity comes from the session's `cwd` basename.
- Session label comes from the first real user message, truncated to 11 characters.
- `turn/start` marks a session running; `turn/end` marks it completed, failed, or idle.
- Only session state is pushed; assistant response text is not sent to the device.
- Status colors: orange = running, green = done, red = failed, grey = idle.
- The device groups sessions by project and scrolls with UP/DOWN.

## Repository layout

```text
dsh-plugin/
  index.js            Host plugin: setup page, tools, board tracking
  web/                Web Serial setup page
  locale/             Plugin catalog text
  cordis.patch.yml    DSH bundle patch
firmware/
  agent-notice.patch  Firmware patch against FoloToy AI Passport
  README.md           Apply/build/flash instructions
```

## Plugin setup

1. Install the bundle from `dsh-plugin/` in a DSH profile.
2. Open the DSH Web GUI at `/passport`.
3. Connect the device with Chrome/Edge Web Serial and configure 2.4 GHz Wi-Fi.
4. The plugin saves the device URL in DSH credentials; Wi-Fi credentials never reach DSH or the model.

## Firmware

See [`firmware/README.md`](firmware/README.md). The patch is verified against FoloToy AI Passport commit `c1edee1`.

## Security

- The page is served from the DSH loopback origin.
- Wi-Fi credentials travel only from the page to the device over USB serial.
- The device URL and optional token are stored in DSH credentials, not in this repository.
- The device HTTP API is intended for a trusted LAN. Set a token before exposing the device beyond a trusted network.
