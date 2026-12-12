# Firmware patch

`agent-notice.patch` adds the Agent Link board to the FoloToy AI Passport firmware.

## Base

Verified against FoloToy AI Passport:

```text
commit c1edee1
```

Apply from the root of a FoloToy AI Passport checkout:

```bash
git apply /path/to/Agent-Notice/firmware/agent-notice.patch
```

The patch adds:

- `main/agent_notify.c` / `.h` — Wi-Fi STA, HTTP API, USB `@PASSPORT` serial, session board.
- `main/demo_agent_notify.c` — project/session board page.
- `assets/fonts/app_font_14_cjk.c`, `16`, `20` — Noto Sans SC GB2312 subsets.
- `main/CMakeLists.txt`, `main/demo.h`, `main/main.c`, `sdkconfig.defaults`.

## Build

ESP-IDF 5.5.3:

```bash
idf.py set-target esp32c3
idf.py build
```

## Flash

Flashing the app only preserves the device NVS (Wi-Fi and token):

```bash
esptool.py --chip esp32c3 -p COM3 -b 460800 write_flash 0x10000 build/FoloToy-AI-Passport.bin
```

Use the full merged image only when a full erase/recovery is intended.

## Device HTTP API

```text
GET  /api/v1/health
GET  /api/v1/status
POST /api/v1/notify       # manual one-line toast
POST /api/v1/sessions     # full session-board snapshot
```

`POST /api/v1/sessions` payload:

```json
{
  "kind": "session-board",
  "source": "dsh",
  "sessions": [
    {
      "id": "session-…",
      "project": "AI-passport",
      "session": "还没刷到COM3",
      "state": "running"
    }
  ]
}
```

`source` identifies the host (for example `DSH` or `Kimi Code`). The device keeps one snapshot per source, merges them into a stable project-ordered board, and expires a silent source after 20 seconds. Multiple agents can therefore push at the same time without overwriting each other. The merged board holds up to 12 sessions, and each group header is rendered as `source/project`.

States: `running`, `done`, `error`. `idle` is accepted for compatibility but filtered out of the displayed board.
