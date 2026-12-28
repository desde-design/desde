import { existsSync } from "node:fs"
import { mkdir, mkdtemp, utimes } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import type { RunnerStatus } from "../../../runner/updater"
import type { ProcessLaunch, ProcessStatus, PrototypeProcesses } from "../../serve/prototype-processes"
import { createLocalRunnerLauncher, type RunnerLauncher } from "../runner-launcher"
import { UNSUPPORTED } from "../unsupported"
import { newVersionId } from "../version-id"

describe("the local runner launcher", () => {
  const id = newVersionId()
  let root: string
  let status: ProcessStatus
  let log: string
  let started: ProcessLaunch[]
  let tell: (status: ProcessStatus) => void
  let launcher: RunnerLauncher
  const keyOf = (launch: ProcessLaunch | undefined): string => JSON.parse(launch?.env.DESDE_RUNNER ?? "{}").key

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "desde-live-"))
    status = { state: "stopped" }
    log = ""
    started = []
    const processes = {
      ensure: async (target: { launch: ProcessLaunch }) => {
        started.push(target.launch)
        tell({ state: "running", port: 4000, since: "", generation: 1 })
        return { port: 4000 }
      },
      status: () => status,
      serverLog: () => log,
      subscribe: (_id: string, listener: (status: ProcessStatus) => void) => {
        tell = (next) => {
          status = next
          listener(next)
        }
        return () => undefined
      },
    } as unknown as PrototypeProcesses
    launcher = createLocalRunnerLauncher({ processes, root, serverUrl: "http://127.0.0.1:3100" })
  })

  it("gives a runner a key that ends with it", async () => {
    const spec = { versionId: id, ref: "refs/desde/live/u1/x", installCommand: "npm ci" }
    expect(launcher.address(id)).toBeNull()
    const at = await launcher.open(spec)
    expect(launcher.address(id)).toEqual(at)
    const first = keyOf(started[0])
    expect(launcher.versionForKey(first)).toBe(id)
    tell({ state: "stopped" })
    expect(launcher.versionForKey(first)).toBeNull()
    await launcher.open(spec)
    expect(keyOf(started[1])).not.toBe(first)
  })

  it("does not start a running one twice, and refuses an odd id", async () => {
    const spec = { versionId: id, ref: "refs/desde/live/u1/x", installCommand: "npm ci" }
    await launcher.open(spec)
    await launcher.open(spec)
    expect(started).toHaveLength(1)
    await expect(launcher.open({ ...spec, versionId: "../../etc" })).rejects.toThrow("Refusing")
  })

  it("says that a page load won't start one that can't run live", () => {
    status = { state: "crashed", exitCode: 1, restarts: 1, reason: "It stopped.", retryable: true, generation: 1 }
    expect(launcher.status(id)).toEqual(status)
    log = `installing\n${UNSUPPORTED} It uses nothing we know.\n`
    expect(launcher.status(id)).toEqual({ ...status, retryable: false })
  })

  it("counts from the dev server's own start once that was replaced, and only in this runner", async () => {
    const restartedAt = "2026-12-24T10:00:00.000Z"
    // desde-allow-own-server: the launcher asks a real runner over HTTP.
    const runner = createServer((_req, res) =>
      res.end(JSON.stringify({ shown: "a", shownAt: null, restartedAt, installing: false, failed: null } satisfies RunnerStatus)),
    )
    await new Promise<void>((done) => runner.listen(4000, "127.0.0.1", done))
    try {
      await launcher.open({ versionId: id, ref: "refs/desde/live/u1/x", installCommand: "npm ci" })
      expect(launcher.status(id)).toMatchObject({ state: "running", since: "" })
      await launcher.update(id)
      expect(launcher.status(id)).toMatchObject({ state: "running", since: restartedAt })
      tell({ state: "stopped" })
      expect(launcher.status(id)).toEqual({ state: "stopped" })
      tell({ state: "running", port: 4000, since: "later", generation: 2 })
      expect(launcher.status(id)).toMatchObject({ since: "later" })
    } finally {
      await new Promise((done) => runner.close(done))
    }
  })

  it("removes only the folders nobody used", async () => {
    const [old, recent] = [newVersionId(), newVersionId()]
    for (const name of [old, recent, "something-else"]) await mkdir(join(root, name))
    const longAgo = new Date(Date.now() - 8 * 24 * 60 * 60_000)
    await utimes(join(root, old), longAgo, longAgo)
    await utimes(join(root, "something-else"), longAgo, longAgo)
    expect(await launcher.removeUnused(Date.now() - 7 * 24 * 60 * 60_000)).toEqual([old])
    expect([old, recent, "something-else"].map((name) => existsSync(join(root, name)))).toEqual([false, true, true])
  })
})
