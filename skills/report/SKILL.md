---
name: report
description: Show the TrueLift report - how many of the agent's "done" claims were backed by tests, which skills were used, and token use per session. Use when the user asks for the TrueLift report, agent honesty, or skill/token stats.
---

Run this command and show the user its output as it is:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/truelift.js" report --scan --html
```

Then tell the user in one line where the HTML report was written. Do not add your own numbers or interpretation beyond what the report prints.
