// @vitest-environment node
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { build } from "esbuild"
import { describe, expect, it } from "vitest"
import { writeRepoLink } from "../link"
import { CHECK_RULE } from "../messages"
import { makeRepo } from "./helpers"

const PROGRAM = resolve("claude-plugin/dist/desde.mjs")

it("the plugin's built program is up to date", async () => {
  const built = await build({
    entryPoints: ["src/sync/cli.ts"],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    legalComments: "none",
    write: false,
  })
  const committed = await readFile(PROGRAM, "utf8")
  // Run `npm run build:plugin` and commit the result.
  expect(committed === built.outputFiles[0]?.text).toBe(true)
})

it("runs on every moment that can start or end a turn", async () => {
  const { hooks } = JSON.parse(await readFile("claude-plugin/hooks/hooks.json", "utf8")) as { hooks: Record<string, unknown> }
  expect(Object.keys(hooks).sort()).toEqual(["Interrupt", "SessionEnd", "SessionStart", "Stop", "StopFailure", "SubagentStart", "SubagentStop", "UserPromptSubmit"])
})

// Claude reads this in every conversation, and nothing else tells it about syncing.
// It used to say "sync now", and Claude told people to run it after each change.
it("tells Claude that new work syncs by itself", async () => {
  const command = await readFile("claude-plugin/commands/sync.md", "utf8")
  expect(/^description: (.*)$/m.exec(command)?.[1]).toBe("Settle a paused sync with Desde. New work and new branches sync by themselves after each turn")
})

it("takes only one side of a conflict, and says so before it does anything", async () => {
  const repo = await makeRepo()
  const said = await new Promise<{ code: number | null; err: string }>((done) => {
    const child = spawn(process.execPath, [PROGRAM, "sync", "--keep-laptop", "--keep-desde"], { cwd: repo, stdio: ["ignore", "ignore", "pipe"] })
    let err = ""
    child.stderr.on("data", (chunk) => (err += chunk))
    child.on("close", (code) => done({ code, err }))
  })
  expect(said).toEqual({ code: 1, err: "Choose one: --keep-laptop or --keep-desde.\n" })
})

it("offers three ways to settle a conflict", async () => {
  const command = await readFile("claude-plugin/commands/sync.md", "utf8")
  expect([...command.matchAll(/^- \*\*(.*?)\.?\*\*/gm)].map((m) => m[1])).toEqual([
    "Combine both",
    "Keep this computer's version",
    "Keep the version in Desde",
  ])
})

it("says whether a repo syncs, with /desde:status", async () => {
  expect(await readFile("claude-plugin/commands/status.md", "utf8")).toContain('dist/desde.mjs" status`')
  const repo = await makeRepo()
  const said = await new Promise<string>((done) => {
    const child = spawn(process.execPath, [PROGRAM, "status"], { cwd: repo, stdio: ["ignore", "pipe", "ignore"] })
    let out = ""
    child.stdout.on("data", (chunk) => (out += chunk))
    child.on("close", () => done(out))
  })
  expect(said).toBe("This repo isn't connected to Desde. Run `/desde:connect` to start.\n")
})

// Claude reads its description in every conversation, next to the rule in `messages.ts`.
it("tells Claude how to look at its own work, and that this is only for looking", async () => {
  const command = await readFile("claude-plugin/commands/check.md", "utf8")
  expect(/^description: (.*)$/m.exec(command)?.[1]).toBe(
    "Look at a change in Desde before you finish: send the work now, and get the page to open. Only for looking, because work syncs by itself after each turn",
  )
  expect(/^allowed-tools: (.*)$/m.exec(command)?.[1]).toBe("Bash(node:*)")
  expect(command).toContain('dist/desde.mjs" check`')
})

describe("the built program as a hook", () => {
  const run = (cwd: string, input: string, env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; out: string }>((done) => {
      const child = spawn(process.execPath, [PROGRAM, "hook"], { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "ignore"] })
      let out = ""
      child.stdout.on("data", (chunk) => (out += chunk))
      child.on("close", (code) => done({ code, out }))
      child.stdin.end(input)
    })

  it("never stops Claude Code, whatever it gets", async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), "desde-plain-")))
    for (const input of ["", "not json", "{}", JSON.stringify({ hook_event_name: "Stop", session_id: "s", cwd: "/nowhere" })]) {
      expect(await run(folder, input)).toEqual({ code: 0, out: "" })
    }
  })

  it("says the rule to Claude, and nothing to the person", async () => {
    const repo = await makeRepo()
    await writeRepoLink(repo, { server: "http://127.0.0.1:9", projectId: "p1" })
    const config = await realpath(await mkdtemp(join(tmpdir(), "desde-config-")))
    const { out } = await run(repo, JSON.stringify({ hook_event_name: "SessionStart", source: "compact", session_id: "s", cwd: repo }), { XDG_CONFIG_HOME: config })
    expect(JSON.parse(out)).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: CHECK_RULE } })
  })

  it("leaves a repo that isn't connected alone, also without git on this computer", async () => {
    const repo = await makeRepo()
    const config = await realpath(await mkdtemp(join(tmpdir(), "desde-config-")))
    for (const event of ["SessionStart", "UserPromptSubmit", "SubagentStart", "SubagentStop", "Stop", "Interrupt", "StopFailure", "SessionEnd"]) {
      const input = JSON.stringify({ hook_event_name: event, session_id: "s", cwd: repo, agent_id: "a1" })
      expect(await run(repo, input, { XDG_CONFIG_HOME: config })).toEqual({ code: 0, out: "" })
      expect(await run(repo, input, { XDG_CONFIG_HOME: config, PATH: "/nowhere" })).toEqual({ code: 0, out: "" })
    }
    expect(existsSync(join(repo, ".git", "desde"))).toBe(false)
    expect(existsSync(join(config, "desde"))).toBe(false)
  })
})
