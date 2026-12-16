# Agent Notice for Kimi Code

A local Kimi Code plugin that shows **project / session state** on a FoloToy AI Passport.

```text
Kimi Code session
  SessionStart / TurnStarted / Stop / StopFailure / Interrupt / SessionEnd
        │
        ▼
plugin hooks ── state.json ── 5s daemon ── Wi-Fi ──► AI Passport board
```

It sends only project, 11-character session label, and state. It never sends the assistant's response body.

Session labels use Kimi's session title when available, otherwise the user's first
prompt. The title is re-read from the Kimi session state so renames apply without
a new hook; subagent delegation prompts and system prompts are ignored, with the
session id as the final fallback.

## Requirements

- Kimi Code CLI 2.7 or newer with plugin hooks support.
- Node.js 18+ on `PATH` (the hooks and daemon run on Node).
- A FoloToy AI Passport flashed with Agent Notice firmware **0.4.6+**, on the same LAN.
- Device reachable at `http://<device-ip>:8080`.

The device must already be connected to Wi-Fi (or be provisioned over USB in the page). This plugin ships its own `/passport` setup page (`setup-web.mjs`) using the shared setup-server. Device config is shared across hosts in `~/.ai-passport.json`; old `~/.kimi-code/agent-notice/config.json` is migrated and retained.

## Install

From this directory:

```text
/plugins install <absolute-path-to-kimi-code-plugin>
/plugins enable agent-notice
/reload
```

Or use the `/plugins` UI in Kimi Code and select this directory.

Start a Kimi Code session after enabling. Only when no device is configured and the
machine-wide onboarding marker is still unused does the first session open the setup
page once. Reinstalling or updating while a device is already configured, or after
another host has already used the marker, does not pop the page again; use
`/agent-notice:setup` when needed.

### Windows upgrade note

If `/plugins install` fails with `EBUSY` or `resource busy or locked`, a previously started daemon still holds the managed plugin directory. Stop it and retry:

```powershell
node "$env:USERPROFILE\.kimi-code\plugins\managed\agent-notice\daemon.mjs" --stop
```

Version 0.1.2 and newer keep the daemon's working directory in `~/.kimi-code/agent-notice`, so future reinstalls do not lock the plugin directory.

The daemon checks `~/.kimi-code/plugins/installed.json` every heartbeat and exits
when the plugin is uninstalled or disabled, or when the managed plugin directory
disappears. Its version/install identity is recorded in `daemon.version`; the
next hook after an install, reinstall, or update stops any daemon with a
different identity and starts the new one.

The plugin manifest is [`kimi.plugin.json`](kimi.plugin.json); its hooks run with the plugin root as their working directory.

## Configure the device

The first Kimi Code session opens the setup page once when no device is configured and
the machine-wide marker is unused. Later sessions stay silent.

To open it again, use the plugin command:

```text
/agent-notice:setup
```

It stops any previous setup service, clears its descriptor, starts a fresh setup
service in the background, opens the browser, and returns immediately. The
background service exits when its page has been idle for 30 minutes, or within a
few seconds after the plugin directory disappears (uninstall), so it cannot keep
a stale port or a Web Serial connection alive after the plugin is gone.

Manual fallback:

```bash
node setup-web.mjs --open
```

Or start it without opening a browser:

```bash
node setup-web.mjs
```

Open the printed URL:

```text
http://127.0.0.1:8787/passport
```

If 8787 is already in use, the server automatically picks the next free port and prints the actual URL.

Connect the AI Passport over USB-C, join 2.4 GHz Wi-Fi, and choose the token
action explicitly. The page writes the result to the shared `~/.ai-passport.json`;
network pairing only verifies a token the device already has, while generating,
changing, or clearing the device token requires USB. The Wi-Fi password moves
only between the page and the USB serial port; it is never sent to Kimi Code or the model.

Alternative CLI:

```bash
node setup.mjs --url http://192.168.1.20:8080
```

Optional token:

```bash
node setup.mjs --url http://192.168.1.20:8080 --token your-token
```

The command performs read-only health/auth verification, saves the device in the shared
registry, and sends one test notification. Network pairing never modifies the device token:

```text
~/.ai-passport.json
```

`--status` prints the shared config summary (no token), and `--clear` only clears the active
selection while keeping saved devices/tokens. You can also set:

```text
AGENT_NOTICE_DEVICE_URL
AGENT_NOTICE_TOKEN
AGENT_NOTICE_HOME        # override state/config directory for tests
```

The URL and token must be used as a complete pair. Setting only the URL or only a non-empty
token is treated as an incomplete override (unconfigured + visible warning), and it never
borrows a token saved for another device.

## Hook mapping

| Kimi Code event | Board state |
| --- | --- |
| `SessionStart` | `idle` (hidden) |
| `UserPromptSubmit` | label captured |
| `TurnStarted` | `running` (orange) |
| `Stop` | `done` (green) |
| `StopFailure` | `error` (red) |
| `Interrupt` | `idle` (hidden) |
| `SessionHeartbeat` | keep alive |
| `SessionEnd` | remove session |

Idle sessions are intentionally not sent to the device. The board only displays running, completed, and failed work.

All live sessions are stored in one state file, so multiple projects and sessions are pushed as a **full snapshot** rather than only the current session.

The hook also starts a detached daemon that pushes the full snapshot every 5 seconds. This lets a rebooted device or a newly opened Agent Link board converge without waiting for the next task event.

The snapshot includes `"source": "Kimi Code"`. The firmware keeps one board per source, merges DSH and Kimi Code sessions together, and expires a source after 20 seconds without a push. Running both hosts at once therefore does not overwrite the other board or retrigger the same audio cues. Group headers are rendered as `Kimi Code/<project>`.

## Files

```text
kimi.plugin.json       plugin manifest + hook rules
commands/setup.md      /agent-notice:setup launcher prompt
hooks/agent-notice.mjs hook entry point; reads JSON from stdin
lib/onboarding.mjs     install-time onboarding + forced reopen
lib/core.mjs           state, labels, board snapshot, device POST
daemon.mjs             thin launcher; the 5s loop lives in shared/daemon.mjs
setup.mjs              explicit network pairing CLI (shared pairing kernel; no auto discovery)
setup-open.mjs         stable launcher for /agent-notice:setup
setup-web.mjs          standalone /passport Web Serial setup page
setup-page/            browser page served on 127.0.0.1 (generated, do not edit)
shared/                host-agnostic modules copied from packages/shared by build.mjs
```

Runtime state:

```text
~/.kimi-code/agent-notice/config.json
~/.kimi-code/agent-notice/state.json
~/.kimi-code/agent-notice/daemon.pid
~/.ai-passport.json    # shared active/saved devices and tokens
```

`config.json` is legacy migration input and is no longer written.

## Useful commands

```bash
# Stop the background pusher
node daemon.mjs --stop

# Inspect the current board state
cat ~/.kimi-code/agent-notice/state.json

# Re-check the device
node setup.mjs --url http://192.168.1.20:8080

# State-transition tests (no device required)
node --test test/core.test.mjs
```

## Security

- The device URL and per-device token live in the shared `~/.ai-passport.json`, not in the repository; old Kimi config is retained only for rollback.
- The setup server is loopback-only, requires a per-launch session capability (URL `#cap=`) and CSRF token for writes, validates Host/Origin, and never returns saved tokens through the general config API. Same-OS-account processes are outside this boundary.
- Wi-Fi credentials are typed in this plugin's own `/passport` page and travel only over the USB serial link to the device; they never reach the plugin process, Kimi Code, or the model.
- The HTTP API is intended for a trusted LAN.

## References

- [Kimi Code hooks](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/hooks.html)
- [Kimi Code plugins](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/plugins.html)
- [MoonshotAI/kimi-code](https://github.com/MoonshotAI/kimi-code)
