/** Opening a branch without a build is what builds it. */
import { join } from "node:path"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createSwappableApp } from "../../__tests__/swappable-app"
import { createApp } from "../../__tests__/test-app"
import { tmpViewerDataDir } from "../../__tests__/test-config"
import { testGithubRuntime } from "../../__tests__/test-github-runtime"
import { upsertTestUser } from "../../__tests__/user-fixtures"
import { generateMachineToken } from "../../auth/machine-token"
import { SESSION_COOKIE_NAME, signSessionId } from "../../auth/session-cookie"
import { createBuildQueue, type BuildQueue } from "../../builds/build-queue"
import type { BuildResult } from "../../builds/types"
import { loadConfig } from "../../config"
import { InMemoryStorage } from "../../shared/storage/in-memory-storage"
import type { Project, User } from "../../shared/storage/types"
import { linkAddress } from "../link"

const SECRET = "s".repeat(40)
const OLD = "old/with-slash"
const REPO = {
  owner: "acme", name: "web", installationId: 1, defaultBranch: "main", branch: "main",
  installCommand: "npm ci", buildCommand: "npm run build", outputDir: "dist",
}
const stable = createSwappableApp()

describe("a branch without a build", () => {
  let storage: InMemoryStorage
  let project: Project
  let queue: BuildQueue
  let runs: { branch: string | null; commitSha: string | null; finish: (over?: Partial<BuildResult>) => void }[]
  let people: Record<"viewer" | "editor", { id: string; cookie: string }>

  const use = async (buildQueue: BuildQueue | undefined) => {
    const config = loadConfig({
      VIEWER_DATA_DIR: tmpViewerDataDir(),
      VIEWER_SESSION_SECRET: SECRET,
      VIEWER_PUBLIC_URL: "http://desde.test",
      VIEWER_LOOPBACK_LISTENERS: "off",
    })
    stable.use(createApp({
      storage,
      assets: { async put() {}, get: async () => null, async deleteBuild() {} },
      config,
      bridgeScript: "",
      github: testGithubRuntime({ config, storage, overrides: { ...(buildQueue ? { appClient: {} as never, buildQueue } : {}) } }),
    }))
  }

  beforeEach(async () => {
    storage = new InMemoryStorage()
    runs = []
    queue = createBuildQueue({
      storage,
      assets: { async put() {}, get: async () => null, async deleteBuild() {} },
      checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
      emailConfigured: () => false,
      maxBuilds: 1,
      runner: {
        run: ({ build, commitSha = null }) =>
          new Promise((resolve) => {
            const finish = (over: Partial<BuildResult> = {}) =>
              resolve({ ok: true, commitSha: "b".repeat(40), commitMessage: null, fileCount: 1, serve: "static", serverStart: null, ...over })
            runs.push({ branch: build.branch, commitSha, finish })
          }),
      },
    })
    const person = async (role: User["role"]) => {
      const user = await upsertTestUser(storage, { provider: "github", providerUserId: role, email: `${role}@example.com`, displayName: role, avatarUrl: "", role })
      const { id } = await storage.createSession({ userId: user.id, expiresAt: new Date(Date.now() + 60_000).toISOString() })
      return { id: user.id, cookie: `${SESSION_COOKIE_NAME}=${signSessionId(SECRET, id)}` }
    }
    people = { viewer: await person("viewer"), editor: await person("editor") }
    const created = await storage.createProject({ slug: "acme", name: "Acme", access: "public-link" })
    project = await storage.setProjectRepoConfig(created.id, REPO)
    await storage.recordStartingBranches(project.id, [{ branch: OLD, sha: "a".repeat(40) }, { branch: "other", sha: "a".repeat(40) }])
    await use(queue)
  })

  const address = (branch: string) => `/api/v1${linkAddress(project.id, branch)}`
  const open = (branch: string, cookie?: string) => {
    const req = request(stable.app).get(address(branch)).set("Host", "desde.test")
    return cookie ? req.set("Cookie", cookie) : req
  }
  const build = (branch: string, headers: Record<string, string> = { Cookie: people.viewer.cookie }) =>
    request(stable.app).post(`${address(branch)}/build`).set("Host", "desde.test").set(headers)
  const builds = async () => (await storage.listBuilds(project.id)).map((b) => [b.branch, b.status])

  it("says in its answer what builds it, and looking builds nothing", async () => {
    expect((await open(OLD, people.viewer.cookie).expect(200)).body).toEqual({ kind: "first-build", state: "none", builtBy: "opening" })
    expect((await open(OLD).expect(200)).body).toEqual({ kind: "first-build", state: "none", builtBy: "sign-in" })
    expect((await open("main", people.viewer.cookie).expect(200)).body).toEqual({ kind: "first-build", state: "none", builtBy: "push" })
    await use(undefined)
    expect((await open(OLD, people.viewer.cookie).expect(200)).body).toEqual({ kind: "first-build", state: "none", builtBy: "push" })
    expect(await builds()).toEqual([])
  })

  it("is built for a Viewer who opens it, from its newest commit, and then it shows", async () => {
    expect((await build(OLD).expect(202)).body).toEqual({ state: "building" })
    expect(runs).toMatchObject([{ branch: OLD, commitSha: null }])
    expect((await storage.listBuilds(project.id))[0]).toMatchObject({ branch: OLD, startedByUserId: people.viewer.id })
    expect((await open(OLD, people.viewer.cookie)).body).toEqual({ kind: "first-build", state: "building" })
    runs[0]!.finish()
    await vi.waitFor(async () => expect((await open(OLD, people.viewer.cookie)).body.kind).toBe("build"))
    // The next look at GitHub must not take the same commit for a new push.
    const saved = (await storage.listProjectBranches(project.id)).find((b) => b.branch === OLD)
    expect(saved?.lastPushSha).toBe("b".repeat(40))
  })

  it("is built once when it is opened by two people at the same moment, and again later", async () => {
    const answers = await Promise.all([build(OLD), build(OLD, { Cookie: people.editor.cookie }), build(OLD)])
    expect(answers.map((a) => a.status)).toEqual([202, 202, 202])
    await build(OLD).expect(202)
    runs[0]!.finish()
    await vi.waitFor(() => expect(queue.activeBuildFor(project.id)).toBeUndefined())
    await build(OLD).expect(202)
    await new Promise((done) => setTimeout(done, 30))
    expect(await builds()).toEqual([[OLD, "deployed"]])
  })

  it("waits for its turn while another build runs, and is still built once", async () => {
    await build("other").expect(202)
    const answers = await Promise.all([build(OLD), build(OLD)])
    expect(answers.map((a) => a.body)).toEqual([{ state: "waiting" }, { state: "waiting" }])
    runs[0]!.finish()
    await vi.waitFor(() => expect(runs).toHaveLength(2))
    runs[1]!.finish()
    await vi.waitFor(() => expect(queue.activeBuildFor(project.id)).toBeUndefined())
    expect(runs.map((r) => r.branch)).toEqual(["other", OLD])
  })

  it("isn't built again by opening it after a failure: that is what Try again is for", async () => {
    await build(OLD).expect(202)
    runs[0]!.finish({ ok: false, failureReason: "npm said no" })
    await vi.waitFor(async () => expect((await open(OLD, people.viewer.cookie)).body).toEqual({ kind: "first-build", state: "failed" }))
    expect((await build(OLD).expect(202)).body).toEqual({ state: "failed" })
    expect(runs).toHaveLength(1)
  })

  it("isn't built for somebody with only the public link", async () => {
    expect((await build(OLD, {}).expect(403)).body.error).toBe("Sign in to build this branch")
    expect(runs).toEqual([])
  })

  it("isn't there for somebody who can't open the project, and neither is a branch GitHub doesn't have", async () => {
    await storage.updateProject(project.id, { access: "invited" })
    const refused = await build(OLD)
    const anonymous = await build(OLD, {})
    await storage.updateProject(project.id, { access: "all-members" })
    const unknown = await build("never-there")
    for (const res of [refused, anonymous, unknown]) expect([res.status, res.text]).toEqual([404, '{"error":"Project not found"}'])
    expect(runs).toEqual([])
  })

  it.each([
    ["another site", { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.test" }],
    ["a prototype, which is on the same site", { "Sec-Fetch-Site": "same-site", Origin: "http://acme.apps.desde.test" }],
    ["another site, in an older browser", { Origin: "https://evil.test" }],
  ])("isn't built by a page of %s", async (_name, headers) => {
    await build(OLD, { Cookie: people.viewer.cookie, ...headers }).expect(403)
    expect(runs).toEqual([])
    await build(OLD, { Cookie: people.viewer.cookie, "Sec-Fetch-Site": "same-origin", Origin: "http://desde.test" }).expect(202)
  })

  it("isn't built with an access token that can only read", async () => {
    const tokenWith = async (scopes: ("read" | "write")[]) => {
      const made = generateMachineToken()
      await storage.createMachineToken({ id: made.id, userId: people.editor.id, name: "t", scopes, tokenHash: made.tokenHash, expiresAt: null })
      return { Authorization: `Bearer ${made.token}` }
    }
    await build(OLD, await tokenWith(["read"])).expect(403)
    expect(runs).toEqual([])
    await build(OLD, await tokenWith(["read", "write"])).expect(202)
  })

  it("says so when this server can't build, or when it is the main branch", async () => {
    await build("main").expect(409)
    await use(undefined)
    await build(OLD).expect(409)
    expect(runs).toEqual([])
  })
})
