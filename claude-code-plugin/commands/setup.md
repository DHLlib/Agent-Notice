---
description: Open the AI Passport Wi-Fi setup page.
---

Run the AI Passport setup launcher:

```bash
node "${CLAUDE_PLUGIN_ROOT}/setup-open.mjs"
```

Then use the browser page it opens. The page talks to the device over USB Web Serial; Wi-Fi credentials never go through Claude or the model.

The page uses the shared device config (`~/.ai-passport.json`). Network pairing only verifies an existing device token; generating, changing, or clearing a token requires USB.
