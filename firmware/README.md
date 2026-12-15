# Firmware patch

`agent-notice.patch` adds the Agent Link board to the FoloToy AI Passport firmware.
The patch is currently generated for firmware **0.4.6**.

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

- `main/agent_notify.c` / `.h` — Wi-Fi STA, HTTP API, USB `@PASSPORT` serial, source registry.
- `main/agent_protocol.c` / `.h` — host-testable token, authentication, device-ID, serial-command, and notification-queue rules (no ESP-IDF dependency).
- `main/agent_board.c` / `.h` — host-agnostic board logic: state parsing, ordering, source TTL, merge. No ESP-IDF dependency, so it is testable on a workstation.
- `main/demo_agent_notify.c` — project/session board page with scrolling session and agent-summary pages; LVGL rows are created on demand for the visible page.
- `main/agent_sfx.c` / `.h` — notification sounds.
- `tests/test_agent_board.c` — host test for the board logic, run by `tools/validate.sh --static`.
- `tests/test_agent_protocol.c` — host test for the token and protocol rules, run by `tools/validate.sh --static`.
- `tools/validate.sh` — validation entry point (`--all`, `--static`, `--firmware`).
- `assets/fonts/app_font_14_cjk.c`, `16`, `20` — Noto Sans SC GB2312 subsets, plus `NOTICE.txt`.
- `main/CMakeLists.txt`, `main/demo.h`, `main/main.c`, `sdkconfig.defaults`.
- `CMakeLists.txt` — `set(PROJECT_VER "0.4.6")`, the single place the firmware version is defined; it lands in the app descriptor and is what `/api/v1/health` reports.

The patch does not touch `docs/`; those files exist only in the firmware repository.
The full device protocol reference is `docs/development/engineering/agent-notice-protocol.md`
(paired with `.zh_CN.md`) in that repository.

## Verify

```bash
./tools/validate.sh --static     # host-side board tests, needs a C compiler
./tools/validate.sh --firmware   # build-level checks
```

The same checks run in the firmware repository's CI.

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
GET  /api/v1/health       # unauthenticated liveness and identity fields
GET  /api/v1/status       # unauthenticated battery/network status
GET  /api/v1/auth         # read-only token check: 200, 401, or 503
POST /api/v1/notify       # manual one-line toast, token-protected
POST /api/v1/sessions     # full session-board snapshot, token-protected
```

`/api/v1/health`, serial `ping`, and serial `wifi.status` add these fields:

```json
{
  "apiVersion": 2,
  "deviceId": "98:c3:77:f6:dd:a8",
  "tokenState": "set",
  "tokenRequired": true
}
```

`deviceId` is the lower-case, colon-separated base MAC from eFuse. `tokenState` is
`none`, `set`, or `error`; `tokenRequired` is false only for `none`. A failed NVS
token read is reported as `error` and the protected endpoints return `503`, never
open access. `GET /api/v1/auth` is read-only and returns `200` when the token
matches (or the device is open), `401` for a wrong/missing token, and `503` for a
token-storage error. The firmware has no HTTP endpoint that sets or clears the
device token.

Tokens are 1–79 bytes of visible ASCII (`0x21`–`0x7E`); empty values, whitespace,
control characters, non-ASCII bytes, and values longer than 79 bytes are rejected.
The USB serial commands are `ping`, `wifi.status`, `wifi.set`, `wifi.reset`,
`config.set` (write a validated non-empty token), `token.clear` (erase the token
from NVS), and `notify`. `config.set` and `token.clear` are the only token
operations; serial `ping` and `wifi.status` include the identity fields above.

`POST /api/v1/notify` returns `202` when a notification is queued. The external
notification queue is fixed at 8 entries and does not drop older entries: when it
is full, HTTP returns `503` and serial `notify` returns `{"ok":false,"error":"queue full"}`.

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

`source` identifies the host (for example `DSH` or `Kimi Code`). The device keeps one snapshot per source, merges them into a stable project-ordered board, and expires a silent source after 20 seconds. Multiple agents can therefore push at the same time without overwriting each other. The merged board holds up to **16 sessions**, and **8 per source**; at most 8 sources are tracked. When every source slot is busy, a new source is rejected (`tracked:false`) until a silent source expires instead of evicting an active one. Each group header is rendered as `source/project`.

`POST /api/v1/sessions` replies `202` with `{ ok, source, tracked, count }`. A new source rejected because all eight slots are busy gets `tracked:false`, `count:0` and `reason:"source slots full"`; existing sources can still update normally.

States: `running`, `done`, `error`. `idle` is accepted for compatibility but filtered out of the displayed board.
