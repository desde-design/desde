/**
 * A push is never refused. It used to be: one that arrived while its project
 * was building, or while every build slot was taken, was dropped with a 200,
 * and the project stayed behind its branch until somebody pushed again.
 */
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { tmpViewerDataDir } from "../../__tests__/test-config"
import { InMemoryStorage } from "../../storage/in-memory-storage"
import type { Project } from "../../storage/types"
import { BuildInProgressError, createBuildQueue, MAX_GLOBAL_CONCURRENT_BUILDS } from "../build-queue"
import type { BuildResult } from "../types"

const always = () => true
const sha = (c: string) => c.repeat(40)

async function setup() {
  const storage = new InMemoryStorage()
  /** Builds in the order they started, each finished by hand. */
  const runs: Array<{ projectId: string; commitSha: string | null; finish: (over?: Partial<BuildResult>) => void }> = []
  const toldAbout: string[] = []
  const queue = createBuildQueue({
    storage,
    onBuilds: (projectId) => void toldAbout.push(projectId),
    assets: { async put() {}, get: async () => null, async deleteDeployment() {} },
    checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
    emailConfigured: () => false,
    runner: {
      run: ({ project, commitSha = null, signal }) =>
        new Promise((resolve) => {
          const finish = (over: Partial<BuildResult> = {}) =>
            resolve({ ok: true, commitSha, commitMessage: null, fileCount: 1, serve: "static", serverStart: null, ...over })
          signal?.addEventListener("abort", () => finish({ ok: false }))
          runs.push({ projectId: project.id, commitSha, finish })
        }),
    },
  })
  const project = async (slug = "p") => {
    const p = await storage.createProject({ slug, name: slug })
    await storage.setProjectRepoConfig(p.id, {
      installationId: 1, owner: "acme", name: "widget", defaultBranch: "main", branch: "main",
      installCommand: "npm ci", buildCommand: "npm run build", outputDir: "dist", autoDeploy: true,
    })
    return p.id
  }
  const push = (projectId: string, commitSha: string | null, stillWanted: (p: Project) => boolean = always, startedByUserId: string | null = null) =>
    queue.startFromPush(projectId, { branch: "main", commitSha, startedByUserId, stillWanted })
  const idle = (projectId: string) => vi.waitFor(() => expect(queue.activeDeploymentFor(projectId)).toBeUndefined())
  const running = (n: number) => vi.waitFor(() => expect(runs).toHaveLength(n))
  return { storage, queue, toldAbout, runs, project, push, idle, running }
}

/** Long enough for anything that was going to start to have started. */
const settle = () => new Promise((r) => setTimeout(r, 30))

describe("a push that cannot start straight away", () => {
  it("starts at once when nothing is in the way", async () => {
    const { push, project, runs } = await setup()
    expect(await push(await project(), sha("a"))).toBe("started")
    expect(runs.map((r) => r.commitSha)).toEqual([sha("a")])
  })

  it("is built once the running build of its project finishes", async () => {
    const { storage, push, project, runs, running } = await setup()
    const p = await project()
    await push(p, sha("a"))
    expect(await push(p, sha("b"), always, "u2")).toBe("waiting")
    await settle()
    expect(runs).toHaveLength(1)
    runs[0].finish()
    await running(2)
    expect(runs[1].commitSha).toBe(sha("b"))
    expect((await storage.listDeployments(p))[0]).toMatchObject({ status: "building", startedByUserId: "u2" })
  })

  it("is built after a failed build too, which is when it matters most", async () => {
    const { push, project, runs, running } = await setup()
    const p = await project()
    await push(p, sha("a"))
    await push(p, sha("b"))
    runs[0].finish({ ok: false, failureReason: "Build failed" })
    await running(2)
    expect(runs[1].commitSha).toBe(sha("b"))
  })

  it("is replaced by a newer push, so only the newest is built", async () => {
    const { push, project, runs, running, idle } = await setup()
    const p = await project()
    for (const c of ["a", "b", "c", "d"]) await push(p, sha(c))
    runs[0].finish()
    await running(2)
    runs[1].finish()
    await idle(p)
    await settle()
    expect(runs.map((r) => r.commitSha)).toEqual([sha("a"), sha("d")])
  })

  it("is not built again when the running build turned out to be that commit", async () => {
    const { push, project, queue, runs, idle } = await setup()
    const p = await project()
    await queue.start(p, { commitSha: null, startedByUserId: null })
    await push(p, sha("b"))
    runs[0].finish({ commitSha: sha("b") })
    await idle(p)
    await settle()
    expect(runs).toHaveLength(1)
  })

  it("is built when every build slot was taken by other projects", async () => {
    const { push, project, runs, running } = await setup()
    for (let i = 0; i < MAX_GLOBAL_CONCURRENT_BUILDS; i++) await push(await project(`busy-${i}`), sha("a"))
    const p = await project("late")
    const q = await project("later")
    expect(await push(p, sha("b"))).toBe("waiting")
    expect(await push(q, sha("c"))).toBe("waiting")
    runs[0].finish()
    await running(MAX_GLOBAL_CONCURRENT_BUILDS + 1)
    expect(runs.at(-1)).toMatchObject({ projectId: p, commitSha: sha("b") })
    await settle()
    expect(runs).toHaveLength(MAX_GLOBAL_CONCURRENT_BUILDS + 1)
    runs[1].finish()
    await running(MAX_GLOBAL_CONCURRENT_BUILDS + 2)
    expect(runs.at(-1)).toMatchObject({ projectId: q })
  })

  it("names its branch while it waits, so the branch can be opened, and keeps what is known about it", async () => {
    const { storage, queue, project, push, toldAbout } = await setup()
    for (let i = 0; i < MAX_GLOBAL_CONCURRENT_BUILDS; i++) await push(await project(`busy-${i}`), sha("a"))
    const p = await project("late")
    await storage.setBranchPush(p, "old", sha("1"))
    for (const branch of ["new", "old"]) {
      expect(await queue.startFromPush(p, { branch, commitSha: sha("b"), startedByUserId: null, stillWanted: always })).toBe("waiting")
    }
    expect((await storage.listProjectBranches(p)).map((b) => [b.branch, b.lastPushSha])).toEqual([["new", null], ["old", sha("1")]])
    expect(toldAbout.slice(-2)).toEqual([p, p])
    expect(queue.isWaiting(p, "new")).toBe(true)
    expect(queue.isWaiting(p, "main")).toBe(false)
  })

  it("is dropped when the project stopped wanting it while it waited", async () => {
    const { storage, push, project, runs, idle } = await setup()
    const p = await project()
    const onMain = (x: Project) => x.repoConfig?.branch === "main"
    await push(p, sha("a"), onMain)
    await push(p, sha("b"), onMain)
    await storage.setProjectRepoConfig(p, { ...(await storage.getProject(p))!.repoConfig!, branch: "other" })
    runs[0].finish()
    await idle(p)
    await settle()
    expect(runs).toHaveLength(1)
    expect(await storage.listDeployments(p)).toHaveLength(1)
  })

  it("does not hold up the others when its project is gone", async () => {
    const { storage, push, project, runs, running } = await setup()
    for (let i = 0; i < MAX_GLOBAL_CONCURRENT_BUILDS; i++) await push(await project(`busy-${i}`), sha("a"))
    const gone = await project("gone")
    const kept = await project("kept")
    await push(gone, sha("b"))
    await push(kept, sha("c"))
    await storage.deleteProject(gone)
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {})
    runs[0].finish()
    await running(MAX_GLOBAL_CONCURRENT_BUILDS + 1)
    expect(runs.at(-1)).toMatchObject({ projectId: kept })
    quiet.mockRestore()
  })

  it("starts nothing once the queue is shutting down", async () => {
    const { push, project, queue, runs } = await setup()
    const p = await project()
    await push(p, sha("a"))
    await push(p, sha("b"))
    await queue.shutdown()
    await settle()
    expect(runs).toHaveLength(1)
  })
})

describe("a shutdown while a build is being set up", () => {
  it.each(["getProject", "createDeployment"] as const)("leaves nothing running when it lands during %s", async (step) => {
    const { storage, queue, project, runs } = await setup()
    const p = await project()
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const real = storage[step].bind(storage) as (...args: unknown[]) => Promise<unknown>
    vi.spyOn(storage, step).mockImplementation((async (...args: unknown[]) => {
      await gate
      return real(...args)
    }) as never)
    const start = queue.start(p, { commitSha: null, startedByUserId: null }).catch(() => null)
    await settle()
    const down = queue.shutdown()
    release()
    await Promise.all([start, down])
    expect(queue.activeDeploymentFor(p)).toBeUndefined()
    expect((await storage.listDeployments(p)).filter((d) => d.status === "building")).toEqual([])
    const ran = runs.length
    await settle()
    expect(runs).toHaveLength(ran)
  })
})

describe("two starts at the same moment", () => {
  it("run one build of a project, not two", async () => {
    const { storage, queue, project, runs } = await setup()
    const p = await project()
    const opts = { commitSha: null, startedByUserId: null }
    const results = await Promise.allSettled([queue.start(p, opts), queue.start(p, opts)])
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"])
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(BuildInProgressError)
    expect(runs).toHaveLength(1)
    expect(await storage.listDeployments(p)).toHaveLength(1)
  })

  it("never pass the limit on builds at once", async () => {
    const { project, push, runs } = await setup()
    const ids = await Promise.all(["a", "b", "c", "d"].map((s) => project(s)))
    await Promise.all(ids.map((id) => push(id, sha("a"))))
    expect(runs).toHaveLength(MAX_GLOBAL_CONCURRENT_BUILDS)
  })
})
