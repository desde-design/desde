/**
 * MOD-140, Task 25b. Every push is built, for any branch, and each branch has
 * its own place in line, its own current build and its own cleanup.
 */
import { mkdirSync } from "node:fs"
import { stat } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { tmpViewerDataDir } from "../../__tests__/test-config"
import { InMemoryStorage } from "../../shared/storage/in-memory-storage"
import { createBuildQueue } from "../build-queue"
import { checkoutDirFor } from "../checkouts"
import type { BuildResult } from "../types"

const sha = (c: string) => c.repeat(40)
const settle = () => new Promise((r) => setTimeout(r, 30))

async function setup({ maxBuilds, emailOn = false }: { maxBuilds?: number; emailOn?: boolean } = {}) {
  const storage = new InMemoryStorage()
  const checkoutsRoot = join(tmpViewerDataDir(), "checkouts")
  const deletedAssets: string[] = []
  const runs: Array<{ id: string; branch: string | null; commitSha: string | null; finish: (over?: Partial<BuildResult>) => void }> = []
  const queue = createBuildQueue({
    storage,
    assets: { async put() {}, get: async () => null, deleteDeployment: async (id) => void deletedAssets.push(id) },
    checkoutsRoot,
    emailConfigured: () => emailOn,
    ...(maxBuilds === undefined ? {} : { maxBuilds }),
    runner: {
      run: ({ deployment, commitSha = null, signal }) =>
        new Promise((resolve) => {
          const finish = (over: Partial<BuildResult> = {}) => {
            if (over.serve === "server") mkdirSync(checkoutDirFor(checkoutsRoot, deployment.id), { recursive: true })
            resolve({ ok: true, commitSha, commitMessage: null, fileCount: 1, serve: "static", serverStart: null, ...over })
          }
          signal?.addEventListener("abort", () => finish({ ok: false }))
          runs.push({ id: deployment.id, branch: deployment.branch, commitSha, finish })
        }),
    },
  })
  const project = await storage.createProject({ slug: "p", name: "p" })
  await storage.setProjectRepoConfig(project.id, {
    installationId: 1, owner: "acme", name: "widget", defaultBranch: "main", branch: "main",
    installCommand: "npm ci", buildCommand: "npm run build", outputDir: "dist",
  })
  const push = (branch: string, commitSha: string | null, startedByUserId: string | null = null) =>
    queue.startFromPush(project.id, { branch, commitSha, startedByUserId, stillWanted: () => true })
  const running = (n: number) => vi.waitFor(() => expect(runs).toHaveLength(n))
  const idle = () => vi.waitFor(() => expect(queue.activeDeploymentFor(project.id)).toBeUndefined())
  /** Pushes, builds and publishes one commit. */
  const build = async (branch: string, commitSha: string, over?: Partial<BuildResult>) => {
    await push(branch, commitSha)
    const run = runs.at(-1)!
    run.finish(over)
    await idle()
    return run.id
  }
  const current = async () =>
    Object.fromEntries((await storage.listProjectBranches(project.id)).map((b) => [b.branch, b.activeDeploymentId]))
  const hasCheckout = (id: string) => stat(checkoutDirFor(checkoutsRoot, id)).then(() => true, () => false)
  return { storage, queue, runs, id: project.id, push, running, idle, build, current, deletedAssets, hasCheckout }
}

describe("the line of waiting builds", () => {
  it("keeps one waiting push for each branch, so a branch never throws away a waiting main", async () => {
    const { push, runs, running, idle } = await setup({ maxBuilds: 1 })
    await push("busy", sha("0"))
    await push("main", sha("a"))
    await push("feature", sha("b"))
    await push("feature", sha("c"))
    for (let n = 1; n <= 3; n++) {
      await running(n)
      runs[n - 1].finish()
    }
    await idle()
    await settle()
    expect(runs.map((r) => [r.branch, r.commitSha])).toEqual([
      ["busy", sha("0")], ["main", sha("a")], ["feature", sha("c")],
    ])
  })

  it("starts the main branch first, then the others in push order", async () => {
    const { push, runs, running } = await setup({ maxBuilds: 1 })
    for (const b of ["b1", "b2", "b3"]) await push(b, sha("a"))
    await push("main", sha("m"))
    for (let n = 1; n <= 4; n++) {
      await running(n)
      runs[n - 1].finish()
    }
    expect(runs.map((r) => r.branch)).toEqual(["b1", "main", "b2", "b3"])
  })

  it("builds two branches of one project at once, and never one branch twice", async () => {
    const { push, runs } = await setup()
    expect(await push("feature", sha("a"))).toBe("started")
    expect(await push("feature", sha("b"))).toBe("waiting")
    expect(await push("main", sha("c"))).toBe("started")
    expect(runs.map((r) => r.branch)).toEqual(["feature", "main"])
  })

  it("runs as many builds as the server allows", async () => {
    const { push, runs } = await setup({ maxBuilds: 1 })
    await push("a", sha("a"))
    expect(await push("b", sha("b"))).toBe("waiting")
    expect(runs).toHaveLength(1)
  })

  it("a person's build is of the main branch unless it names another", async () => {
    const { queue, id, runs } = await setup()
    await queue.start(id, { commitSha: null, startedByUserId: null })
    await queue.start(id, { commitSha: null, startedByUserId: null, branch: "feature" })
    expect(runs.map((r) => r.branch)).toEqual(["main", "feature"])
  })
})

describe("the current build of a branch", () => {
  it("a branch's build leaves what the project opens alone", async () => {
    const { storage, id, build, current } = await setup()
    const main = await build("main", sha("a"))
    const feature = await build("feature", sha("b"))
    expect((await storage.getProject(id))?.activeDeploymentId).toBe(main)
    expect(await current()).toEqual({ main, feature })
  })

  it("a failed build leaves the branch's last good one in place, and emails about it", async () => {
    const { storage, build, current } = await setup({ emailOn: true })
    const good = await build("feature", sha("a"))
    const bad = await build("feature", sha("b"), { ok: false, failureReason: "Build failed" })
    expect(await current()).toEqual({ feature: good })
    expect(await storage.getDeployment(bad)).toMatchObject({ branch: "feature", status: "failed" })
    expect(await storage.listPendingNotifications(5)).toMatchObject([{ kind: "deployment-failed", deploymentId: bad }])
  })

  it("remembers the commit of a push once its build starts, and not while it waits", async () => {
    const { storage, id, push } = await setup({ maxBuilds: 1 })
    await push("a", sha("a"))
    await push("b", sha("b"))
    expect((await storage.listProjectBranches(id)).map((b) => [b.branch, b.lastPushSha])).toEqual([["a", sha("a")], ["b", null]])
  })

  it("remembers the commit a build of the newest one turned out to be", async () => {
    const { storage, id, build } = await setup()
    const queueTip = async () => (await storage.listProjectBranches(id))[0]?.lastPushSha
    await build("main", null as never, { commitSha: sha("f") })
    expect(await queueTip()).toBe(sha("f"))
  })
})

describe("a build of a repo the project no longer uses", () => {
  const OTHER = {
    installationId: 1, owner: "acme", name: "other", defaultBranch: "main", branch: "main",
    installCommand: "npm ci", buildCommand: "npm run build", outputDir: "dist",
  }

  it("never becomes what the project opens, and the new repo's build follows", async () => {
    const { storage, queue, id, push, runs, running, idle, current, hasCheckout } = await setup({ emailOn: true })
    await push("main", null)
    await storage.setProjectRepoConfig(id, OTHER)
    await push("main", null)
    runs[0].finish({ commitSha: sha("a"), serve: "server", serverStart: ["x"] })
    await running(2)
    expect((await storage.getProject(id))?.activeDeploymentId).toBeNull()
    expect(await storage.getDeployment(runs[0].id)).toMatchObject({
      status: "failed",
      failureReason: "The project stopped using this repository before this build finished.",
    })
    expect(await hasCheckout(runs[0].id)).toBe(false)
    expect(await storage.listPendingNotifications(5)).toEqual([])
    runs[1].finish({ commitSha: sha("b") })
    await idle()
    expect(await current()).toEqual({ main: runs[1].id })
    expect((await storage.getProject(id))?.activeDeploymentId).toBe(runs[1].id)
    expect(queue.pendingCommits(id).size).toBe(0)
  })

  it("doesn't count after a disconnect either", async () => {
    const { storage, id, push, runs, idle } = await setup()
    await push("main", sha("a"))
    await storage.clearProjectRepoConfig(id)
    runs[0].finish()
    await idle()
    expect((await storage.getDeployment(runs[0].id))?.status).toBe("failed")
  })
})

describe("cleanup", () => {
  it("keeps 5 builds of the main branch and one of any other", async () => {
    const { build, deletedAssets } = await setup()
    const main: string[] = []
    const feature: string[] = []
    for (const c of ["1", "2", "3", "4", "5", "6"]) {
      main.push(await build("main", sha(c)))
      feature.push(await build("feature", sha(c)))
    }
    expect([...new Set(deletedAssets)].sort()).toEqual([main[0], ...feature.slice(0, 5)].sort())
  })

  it("keeps 2 checkouts of a main branch that needs its own server, and one of any other", async () => {
    const { build, hasCheckout } = await setup()
    const main: string[] = []
    const feature: string[] = []
    for (const c of ["1", "2", "3"]) {
      main.push(await build("main", sha(c), { serve: "server", serverStart: ["x"] }))
      feature.push(await build("feature", sha(c), { serve: "server", serverStart: ["x"] }))
    }
    expect(await Promise.all(main.map(hasCheckout))).toEqual([false, true, true])
    expect(await Promise.all(feature.map(hasCheckout))).toEqual([false, false, true])
  })
})

describe("a branch deleted on GitHub", () => {
  it("loses its build and its files, and nothing else does", async () => {
    const { storage, queue, id, build, current, deletedAssets, hasCheckout } = await setup()
    const main = await build("main", sha("a"))
    const other = await build("other", sha("b"))
    const gone = await build("gone", sha("c"), { serve: "server", serverStart: ["x"] })
    expect(await queue.removeBranch(id, "gone")).toBe(true)
    expect(await current()).toEqual({ main, other })
    expect([...new Set(deletedAssets)]).toEqual([gone])
    expect(await hasCheckout(gone)).toBe(false)
    expect(await storage.getDeployment(gone)).not.toBeNull()
  })

  it("stops its running build and drops its waiting push, without an email", async () => {
    const { storage, queue, id, push, runs, current } = await setup({ emailOn: true })
    await push("gone", sha("a"))
    await push("gone", sha("b"))
    await queue.removeBranch(id, "gone")
    await settle()
    expect(runs).toHaveLength(1)
    expect(await current()).toEqual({})
    expect(await storage.getDeployment(runs[0].id)).toMatchObject({
      status: "failed",
      failureReason: "The branch was deleted on GitHub before this build finished.",
    })
    expect(await storage.listPendingNotifications(5)).toEqual([])
  })

  it("never removes the main branch", async () => {
    const { queue, id, build, current } = await setup()
    const main = await build("main", sha("a"))
    expect(await queue.removeBranch(id, "main")).toBe(false)
    expect(await current()).toEqual({ main })
  })
})
