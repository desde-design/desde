/**
 * MOD-122 S0: what the queue records when a build fails, and when it emails.
 *
 * The runner always returned a reason; the queue dropped it on both of its
 * failure paths, so nothing downstream could say why.
 */
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { tmpViewerDataDir } from "../../__tests__/test-config"
import type { AssetStore } from "../../assets/types"
import { InMemoryStorage } from "../../storage/in-memory-storage"
import { createBuildQueue } from "../build-queue"
import { DEPLOYMENT_RETENTION_COUNT } from "../publish-output"
import type { BuildResult, BuildRunner } from "../types"

const nullAssets: AssetStore = {
  async put() {},
  async get() {
    return null
  },
  async deleteDeployment() {},
}

function failure(over: Partial<BuildResult> = {}): BuildResult {
  return {
    ok: false,
    commitSha: null,
    commitMessage: null,
    fileCount: 0,
    failureReason: "Install failed",
    serve: "static",
    serverStart: null,
    ...over,
  }
}

async function setup(
  runner: BuildRunner,
  emailConfigured = true,
  beforeAssetsRemove?: (deploymentId: string) => Promise<void>,
) {
  const storage = new InMemoryStorage()
  const project = await storage.createProject({ slug: "q", name: "Q" })
  await storage.setProjectRepoConfig(project.id, {
    installationId: 1,
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    branch: "main",
    installCommand: "npm ci",
    buildCommand: "npm run build",
    outputDir: "dist",
    autoDeploy: false,
  })
  const toldAbout: string[] = []
  const queue = createBuildQueue({
    storage,
    assets: nullAssets,
    checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
    emailConfigured: () => emailConfigured,
    onBuilds: (projectId) => {
      toldAbout.push(projectId)
    },
    runner,
    beforeAssetsRemove,
  })
  const start = () => queue.start(project.id, { commitSha: null, startedByUserId: "u1" })
  const settled = (id: string) =>
    vi.waitFor(async () => {
      const d = await storage.getDeployment(id)
      expect(d?.status).not.toBe("building")
      expect(queue.activeDeploymentFor(project.id)).toBeUndefined()
      return d!
    })
  return { storage, project, queue, start, settled, toldAbout }
}

describe("open pages of a project", () => {
  it.each([
    ["fails", failure()],
    ["succeeds", failure({ ok: true, failureReason: undefined })],
  ])("are told once when a build starts and once when it %s", async (_name, result) => {
    const { project, start, settled, toldAbout } = await setup({ run: async () => result })
    await settled(await start())
    expect(toldAbout).toEqual([project.id, project.id])
  })

  it("are told of a success as soon as it is live, not after the old version is cleaned up", async () => {
    let cleaned = () => {}
    let cleaning = false
    const { project, queue, start, settled, toldAbout } = await setup(
      { run: async () => failure({ ok: true, failureReason: undefined }) },
      true,
      () => {
        cleaning = true
        return new Promise((resolve) => (cleaned = resolve))
      },
    )
    // Enough finished versions that the next one has an old one to clean up.
    for (let i = 0; i < DEPLOYMENT_RETENTION_COUNT; i++) await settled(await start())
    toldAbout.length = 0
    await start()
    await vi.waitFor(() => expect(cleaning).toBe(true))
    const [started, live] = [project.id, project.id]
    expect(toldAbout).toEqual([started, live])
    cleaned()
    await vi.waitFor(() => expect(queue.activeDeploymentFor(project.id)).toBeUndefined())
    expect(toldAbout).toEqual([started, live])
  })
})

describe("a failed build", () => {
  it("records who started the deployment and why it failed, and queues one email", async () => {
    const { storage, start, settled } = await setup({ run: async () => failure() })
    const id = await start()
    expect(await settled(id)).toMatchObject({
      status: "failed",
      failureReason: "Install failed",
      startedByUserId: "u1",
    })
    expect(await storage.listPendingNotifications(10)).toMatchObject([
      { kind: "deployment-failed", deploymentId: id },
    ])
  })

  it("keeps the commit it was building, so the failure can be named", async () => {
    const { start, settled } = await setup({
      run: async () => failure({ commitSha: "abc1234", commitMessage: "Add payment step" }),
    })
    expect(await settled(await start())).toMatchObject({
      commitSha: "abc1234",
      commitMessage: "Add payment step",
    })
  })

  it("stores 'Build failed unexpectedly' and queues an email when the runner throws", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const { storage, start, settled } = await setup({
      run: async () => {
        throw new Error("secret host detail")
      },
    })
    const id = await start()
    const d = await settled(id)
    errors.mockRestore()
    expect(d.failureReason).toBe("Build failed unexpectedly")
    expect(d.buildLog).toContain("Build failed unexpectedly")
    expect(await storage.listPendingNotifications(10)).toHaveLength(1)
  })

  it("queues nothing when email is off, and still stores the reason", async () => {
    const { storage, start, settled } = await setup({ run: async () => failure() }, false)
    expect((await settled(await start())).failureReason).toBe("Install failed")
    expect(await storage.listPendingNotifications(10)).toEqual([])
  })

  it.each([
    // The child is killed, so the runner sees an ordinary failed install.
    ["returns a failure", (resolve: (r: BuildResult) => void) => resolve(failure())],
    ["throws", (_: unknown, reject: (e: Error) => void) => reject(new Error("aborted"))],
  ])("stores the restart reason and queues nothing when shutdown stops it and the runner %s", async (_name, stop) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const { storage, queue, start } = await setup({
      run: (req) =>
        new Promise((resolve, reject) => {
          req.signal?.addEventListener("abort", () => stop(resolve, reject))
        }),
    })
    const id = await start()
    await queue.shutdown()
    errors.mockRestore()
    expect(await storage.getDeployment(id)).toMatchObject({
      status: "failed",
      failureReason: "The Viewer restarted before this deployment finished.",
    })
    expect(await storage.listPendingNotifications(10)).toEqual([])
  })

  it("queues nothing for a build that succeeds", async () => {
    const { storage, start, settled } = await setup({
      run: async () => failure({ ok: true, failureReason: undefined, commitSha: "abc", fileCount: 1 }),
    })
    expect(await settled(await start())).toMatchObject({ status: "deployed", failureReason: null })
    expect(await storage.listPendingNotifications(10)).toEqual([])
  })
})
