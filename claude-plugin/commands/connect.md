---
description: Sign this computer in to Desde, and connect this repo
argument-hint: "[https://desde.example.com]"
allowed-tools: Bash(node:*), AskUserQuestion
---

Run this command with a timeout of 330000 ms. When this computer is not signed in, it opens Desde in the user's browser and waits up to 5 minutes for them to approve:

`node "${CLAUDE_PLUGIN_ROOT}/dist/desde.mjs" connect $ARGUMENTS`

An address is only needed the first time. If the command says that the address is missing, ask the user for the address of their Desde, and run it again with that.

If it prints `choose-project`, several projects in Desde use this repo. Ask the user which one they want. If you have the AskUserQuestion tool, use it. Then run the same command again with ` --project <id>` at the end.

Then tell the user in one or two sentences what the command printed, with the link when there is one. The part "For Claude" is for you: do not repeat it. Do not edit any file.
