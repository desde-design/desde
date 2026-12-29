---
description: Say whether this work is in Desde, whether it syncs, and what to do if it doesn't. It only looks
allowed-tools: Bash(node:*)
---

Run `node "${CLAUDE_PLUGIN_ROOT}/dist/desde.mjs" status`. It starts no sync and changes nothing.

Tell the user what it printed, with the link when there is one. If it names a problem, say what happened and what to do, in its words. Do not run another Desde command unless the user asks for it, and do not edit any file.
