# AI Passport DSH bridge

A local DSH Host plugin that serves an AI Passport setup page at:

```text
http://127.0.0.1:<DSH-port>/passport
```

The page uses the browser's Web Serial API to talk to an AI Passport over USB. Wi‑Fi credentials are sent directly from the page to the device over the serial link; they are not sent to DSH, the model, or a remote service.

## Scope

- Registers `/passport` and `/passport/api/*` on the DSH web server.
- Serves the setup page, stylesheet, and browser script from the package.
- Web Serial setup: `ping`, `wifi.set`, serial notification toast.
- Adds an **AI Passport** section in DSH Settings with device status and an “open setup page in system browser” action.
- `passport_setup` opens the same page in the default browser, so the port never has to be remembered.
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
- The device flashed with the matching Agent Notice firmware. It boots directly into the `Agent Link` board and starts the service automatically; long-press OK returns to the menu.
- Same LAN as the device; 2.4 GHz Wi-Fi; device reachable at the saved `http://<ip>:8080`.
- Close `idf.py monitor` or any other program holding the USB serial port during setup.

## Browser flasher

If the device does not have Agent Notice firmware yet, open the local flasher while DSH is running:

```text
http://127.0.0.1:<DSH-port>/passport/flasher/
```

It writes the bootloader, partition table, and application over Web Serial and preserves NVS.

The flasher assets ship **inside this package** (`dsh-plugin/flasher/`, a byte-identical mirror of `setup/flasher/` produced by `node packages/shared/build.mjs`), so the route keeps working when DSH installs the plugin into a profile `node_modules` directory instead of linking the checkout. Do not edit `dsh-plugin/flasher/` by hand; change `setup/flasher/` and rebuild.

## Security notes

- The page is served on the DSH loopback origin; it does not expose a LAN listener.
- Wi-Fi credentials stay in the page and the USB serial link; they are not stored by the Host.
- The device URL and optional device token are stored in DSH credentials.
- The device HTTP token is empty by default until a token is set through the serial protocol; use this on a trusted LAN only.
- Session labels are rendered with a GB2312 font subset; rare or traditional characters may show a placeholder.
