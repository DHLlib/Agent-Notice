---
description: Open the AI Passport setup page
---

The AI Passport setup page is served by the plugin's local setup service. Run:

```bash
node "$HOME/.kimi-code/plugins/managed/agent-notice/setup-open.mjs"
```

The launcher reuses the running setup service, or starts it in the background if
it is not running, then opens the browser and exits. It does not wait for the
service and does not need a port. Do not run `setup-web.mjs` directly.
