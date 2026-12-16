# AI Passport DSH bridge

A local DSH Host plugin that opens an AI Passport setup page from an independent loopback service. Use `passport_setup` or the **AI Passport** settings button; both start the local setup service and open it in the system browser. The URL is assigned by the plugin, for example:

```text
http://127.0.0.1:<setup-port>/passport#cap=<per-launch session capability>
```

Keep the `#cap=...` fragment: the setup server requires this per-launch capability header on every API call.

The page is deliberately not mounted on DSH's own web server. That server requires a DSH session, while the system browser opened by the desktop client has no such session, so the old `http://127.0.0.1:<DSH-port>/passport` URL returns 401. The setup service is a plugin-owned loopback listener and needs no DSH login.

The page uses the browser's Web Serial API to talk to an AI Passport over USB. Wi‑Fi credentials are sent directly from the page to the device over the serial link; they are not sent to DSH, the model, or a remote service.

## Scope

- Registers the DSH-settings health/open endpoints on the DSH web server; the authenticated DSH client calls those.
- Starts the shared `127.0.0.1` setup service on demand; it serves `/passport` (page, stylesheet, browser script) and `/passport/flasher/` without requiring a DSH session.
- Reads/writes the shared device registry `~/.ai-passport.json` through the pairing kernel; the old DSH credential record is migrated and retained for rollback.
- Web Serial setup: `ping`, `wifi.set`, `config.set`/`token.clear` only inside a pending provisioning transaction, serial notification toast, explicit token actions.
- Adds an **AI Passport** section in DSH Settings with device status and an “open setup page in system browser” action.
- `passport_setup` opens the plugin's local setup page in the default browser, so the port never has to be remembered.
- The page offers **识别 COM** and **网络扫描**; network pairing only verifies/saves a device token, while USB provisioning can generate, keep, regenerate, or clear the device token with explicit user choice. Device addresses are no longer written to DSH credentials.
- Tracks live DSH sessions by project and pushes a **full session board snapshot** on `turn/start`, `turn/end`, agent status changes, and first-user-label changes.
- Pushes the same full snapshot every 5 seconds, so a rebooted device or newly opened Agent Link page converges without waiting for the next task.
- Sends only project, session label, and state (`running`, `done`, `error`); idle sessions are omitted, and assistant response text is not sent to the device.
- Marks snapshots with `"source": "DSH"` so the device can merge them with other hosts.
- Agent tools: `passport_setup` (opens the setup page in the default browser), `passport_notify`, `passport_status`.
- Device API used by the board: `POST /api/v1/sessions`.
- Manual notifications via `POST /api/v1/notify` still show a compact toast.

## Device protocol

The page writes `@PASSPORT` JSON lines over USB:

```text
@PASSPORT {"cmd":"ping"}
@PASSPORT {"cmd":"wifi.status"}
@PASSPORT {"cmd":"wifi.set","ssid":"MyWiFi","password":"..."}
@PASSPORT {"cmd":"config.set","token":"..."}
@PASSPORT {"cmd":"token.clear"}
@PASSPORT {"cmd":"notify","title":"Done","summary":"...","status":"success"}
```

The device HTTP app exposes:

```text
GET  /api/v1/health
GET  /api/v1/status
GET  /api/v1/auth
POST /api/v1/notify
POST /api/v1/sessions
```

`health` and serial `ping` include `apiVersion`, `deviceId`, `tokenRequired`, and `tokenState`;
old firmware without those fields is reported as unsupported. `/api/v1/auth` is a read-only
token check (200/401/503/404) that never enqueues a notification.

## Board rules

- Project = last segment of `session.header.cwd`, splitting on both `\` and `/` so Windows and POSIX paths behave the same.
- Session label = DSH session title when available, otherwise the first real user message, truncated to 11 characters.
- Board ordering comes from `packages/shared/src/board.mjs`: a project's rank is its best state, so projects with running work sort first; within a project, running → error → done. Idle sessions are hidden.
- Group headers are rendered as `DSH/<project>` and merged with other agent sources on the device.
- Colors: orange = running, green = done, red = failed.
- Subagent sessions are excluded.
- Live Agent status is read from `ctx.agents.list()` on every snapshot, so all running projects are included even after a Host restart.

## Requirements

- DSH Web GUI and desktop Chrome or Edge for Web Serial.
- Open the setup page with `passport_setup` or the **AI Passport** settings button, not with `http://127.0.0.1:<DSH-port>/passport`. The DSH web origin requires a DSH session and no longer serves the setup page.
- The device flashed with Agent Notice firmware **0.4.6+**. It boots directly into the `Agent Link` board and starts the service automatically; long-press OK returns to the menu.
- Same LAN as the device; 2.4 GHz Wi-Fi; device reachable at the saved `http://<ip>:8080`.
- Close `idf.py monitor` or any other program holding the USB serial port during setup.

## Browser flasher

If the device does not have Agent Notice firmware yet, use the flasher link on the plugin's local setup page. The setup page and `/passport/flasher/` are served by the same plugin-owned loopback service, so the flasher works from a standalone system browser without DSH login.

It writes the bootloader, partition table, and application over Web Serial and preserves NVS.

The flasher assets ship **inside this package** (`dsh-plugin/flasher/`, a byte-identical mirror of `setup/flasher/` produced by `node packages/shared/build.mjs`), so the route keeps working when DSH installs the plugin into a profile `node_modules` directory instead of linking the checkout. Do not edit `dsh-plugin/flasher/` by hand; change `setup/flasher/` and rebuild.

## Security notes

- The setup page is served by the DSH plugin's in-process loopback HTTP service; it does not expose a LAN listener. It is started on demand, requires a per-launch session capability plus CSRF for writes, and stops when the plugin is unloaded or DSH exits. Unlike the other hosts' background setup processes, it has no separate 30-minute idle timeout.
- The DSH web server keeps only the DSH-settings health/open APIs, which remain behind DSH session authentication.
- Wi-Fi credentials stay in the page and the USB serial link; they are not stored by the Host.
- The device URL and per-device token are stored in the shared `~/.ai-passport.json`; the general config API never returns tokens. Viewing a saved token requires an explicit, short-lived, single-use grant in the setup page.
- Same-OS-account processes can still read the user's config file; that is an explicit threat boundary, not something this plugin attempts to prevent.
- Session labels are rendered with a GB2312 font subset; rare or traditional characters may show a placeholder.
