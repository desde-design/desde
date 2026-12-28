import { fileURLToPath } from "node:url"
import { check } from "./check"
import { connect, connectByItself, disconnect } from "./connect"
import { git, tryGit } from "./git"
import { handleHook, newAddressLine, startDetachedSync, type HookAnswer, type HookInput } from "./hook"
import { CHECK_RULE, crashMessage, messageFor } from "./messages"
import { runSync } from "./run-sync"
import { describeStatus } from "./status"
import type { ConflictChoice } from "./sync"

const CONFLICT_FLAGS: [flag: string, keep: ConflictChoice][] = [
  ["--keep-laptop", "laptop"],
  ["--keep-desde", "desde"],
]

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
      const input = JSON.parse(await readStdin()) as HookInput
      const { person, claude } = await handleHook(input, {
        claudePid: process.ppid,
        startSync: startDetachedSync(fileURLToPath(import.meta.url)),
      }).catch((error: unknown): HookAnswer => ({ person: crashMessage(error instanceof Error ? error.message : String(error)), claude: null }))
      const answer = {
        ...(person ? { systemMessage: person } : {}),
        ...(claude ? { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: claude } } : {}),
      }
      if (person || claude) process.stdout.write(JSON.stringify(answer))
      return
    }
    case "worker":
      await connectByItself(cwd)
      await runSync({ repo: cwd, kind: args[0] === "hand" || args[0] === "hand-or-claude" ? args[0] : "claude" })
      return
    case "connect": {
      const top = await tryGit(cwd, ["rev-parse", "--show-toplevel"])
      const repo = top.code === 0 ? top.stdout.trim() : null
      const choice = args.indexOf("--project")
      const projectId = choice === -1 ? undefined : args[choice + 1]
      const server = args[0]?.startsWith("--") ? undefined : args[0]
      const result = await connect({ repo, server, projectId })
      switch (result.state) {
        case "signed-in":
          console.log("Signed in. A repo that belongs to a project in Desde connects when you start Claude Code in it.")
          return
        case "no-project":
          console.log(
            result.address
              ? `Signed in. No project in Desde uses this repo (${result.address}). Add it there, then run /desde:connect again.`
              : "Signed in. This repo has no remote named origin. Desde uses its address to find the project.",
          )
          return
        case "choose-project":
          console.log(JSON.stringify(result, null, 2))
          console.log("Several projects in Desde use this repo.")
          return
        case "connected": {
          console.log(`Connected to ${result.name}.`)
          const last = await runSync({ repo: cwd, kind: "hand", inTurn: true })
          // Claude reads this too. Without it, Claude tells people to sync after each change.
          console.log(last ? (messageFor(last) ?? "Synced. From now on, your work syncs by itself after each turn, on new branches too.") : "Another sync is running.")
          const address = last ? await newAddressLine(cwd, last) : null
          if (address) console.log(address)
          // Claude got no rule when this conversation began, because the repo wasn't connected yet.
          console.log(`\nFor Claude, not for the user:\n${CHECK_RULE}`)
          return
        }
      }
      return
    }
    case "disconnect":
      await disconnect(await git(cwd, ["rev-parse", "--show-toplevel"]))
      console.log("This copy of the repo no longer syncs with Desde. Work that is already there stays. Run /desde:connect to start again.")
      return
    case "status":
      console.log(await describeStatus(cwd))
      return
    case "check":
      console.log(await check(cwd, process.env.CLAUDE_CODE_SESSION_ID))
      return
    case "sync": {
      const keep = CONFLICT_FLAGS.filter(([flag]) => args.includes(flag)).map(([, side]) => side)
      if (keep.length > 1) throw new Error("Choose one: --keep-laptop or --keep-desde.")
      const last = await runSync({
        repo: cwd,
        kind: "claude",
        inTurn: true,
        session: process.env.CLAUDE_CODE_SESSION_ID,
        keep: keep[0],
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
