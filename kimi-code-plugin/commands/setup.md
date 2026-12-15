---
description: Open the AI Passport setup page
---

The AI Passport setup page is served by the plugin's local setup service. Run:

```bash
node "$HOME/.kimi-code/plugins/managed/agent-notice/setup-open.mjs"
```

The launcher stops any previous setup service, clears its descriptor, starts a
fresh setup service in the background, opens the browser, and returns immediately.
It does not wait for the service and does not need a port. Do not run
`setup-web.mjs` directly.

The page uses the shared device config (`~/.ai-passport.json`). Network pairing only
verifies an existing device token; generating, changing, or clearing a token requires USB.
