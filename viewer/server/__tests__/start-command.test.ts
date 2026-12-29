import { spawn } from "node:child_process"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"

const viewer = fileURLToPath(new URL("../..", import.meta.url))

/**
 * `tsx <file>` stands in front of the program and passes signals on. It gives
 * the program 30 ms to answer, and then kills it. A busy server was killed
 * that way, and the prototypes it ran stayed behind.
 *
 * npm runs the command in a shell, and a shell does not pass signals on at all.
 * Some step aside for the program by themselves, but the one in our image does
 * not, so the command has to say `exec`.
 */
describe("the start command", () => {
  it.each(["start", "start:local"])("lets a busy server stop by itself: npm run %s", async (name) => {
    const { scripts } = JSON.parse(await readFile(join(viewer, "package.json"), "utf8")) as { scripts: Record<string, string> }
    const folder = await mkdtemp(join(tmpdir(), "desde-start-"))
    const program = join(folder, "busy.ts")
    await writeFile(join(folder, "empty.env"), "")
    await writeFile(
      program,
      `process.on("SIGTERM", () => { console.log("stopped by itself"); process.exit(0) })
       const block = (): void => { const from = Date.now(); while (Date.now() - from < 200); setTimeout(block, 5) }
       console.log("up")
       setTimeout(() => process.exit(1), 5000)
       block()`,
    )
    const command = scripts[name]!.replace("server/index.ts", program).replace(".env.local", join(folder, "empty.env"))
    // With something left to do, no shell steps aside by itself.
    const child = spawn("sh", ["-c", `${command}\n:`], {
      cwd: viewer,
      env: { ...process.env, PATH: `${join(viewer, "node_modules/.bin")}:${process.env.PATH}` },
    })
    let out = ""
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk
      if (chunk.includes("up")) child.kill("SIGTERM")
    })
    // Not "close": a program that was left behind would hold that back for ever.
    await new Promise((done) => child.once("exit", done))
    await vi.waitFor(() => expect(out).toContain("stopped by itself"), { timeout: 2000 })
  })
})
