---
description: Connect this repo to Desde
argument-hint: https://desde.example.com
allowed-tools: Bash(node:*)
---

Run this command with a timeout of 330000 ms. It opens Desde in the user's browser and waits up to 5 minutes for them to approve:

`node "${CLAUDE_PLUGIN_ROOT}/dist/desde.mjs" connect $ARGUMENTS`

If there is no address after `connect`, ask the user for the address of their Desde first.

Then tell the user in one or two sentences what the command printed. Do not edit any file.
