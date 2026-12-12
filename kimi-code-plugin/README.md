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

## Requirements

- Kimi Code CLI 2.7 or newer with plugin hooks support.
- Node.js 18+ on `PATH` (the hooks and daemon run on Node).
- A FoloToy AI Passport flashed with Agent Notice firmware, on the same LAN.
- Device reachable at `http://<device-ip>:8080`.

The device must already be connected to Wi-Fi. The one-time Wi-Fi setup page (`/passport`) ships with the DSH plugin; this Kimi Code plugin only sends board snapshots.

## Install

From this directory:

```text
/plugins install <absolute-path-to-kimi-code-plugin>
/plugins enable agent-notice
/reload
```

Or use the `/plugins` UI in Kimi Code and select this directory.

The plugin manifest is [`kimi.plugin.json`](kimi.plugin.json); its hooks run with the plugin root as their working directory.

## Configure the device

Run once from this directory:

```bash
node setup.mjs --url http://192.168.1.20:8080
```

Optional token:

```bash
node setup.mjs --url http://192.168.1.20:8080 --token your-token
```

The command checks `/api/v1/health` and writes:

```text
~/.kimi-code/agent-notice/config.json
```

You can also set:

```text
AGENT_NOTICE_DEVICE_URL
AGENT_NOTICE_TOKEN
AGENT_NOTICE_HOME        # override state/config directory for tests
```

## Hook mapping

| Kimi Code event | Board state |
| --- | --- |
| `SessionStart` | `idle` |
| `UserPromptSubmit` | label captured |
| `TurnStarted` | `running` (orange) |
| `Stop` | `done` (green) |
| `StopFailure` | `error` (red) |
| `Interrupt` | `idle` (grey) |
| `SessionHeartbeat` | keep alive |
| `SessionEnd` | remove session |

All live sessions are stored in one state file, so multiple projects and sessions are pushed as a **full snapshot** rather than only the current session.

The hook also starts a detached daemon that pushes the full snapshot every 5 seconds. This lets a rebooted device or a newly opened Agent Link board converge without waiting for the next task event.

## Files

```text
kimi.plugin.json       plugin manifest + hook rules
hooks/agent-notice.mjs hook entry point; reads JSON from stdin
lib/core.mjs           state, labels, board snapshot, device POST
daemon.mjs             5s snapshot pusher; --stop to stop
setup.mjs              device URL/token setup and health check
```

Runtime state:

```text
~/.kimi-code/agent-notice/config.json
~/.kimi-code/agent-notice/state.json
~/.kimi-code/agent-notice/daemon.pid
```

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

- The device URL and optional token live in the local Kimi Code home, not in the repository.
- Wi-Fi credentials are never handled by this plugin; they are configured on the device through the DSH setup page.
- The HTTP API is intended for a trusted LAN.

## References

- [Kimi Code hooks](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/hooks.html)
- [Kimi Code plugins](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/plugins.html)
- [MoonshotAI/kimi-code](https://github.com/MoonshotAI/kimi-code)
