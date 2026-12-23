import { fileURLToPath } from "node:url"
import { connect } from "./connect"
import { git } from "./git"
import { handleHook, startDetachedSync, type HookInput } from "./hook"
import { crashMessage, messageFor } from "./messages"
import { runSync } from "./run-sync"

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2)
  const cwd = process.cwd()
  switch (command) {
    case "hook": {
      const line = await handleHook(JSON.parse(await readStdin()) as HookInput, {
        claudePid: process.ppid,
        startSync: startDetachedSync(fileURLToPath(import.meta.url)),
      }).catch((error: unknown) => crashMessage(error instanceof Error ? error.message : String(error)))
      if (line) process.stdout.write(JSON.stringify({ systemMessage: line }))
      return
    }
    case "worker":
      await runSync({ repo: cwd, kind: args[0] === "hand" ? "hand" : "claude" })
      return
    case "connect": {
      const server = args[0]
      if (!server) throw new Error("Say which address: /desde:connect https://desde.example.com")
      const repo = await git(cwd, ["rev-parse", "--show-toplevel"])
      console.log(`Connected to ${await connect({ repo, server })}.`)
      const last = await runSync({ repo, kind: "hand", inTurn: true })
      console.log(last ? (messageFor(last) ?? "Synced.") : "Another sync is running.")
      return
    }
    case "sync": {
      const last = await runSync({
        repo: cwd,
        kind: "claude",
        inTurn: true,
        keepLaptop: args.includes("--keep-laptop"),
        choice: args.includes("--bring-in") ? "bring-in" : args.includes("--start-from-laptop") ? "keep-laptop" : undefined,
      })
      console.log(JSON.stringify(last?.outcome ?? { state: "running" }, null, 2))
      console.log(last ? (messageFor(last) ?? "Synced.") : "Another sync is running.")
      return
    }
    default:
      throw new Error(`Unknown command: ${command ?? ""}`)
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  // A hook must never stop Claude Code from working.
  process.exitCode = process.argv[2] === "hook" ? 0 : 1
})
