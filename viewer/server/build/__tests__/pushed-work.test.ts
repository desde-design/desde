/**
 * MOD-140, Task 25b (X34, X36, X37). GitHub is looked at when somebody opens a
 * project, and what was pushed since the last look is built.
 */
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { tmpViewerDataDir } from "../../__tests__/test-config"
import { InMemoryStorage } from "../../storage/in-memory-storage"
import { createBuildQueue } from "../build-queue"
import { createPushedWork } from "../pushed-work"
import type { BuildResult } from "../types"

const sha = (c: string) => c.repeat(40)
const settle = () => new Promise((r) => setTimeout(r, 20))

async function setup({ maxBuilds = 2 } = {}) {
  const storage = new InMemoryStorage()
  const runs: Array<{ branch: string | null; commitSha: string | null; finish: (over?: Partial<BuildResult>) => void }> = []
  const queue = createBuildQueue({
    storage,
    assets: { async put() {}, get: async () => null, async deleteDeployment() {} },
    checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
    emailConfigured: () => false,
    maxBuilds,
    runner: {
      run: ({ deployment, commitSha = null, signal }) =>
        new Promise((resolve) => {
          const finish = (over: Partial<BuildResult> = {}) =>
            resolve({ ok: true, commitSha, commitMessage: null, fileCount: 1, serve: "static", serverStart: null, ...over })
          signal?.addEventListener("abort", () => finish({ ok: false }))
          runs.push({ branch: deployment.branch, commitSha, finish })
        }),
    },
  })
  const { id } = await storage.createProject({ slug: "p", name: "p" })
  const connect = (over: { name?: string; branch?: string } = {}) =>
    storage.setProjectRepoConfig(id, {
      installationId: 1, owner: "acme", name: "widget", defaultBranch: "main", branch: "main",
      installCommand: "npm ci", buildCommand: "npm run build", outputDir: "dist", autoDeploy: false, ...over,
    })
  await connect()
  /** What is on GitHub. */
  const github: Record<string, string> = {}
  const pushedWork = createPushedWork({
    storage,
    queue: () => queue,
    branches: async () => Object.entries(github).map(([branch, commit]) => ({ branch, sha: commit })),
  })
  const open = async (during: () => unknown = () => {}) =>
    pushedWork.look((await storage.getProject(id))!, async () => void (await during()))
  const built = () => runs.map((r) => `${r.branch} ${r.commitSha?.[0] ?? "newest"}`)
  const finishAll = async () => {
    for (let n = 0; n < runs.length; n++) {
      runs[n].finish()
      await settle()
    }
  }
  const branches = async () => (await storage.listProjectBranches(id)).map((b) => b.branch)
  return { storage, queue, id, github, open, runs, built, finishAll, branches, connect }
}

describe("opening a project", () => {
  it("doesn't build main again when it looks while the first build runs, and does build what came after it", async () => {
    const { queue, id, github, open, runs, built } = await setup()
    github.main = sha("a")
    // Connecting: the newest commit, whichever that is, and a look right after.
    await queue.startFromPush(id, { branch: "main", commitSha: null, startedByUserId: null, stillWanted: () => true })
    await open()
    await settle()
    github.main = sha("b")
    await open()
    runs[0].finish({ commitSha: sha("a") })
    await settle()
    expect(built()).toEqual(["main newest"])
    await open()
    await settle()
    expect(built()).toEqual(["main newest", "main b"])
  })

  it("the first time after connecting, builds the main branch and only notes the others", async () => {
    const { github, open, built, storage, id } = await setup()
    Object.assign(github, { main: sha("a"), old: sha("b") })
    await open()
    expect(built()).toEqual(["main a"])
    expect((await storage.listProjectBranches(id)).map((b) => [b.branch, b.lastPushSha])).toEqual([
      ["main", sha("a")], ["old", sha("b")],
    ])
  })

  it("builds what was pushed since, and nothing when nothing was", async () => {
    const { github, open, built, finishAll } = await setup()
    Object.assign(github, { main: sha("a"), old: sha("b") })
    await open()
    await finishAll()
    await open()
    expect(built()).toEqual(["main a"])
    Object.assign(github, { old: sha("c"), brandNew: sha("d") })
    await open()
    await open()
    expect(built()).toEqual(["main a", "old c", "brandNew d"])
  })

  it("builds a push once when the project is opened twice, also while it waits", async () => {
    const { github, open, built, finishAll } = await setup({ maxBuilds: 1 })
    github.main = sha("a")
    await open()
    github.main = sha("b")
    await open()
    await open()
    await finishAll()
    expect(built()).toEqual(["main a", "main b"])
  })

  it("does not build a commit again that failed", async () => {
    const { github, open, built, runs } = await setup()
    github.main = sha("a")
    await open()
    runs[0].finish({ ok: false })
    await settle()
    await open()
    expect(built()).toEqual(["main a"])
  })

  it("starts the main branch first", async () => {
    const { github, open, built } = await setup({ maxBuilds: 1 })
    await open()
    Object.assign(github, { a: sha("a"), main: sha("b") })
    await open()
    expect(built()).toEqual(["main b"])
  })

  it("leaves a push alone that arrived while it was looking", async () => {
    const { github, open, built, queue, id } = await setup()
    await open()
    github.feature = sha("a")
    await open(async () => {
      await queue.startFromPush(id, { branch: "feature", commitSha: sha("b"), startedByUserId: "u1", stillWanted: () => true })
    })
    expect(built()).toEqual(["feature b"])
  })

  it("leaves a waiting push alone, so the person who pushed it still gets the email", async () => {
    const { github, open, runs, storage, queue, id } = await setup({ maxBuilds: 1 })
    await open()
    const push = (branch: string, commitSha: string) =>
      queue.startFromPush(id, { branch, commitSha, startedByUserId: "u1", stillWanted: () => true })
    await push("busy", sha("0"))
    await push("same", sha("a"))
    Object.assign(github, { busy: sha("0"), same: sha("a"), newer: sha("c") })
    // GitHub answered with `c`, and `d` was pushed before the answer was read.
    await open(() => push("newer", sha("d")))
    for (let n = 1; n <= 3; n++) {
      await vi.waitFor(() => expect(runs).toHaveLength(n))
      runs[n - 1].finish()
    }
    await settle()
    expect((await storage.listDeployments(id)).map((d) => [d.branch, d.commitSha, d.startedByUserId])).toEqual([
      ["newer", sha("d"), "u1"], ["same", sha("a"), "u1"], ["busy", sha("0"), "u1"],
    ])
  })

  it("does not take the place of a waiting build of the newest commit", async () => {
    const { github, open, runs, storage, queue, id } = await setup({ maxBuilds: 1 })
    await queue.startFromPush(id, { branch: "busy", commitSha: sha("0"), startedByUserId: null, stillWanted: () => true })
    await queue.startFromPush(id, { branch: "main", commitSha: null, startedByUserId: "u1", stillWanted: () => true })
    Object.assign(github, { busy: sha("0"), main: sha("a") })
    await open()
    runs[0].finish()
    await vi.waitFor(() => expect(runs).toHaveLength(2))
    expect((await storage.listDeployments(id))[0]).toMatchObject({ branch: "main", startedByUserId: "u1" })
  })

  it("a push that a restart forgot is found again", async () => {
    const { github, open, finishAll, queue, storage, id } = await setup({ maxBuilds: 1 })
    await open()
    Object.assign(github, { a: sha("a"), b: sha("b") })
    await open()
    expect(queue.pendingCommits(id)).toEqual(new Map([["b", sha("b")]]))
    await queue.shutdown()
    const again = createPushedWork({
      storage,
      queue: () => ({
        startFromPush: async (_, opts) => {
          started.push(opts.branch)
          return "started" as const
        },
        pendingCommits: () => new Map(),
        removeBranch: async () => true,
      }),
      branches: async () => Object.entries(github).map(([branch, commit]) => ({ branch, sha: commit })),
    })
    const started: string[] = []
    await again.look((await storage.getProject(id))!, async () => {})
    expect(started).toEqual(["b"])
    await finishAll()
  })

  it("does nothing when GitHub could not be reached", async () => {
    const { github, open, built, branches } = await setup()
    github.main = sha("a")
    await expect(open(() => { throw new Error("offline") })).rejects.toThrow("offline")
    expect(built()).toEqual([])
    expect(await branches()).toEqual([])
  })

  it("does nothing when another repo was connected meanwhile", async () => {
    const { github, open, built, connect } = await setup()
    github.main = sha("a")
    await open(() => connect({ name: "another" }))
    expect(built()).toEqual([])
  })
})

describe("a branch that is gone from GitHub", () => {
  it("loses its build at the next look, and the main branch never does", async () => {
    const { github, open, finishAll, branches, storage, id } = await setup()
    Object.assign(github, { main: sha("a") })
    await open()
    github.feature = sha("b")
    await open()
    await finishAll()
    delete github.feature
    delete github.main
    await open()
    expect(await branches()).toEqual(["main"])
    expect((await storage.getProject(id))?.activeDeploymentId).not.toBeNull()
  })

  it("stays when it was pushed while GitHub was being asked", async () => {
    const { open, branches, queue, id } = await setup()
    await open()
    await open(async () => {
      await queue.startFromPush(id, { branch: "feature", commitSha: sha("b"), startedByUserId: null, stillWanted: () => true })
    })
    expect(await branches()).toEqual(["feature"])
  })
})
