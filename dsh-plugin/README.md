# AI Passport DSH bridge

A local DSH Host plugin that opens an AI Passport setup page from an independent loopback service. Use `passport_setup` or the **AI Passport** settings button; both start the local setup service and open it in the system browser. The URL is assigned by the plugin, for example:

```text
http://127.0.0.1:<setup-port>/passport
```

The page is deliberately not mounted on DSH's own web server. That server requires a DSH session, while the system browser opened by the desktop client has no such session, so the old `http://127.0.0.1:<DSH-port>/passport` URL returns 401. The setup service is a plugin-owned loopback listener and needs no DSH login.

The page uses the browser's Web Serial API to talk to an AI Passport over USB. Wi‑Fi credentials are sent directly from the page to the device over the serial link; they are not sent to DSH, the model, or a remote service.

## Scope

- Registers the DSH-settings health/open endpoints on the DSH web server; the authenticated DSH client calls those.
- Starts a separate `127.0.0.1` setup service that serves `/passport` (page, stylesheet, browser script) and `/passport/flasher/` without requiring a DSH session.
- Saves the device address through the setup service's API into the same DSH credential record used by the push path.
- Web Serial setup: `ping`, `wifi.set`, serial notification toast.
- Adds an **AI Passport** section in DSH Settings with device status and an “open setup page in system browser” action.
- `passport_setup` opens the plugin's local setup page in the default browser, so the port never has to be remembered.
- Reads the device address over USB serial (`wifi.status`) as soon as the port connects, then saves `{ deviceUrl, token }` in a DSH credential record. The board is pushed without typing an address; a manual field remains for a device that is not attached to this machine.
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
@PASSPORT {"cmd":"notify","title":"Done","summary":"...","status":"success"}
```

The device HTTP app exposes:

```text
GET  /api/v1/health
GET  /api/v1/status
POST /api/v1/notify
POST /api/v1/sessions
```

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
- The device flashed with the matching Agent Notice firmware. It boots directly into the `Agent Link` board and starts the service automatically; long-press OK returns to the menu.
- Same LAN as the device; 2.4 GHz Wi-Fi; device reachable at the saved `http://<ip>:8080`.
- Close `idf.py monitor` or any other program holding the USB serial port during setup.

## Browser flasher

If the device does not have Agent Notice firmware yet, use the flasher link on the plugin's local setup page. The setup page and `/passport/flasher/` are served by the same plugin-owned loopback service, so the flasher works from a standalone system browser without DSH login.

It writes the bootloader, partition table, and application over Web Serial and preserves NVS.

The flasher assets ship **inside this package** (`dsh-plugin/flasher/`, a byte-identical mirror of `setup/flasher/` produced by `node packages/shared/build.mjs`), so the route keeps working when DSH installs the plugin into a profile `node_modules` directory instead of linking the checkout. Do not edit `dsh-plugin/flasher/` by hand; change `setup/flasher/` and rebuild.

## Security notes

- The setup page is served by a separate plugin-owned loopback HTTP service; it does not expose a LAN listener. It is started on demand and stops when the plugin is unloaded.
- The DSH web server keeps only the DSH-settings health/open APIs, which remain behind DSH session authentication.
- Wi-Fi credentials stay in the page and the USB serial link; they are not stored by the Host.
- The device URL and optional device token are stored in DSH credentials.
- The device HTTP token is empty by default until a token is set through the serial protocol; use this on a trusted LAN only.
- Session labels are rendered with a GB2312 font subset; rare or traditional characters may show a placeholder.
