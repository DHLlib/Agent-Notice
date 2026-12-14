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

- `main/agent_notify.c` / `.h` — Wi-Fi STA, HTTP API, USB `@PASSPORT` serial, source registry.
- `main/agent_board.c` / `.h` — host-agnostic board logic: state parsing, ordering, source TTL, merge. No ESP-IDF dependency, so it is testable on a workstation.
- `main/demo_agent_notify.c` — project/session board page with scrolling session and agent-summary pages; LVGL rows are created on demand for the visible page.
- `main/agent_sfx.c` / `.h` — notification sounds.
- `tests/test_agent_board.c` — host test for the board logic, run by `tools/validate.sh --static`.
- `tools/validate.sh` — validation entry point (`--all`, `--static`, `--firmware`).
- `assets/fonts/app_font_14_cjk.c`, `16`, `20` — Noto Sans SC GB2312 subsets, plus `NOTICE.txt`.
- `main/CMakeLists.txt`, `main/demo.h`, `main/main.c`, `sdkconfig.defaults`.
- `CMakeLists.txt` — `set(PROJECT_VER "0.4.5")`, the single place the firmware version is defined; it lands in the app descriptor and is what `/api/v1/health` reports.

The patch does not touch `docs/`; those files exist only in the firmware repository.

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

`source` identifies the host (for example `DSH` or `Kimi Code`). The device keeps one snapshot per source, merges them into a stable project-ordered board, and expires a silent source after 20 seconds. Multiple agents can therefore push at the same time without overwriting each other. The merged board holds up to **16 sessions**, and **8 per source**; at most 8 sources are tracked. When every source slot is busy, a new source is rejected (`tracked:false`) until a silent source expires instead of evicting an active one. Each group header is rendered as `source/project`.

`POST /api/v1/sessions` replies `202` with `{ ok, source, tracked, count }`. A new source rejected because all eight slots are busy gets `tracked:false`, `count:0` and `reason:"source slots full"`; existing sources can still update normally.

States: `running`, `done`, `error`. `idle` is accepted for compatibility but filtered out of the displayed board.
