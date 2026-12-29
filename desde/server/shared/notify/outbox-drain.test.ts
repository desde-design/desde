import { describe, expect, it, vi } from "vitest"
import { InMemoryStorage } from "../storage/in-memory-storage"
import { loadConfig } from "../../config"
import { tmpViewerDataDir } from "../../__tests__/test-config"
import { upsertTestUser } from "../../__tests__/user-fixtures"
import type { ReloadableEmailProvider } from "./reloadable-email-provider"
import { resolveProjectName, runOutboxDrainTick, startOutboxDrain } from "./outbox-drain"

/** Recording fake — same shape as email-provider.test.ts's, kept local to avoid a cross-suite import. */
function createRecordingEmailProvider(): ReloadableEmailProvider & {
  calls: Array<{ to: string; subject: string; html: string }>
} {
  const calls: Array<{ to: string; subject: string; html: string }> = []
  return {
    calls,
    // A test that supplies a provider is testing the mail-is-on path.
    isConfigured: () => true,
    reconfigure: () => {},
    async send(to, subject, html) {
      calls.push({ to, subject, html })
      return true
    },
  }
}

async function seed(storage: InMemoryStorage, branch: string | null = null) {
  const project = await storage.createProject({ slug: "acme", name: "Acme", repoUrl: null })
  const participant = await storage.upsertParticipant(project.id, {
    email: "bob@example.com",
    displayName: "Bob",
    status: "active",
  })
  const comment = await storage.createComment(project.id, {
    position: { anchorSelector: "#x", page: "/" },
    body: "hey @[Bob](p-bob) check this",
    author: { uid: "u1", displayName: "Ada", email: "ada@example.com", photoURL: "" },
    branch,
  })
  const notification = await storage.enqueueNotification({
    projectId: project.id,
    commentId: comment.id,
    recipientIds: [participant.id],
  })
  return { project, participant, comment, notification }
}

describe("runOutboxDrainTick", () => {
  it("claims and sends a pending notification, marking it sent — a second tick sends nothing (exactly once)", async () => {
    const storage = new InMemoryStorage()
    const email = createRecordingEmailProvider()
    const config = loadConfig({ VIEWER_ADMIN_TOKEN: "secret", VIEWER_DATA_DIR: tmpViewerDataDir() })
    const { notification } = await seed(storage)

    await runOutboxDrainTick({ storage, email, config })
    expect(email.calls).toHaveLength(1)
    expect(email.calls[0].to).toBe("bob@example.com")
    // The subject must render the project's NAME ("Acme"), never its raw
    // (UUID-shaped in production) id — regression coverage for the outbox
    // wiring, on top of mention-email.test.ts's direct unit coverage.
    expect(email.calls[0].subject).toContain("Acme")
    expect(email.calls[0].subject).not.toContain((await storage.getNotification(notification.id))!.projectId)
    expect((await storage.getNotification(notification.id))?.status).toBe("sent")

    // Second tick: the row is no longer pending, so it must not be claimed/sent again.
    await runOutboxDrainTick({ storage, email, config })
    expect(email.calls).toHaveLength(1)
  })

  it("no-ops when email is null — the row stays pending", async () => {
    const storage = new InMemoryStorage()
    const config = loadConfig({ VIEWER_ADMIN_TOKEN: "secret", VIEWER_DATA_DIR: tmpViewerDataDir() })
    const { notification } = await seed(storage)

    await runOutboxDrainTick({ storage, email: null, config })
    expect((await storage.getNotification(notification.id))?.status).toBe("pending")
  })

  it("skips an opted-out recipient — no send, row still marked sent (0 delivered isn't an error)", async () => {
    const storage = new InMemoryStorage()
    const email = createRecordingEmailProvider()
    const config = loadConfig({ VIEWER_ADMIN_TOKEN: "secret", VIEWER_DATA_DIR: tmpViewerDataDir() })
    const { participant, project, notification } = await seed(storage)
    await storage.recordOptout({ participantId: participant.id, projectId: project.id })

    await runOutboxDrainTick({ storage, email, config })
    expect(email.calls).toHaveLength(0)
    expect((await storage.getNotification(notification.id))?.status).toBe("sent")
  })

  it("attaches a signed unsubscribe link when VIEWER_UNSUBSCRIBE_SECRET is configured", async () => {
    const storage = new InMemoryStorage()
    const email = createRecordingEmailProvider()
    const config = loadConfig({ VIEWER_ADMIN_TOKEN: "secret", VIEWER_UNSUBSCRIBE_SECRET: "shh", VIEWER_PUBLIC_URL: "https://viewer.example.com", VIEWER_DATA_DIR: tmpViewerDataDir() })
    await seed(storage)

    await runOutboxDrainTick({ storage, email, config })
    expect(email.calls).toHaveLength(1)
    expect(email.calls[0].html).toContain("https://viewer.example.com/api/v1/unsubscribe?token=")
  })

  it("marks the row error when the comment backing it was deleted", async () => {
    const storage = new InMemoryStorage()
    const email = createRecordingEmailProvider()
    const config = loadConfig({ VIEWER_ADMIN_TOKEN: "secret", VIEWER_DATA_DIR: tmpViewerDataDir() })
    const { comment, notification } = await seed(storage)
    await storage.deleteComment(comment.id)

    await runOutboxDrainTick({ storage, email, config })
    expect(email.calls).toHaveLength(0)
    expect((await storage.getNotification(notification.id))?.status).toBe("error")
  })

  it("the 'View comment' CTA deep-links to /projects/<slug>?commentId=<id> — not the bare origin (Fix 2, phase-2b-2 review)", async () => {
    const storage = new InMemoryStorage()
    const email = createRecordingEmailProvider()
    // A BARE origin — the shape `config.publicUrl` actually has in
    // production. Passing it straight through as the CTA link (pre-fix
    // behavior) sends every recipient to the project-list home page instead
    // of their comment, because nothing reads a `commentId` query param
    // there; the review surface lives at `/projects/<slug>`.
    const config = loadConfig({ VIEWER_ADMIN_TOKEN: "secret", VIEWER_PUBLIC_URL: "https://viewer.example.com", VIEWER_DATA_DIR: tmpViewerDataDir() })
    const { project, comment } = await seed(storage)

    await runOutboxDrainTick({ storage, email, config })
    expect(email.calls).toHaveLength(1)
    expect(email.calls[0].html).toContain(
      `https://viewer.example.com/projects/${project.slug}?commentId=${comment.id}`,
    )
  })

  it("the link of a mention opens the comment's branch, and the project itself once that branch is deleted", async () => {
    const config = loadConfig({ VIEWER_ADMIN_TOKEN: "secret", VIEWER_PUBLIC_URL: "https://viewer.example.com", VIEWER_DATA_DIR: tmpViewerDataDir() })
    const linkIn = async (prepare: (storage: InMemoryStorage, projectId: string) => Promise<unknown>) => {
      const storage = new InMemoryStorage()
      const email = createRecordingEmailProvider()
      const { project } = await seed(storage, "feat/card")
      await storage.setProjectRepoConfig(project.id, {
        installationId: 1, owner: "acme", name: "proto", defaultBranch: "main", branch: "main",
        installCommand: "", buildCommand: "", outputDir: "",
      })
      await prepare(storage, project.id)
      await runOutboxDrainTick({ storage, email, config })
      return /href="([^"?]+)\?commentId/.exec(email.calls[0].html)?.[1]
    }
    expect(await linkIn((s, id) => s.addProjectBranch(id, "feat/card"))).toBe("https://viewer.example.com/projects/acme/feat/card")
    // Never pushed: the email goes out at once, and the link works after the first push.
    expect(await linkIn(async () => {})).toBe("https://viewer.example.com/projects/acme/feat/card")
    expect(
      await linkIn(async (s, id) => {
        await s.addProjectBranch(id, "feat/card")
        await s.removeProjectBranch(id, "feat/card")
      }),
    ).toBe("https://viewer.example.com/projects/acme")
  })

  it("a storage failure while listing/claiming pending notifications doesn't reject the tick — it logs, and the next tick (once storage recovers) still sends (Fix 1, phase-2b-2 review)", async () => {
    const storage = new InMemoryStorage()
    const email = createRecordingEmailProvider()
    const config = loadConfig({ VIEWER_ADMIN_TOKEN: "secret", VIEWER_DATA_DIR: tmpViewerDataDir() })
    const { notification } = await seed(storage)

    const originalList = storage.listPendingNotifications.bind(storage)
    let shouldFail = true
    const listSpy = vi
      .spyOn(storage, "listPendingNotifications")
      .mockImplementation(async (limit: number) => {
        if (shouldFail) throw new Error("SQLITE_BUSY: database is locked")
        return originalList(limit)
      })
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    // Pre-fix, `listPendingNotifications`'s rejection propagated straight out
    // of `runOutboxDrainTick` — called as `void runOutboxDrainTick(deps)` from
    // the scheduler's `setInterval` callback with nothing to catch it, that
    // becomes an unhandled rejection, which crashes the process on Node >=15.
    // The assertion below (the returned promise resolves, not rejects) is
    // exactly what that pre-fix code failed: reverting the try/catch in
    // `runOutboxDrainTick` makes this `resolves` assertion fail because the
    // promise rejects instead.
    await expect(runOutboxDrainTick({ storage, email, config })).resolves.toBeUndefined()
    expect(email.calls).toHaveLength(0)
    expect(errorSpy).toHaveBeenCalled()
    // The row was never claimed — still pending, ready for the next tick.
    expect((await storage.getNotification(notification.id))?.status).toBe("pending")

    shouldFail = false
    await runOutboxDrainTick({ storage, email, config })
    expect(email.calls).toHaveLength(1)
    expect((await storage.getNotification(notification.id))?.status).toBe("sent")

    listSpy.mockRestore()
    errorSpy.mockRestore()
  })
})

/** MOD-122 S0: the second kind of email in the same queue. */
describe("runOutboxDrainTick: failed deployments", () => {
  async function seedFailure() {
    const storage = new InMemoryStorage()
    const email = createRecordingEmailProvider()
    const config = loadConfig({ VIEWER_ADMIN_TOKEN: "secret", VIEWER_PUBLIC_URL: "https://viewer.example.com", VIEWER_UNSUBSCRIBE_SECRET: "shh", VIEWER_DATA_DIR: tmpViewerDataDir() })
    const editor = await upsertTestUser(storage, {
      provider: "github",
      providerUserId: "1",
      email: "ed@example.com",
      displayName: "Ed",
      avatarUrl: "",
      role: "editor",
    })
    // Present in every case below, and never told: nobody but the starter is.
    await upsertTestUser(storage, {
      provider: "github",
      providerUserId: "2",
      email: "admin@example.com",
      displayName: "Admin",
      avatarUrl: "",
      role: "admin",
    })
    const project = await storage.createProject({ slug: "acme", name: "Acme" })
    const deployment = await storage.createDeployment({ projectId: project.id, startedByUserId: editor.id })
    await storage.updateDeployment(deployment.id, {
      commitMessage: "Add payment step",
      steps: [
        { name: "Clone", status: "succeeded", startedAt: "2026-01-01T00:00:00.000Z" },
        { name: "Install", status: "failed", startedAt: "2026-01-01T00:00:01.000Z" },
      ],
    })
    // P0d. The log can carry private values, and an email cannot be taken back.
    await storage.appendDeploymentLog(deployment.id, "MARKER_FROM_THE_LOG npm ERR!\n", 10_000)
    await storage.failDeployment(deployment.id, { reason: "Install failed", notify: true })
    const [notification] = await storage.listPendingNotifications(10)
    return { storage, email, config, editor, project, deployment, notification }
  }

  it("sends one email, to the person who started the deployment, with the short reason and none of the build log", async () => {
    const { storage, email, config, deployment, notification } = await seedFailure()
    await runOutboxDrainTick({ storage, email, config })
    await runOutboxDrainTick({ storage, email, config })
    expect(email.calls).toHaveLength(1)
    const [call] = email.calls
    expect(call.to).toBe("ed@example.com")
    expect(call.subject).toBe("Build failed: Acme")
    expect(call.html).toContain("The install step failed.")
    expect(call.html).toContain("Add payment step")
    expect(call.html).toContain("Nothing is built yet.")
    expect(call.html).toContain(`https://viewer.example.com/projects/acme?deployment=${deployment.id}`)
    expect(call.html).not.toContain("MARKER_FROM_THE_LOG")
    expect((await storage.getNotification(notification.id))?.status).toBe("sent")
  })

  it.each([
    ["not built yet, while main is live", false, "Nothing is built yet."],
    ["built before", true, "The last build that worked is still shown."],
  ])("names the branch and says what is live on it: %s", async (_when, builtBefore, expected) => {
    const { storage, email, config, editor, project } = await seedFailure()
    await storage.setProjectRepoConfig(project.id, {
      owner: "acme", name: "web", installationId: 1, defaultBranch: "main", branch: "main",
      installCommand: "", buildCommand: "", outputDir: "",
    })
    for (const branch of builtBefore ? ["main", "feature/x"] : ["main"]) {
      const live = await storage.createDeployment({ projectId: project.id, branch })
      await storage.activateDeployment(project.id, live.id)
    }
    const failed = await storage.createDeployment({ projectId: project.id, branch: "feature/x", startedByUserId: editor.id })
    await storage.failDeployment(failed.id, { reason: "Build failed", notify: true })
    await runOutboxDrainTick({ storage, email, config })
    const html = email.calls.find((c) => c.html.includes(failed.id))?.html
    expect(html).toContain("Branch: feature/x")
    expect(html).toContain(expected)
  })

  it("marks the row error when the deployment is gone", async () => {
    const { storage, email, config, notification } = await seedFailure()
    vi.spyOn(storage, "getDeployment").mockResolvedValue(null)
    await runOutboxDrainTick({ storage, email, config })
    expect(email.calls).toHaveLength(0)
    expect((await storage.getNotification(notification.id))?.status).toBe("error")
  })

  it("marks the row error when the mail server refuses it", async () => {
    const { storage, email, config, notification } = await seedFailure()
    await runOutboxDrainTick({ storage, email: { ...email, send: async () => false }, config })
    expect((await storage.getNotification(notification.id))?.status).toBe("error")
  })

  it("marks the row sent when there is nobody to tell", async () => {
    const { storage, email, config, editor, notification } = await seedFailure()
    await storage.setUserStatus(editor.id, "removed")
    await runOutboxDrainTick({ storage, email, config })
    expect(email.calls).toHaveLength(0)
    expect((await storage.getNotification(notification.id))?.status).toBe("sent")
  })
})

describe("startOutboxDrain", () => {
  it("ticks on the given interval and stop() halts further sends", async () => {
    const storage = new InMemoryStorage()
    const email = createRecordingEmailProvider()
    const config = loadConfig({ VIEWER_ADMIN_TOKEN: "secret", VIEWER_DATA_DIR: tmpViewerDataDir() })
    const { notification } = await seed(storage)

    const stop = startOutboxDrain({ storage, email, config, intervalMs: 10 })
    // Give the interval a couple of cycles to fire.
    await new Promise((resolve) => setTimeout(resolve, 60))
    stop()

    expect(email.calls).toHaveLength(1)
    expect((await storage.getNotification(notification.id))?.status).toBe("sent")

    const callsAfterStop = email.calls.length
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(email.calls).toHaveLength(callsAfterStop) // stop() actually cleared the timer
  })

  it("is safe to call with email: null (no throw, no timer leak) and stop() works", async () => {
    const storage = new InMemoryStorage()
    const config = loadConfig({ VIEWER_ADMIN_TOKEN: "secret", VIEWER_DATA_DIR: tmpViewerDataDir() })
    const stop = startOutboxDrain({ storage, email: null, config, intervalMs: 10 })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(() => stop()).not.toThrow()
  })
})

describe("resolveProjectName", () => {
  it("prefers the project name", () => {
    expect(resolveProjectName({ name: "Acme", slug: "acme" }, "30151e43-3bd4-4fcb-90cb-a04bf43218da")).toBe("Acme")
  })

  it("falls back to the slug when the project has no name", () => {
    expect(resolveProjectName({ name: "", slug: "acme" }, "30151e43-3bd4-4fcb-90cb-a04bf43218da")).toBe("acme")
  })

  it("falls back to the raw project id when the project record is gone", () => {
    expect(resolveProjectName(null, "30151e43-3bd4-4fcb-90cb-a04bf43218da")).toBe(
      "30151e43-3bd4-4fcb-90cb-a04bf43218da",
    )
  })
})
