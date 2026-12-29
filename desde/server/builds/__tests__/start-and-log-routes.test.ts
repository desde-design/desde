/**
 * `builds/start-and-log-routes.ts`: the manual "trigger a build" route and the build-log
 * SSE stream. Previously untested at this layer (only exercised indirectly
 * through the runner/queue suites) — added alongside K01 (global build
 * concurrency) and S7 (build-log read gate raised to owner/admin).
 */
import request from "supertest"
import { beforeEach, describe, expect, it } from "vitest"
import type { AssetStore, StoredAsset } from "../../shared/assets/types"
import { sessionCookieName, signSessionId } from "../../auth/session-cookie"
import { isSecurePublicUrl } from "../../auth/state-cookie"
import { generateMachineToken } from "../../auth/machine-token"
import { BuildInProgressError, BuildQueueFullError } from "../build-queue"
import type { BuildQueue } from "../build-queue"
import type { ViewerConfig } from "../../config"
import { createApp } from "../../__tests__/test-app"
import { InMemoryStorage } from "../../shared/storage/in-memory-storage"
import { createSwappableApp } from "../../__tests__/swappable-app"
import { testGithubRuntime } from "../../__tests__/test-github-runtime"
import { upsertTestUser } from "../../__tests__/user-fixtures"
import type { InstanceRole } from "../../shared/storage/types"
import type { PrototypeProcesses, ProcessStatus } from "../../serve/prototype-processes"

/**
 * ONE stable app object for this whole file — see `__tests__/swappable-app.ts`.
 * 6 listening servers per run before this. Module scope, because the two
 * describes below are siblings. Every test uses exactly one app.
 */
const stable = createSwappableApp()

class NullAssetStore implements AssetStore {
  async put(): Promise<void> {}
  async get(): Promise<StoredAsset | null> {
    return null
  }
  async deleteDeployment(): Promise<void> {}
}

const authConfig: ViewerConfig = {
  profile: "selfhost",
  port: 3100,
  dataDir: ".tmp",
  publicUrl: "https://viewer.example.com",
  adminToken: "admin-secret",
  serveDomain: null,
  localServeDomain: null,
  devBundler: "turbopack",
  email: null,
  emailSource: null,
  unsubscribeSecret: null,
  sessionSecret: "sesh-secret",
  githubAuth: { clientId: "id", clientSecret: "secret" },
  githubApp: null,
  prototypeCsp: null,
  prototypeOrigin: null,
  allowedEmailDomains: null,
  seedDemoProject: true,
  trustProxy: false,
  loopbackListeners: "auto",
  loopbackAvailable: true,
  loopbackPortRange: null,
  loopbackBindAllInterfaces: false,
  loopbackBind: "auto",
  loopbackInContainer: false,
}

const admin = { Authorization: "Bearer admin-secret" }

async function signInAs(storage: InMemoryStorage, email: string, role: InstanceRole = "editor") {
  const user = await upsertTestUser(storage, {
    provider: "github",
    providerUserId: email,
    email,
    displayName: email,
    avatarUrl: "",
    role,
  })
  const session = await storage.createSession({
    userId: user.id,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  })
  // https config → the live session cookie name carries the __Host- prefix.
  const name = sessionCookieName(isSecurePublicUrl(authConfig.publicUrl))
  const cookie = `${name}=${signSessionId(authConfig.sessionSecret, session.id)}`
  return { user, cookie }
}

/** Mints a live PAT for `userId` and returns its `Authorization` header value. */
async function patFor(
  storage: InMemoryStorage,
  userId: string,
  scopes: ("read" | "write")[],
): Promise<string> {
  const gen = generateMachineToken()
  await storage.createMachineToken({
    id: gen.id,
    userId,
    name: "t",
    scopes,
    tokenHash: gen.tokenHash,
    expiresAt: null,
  })
  return `Bearer ${gen.token}`
}

async function makeMembersProject(storage: InMemoryStorage) {
  // "invited" is what the old "members visibility with at least one member"
  // became. It has to be `invited` for the anonymous-caller-gets-404 test
  // below to exercise the read gate — under Authorization v2 an anonymous
  // caller 404s on `all-members` too, but for the caller's sake this fixture
  // says what it means.
  const project = await storage.createProject({ slug: "locked", name: "Locked", access: "invited" })
  const owner = await signInAs(storage, "owner@x.com")
  await storage.addProjectMember({ projectId: project.id, userId: owner.user.id })
  const member = await signInAs(storage, "member@x.com")
  await storage.addProjectMember({ projectId: project.id, userId: member.user.id })
  return { project, owner, member }
}

describe("POST /projects/:id/builds", () => {
  it("503s with a clear message when the global build queue is full (K01)", async () => {
    const storage = new InMemoryStorage()
    const project = await storage.createProject({ slug: "p1", name: "P" })
    await storage.setProjectRepoConfig(project.id, {
      installationId: 1,
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      branch: "main",
      installCommand: "npm ci",
      buildCommand: "npm run build",
      outputDir: "dist",
    })
    const buildQueue: BuildQueue = {
      async start() {
        throw new BuildQueueFullError()
      },
      startFromPush: async () => "dropped",
      activeDeploymentFor: () => undefined,
      isWaiting: () => false,
      pendingCommits: () => new Map(),
      removeBranch: async () => true,
      async shutdown() {},
    }
    stable.use(
      createApp({
        storage,
        assets: new NullAssetStore(),
        config: { ...authConfig, githubAuth: null },
        bridgeScript: "// bridge",
        github: testGithubRuntime({ overrides: { buildQueue } }),
      }),
    )
    const app = stable.app

    const res = await request(app)
      .post(`/api/v1/projects/${project.id}/builds`)
      .set(admin)
    expect(res.status).toBe(503)
    expect(res.body.error).toMatch(/no more than \d+ builds/i)
  })

  it("409s with the in-flight deploymentId on a same-project conflict (unchanged by K01)", async () => {
    const storage = new InMemoryStorage()
    const project = await storage.createProject({ slug: "p2", name: "P" })
    await storage.setProjectRepoConfig(project.id, {
      installationId: 1,
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      branch: "main",
      installCommand: "npm ci",
      buildCommand: "npm run build",
      outputDir: "dist",
    })
    const buildQueue: BuildQueue = {
      async start() {
        throw new BuildInProgressError("dep-123")
      },
      startFromPush: async () => "dropped",
      activeDeploymentFor: () => undefined,
      isWaiting: () => false,
      pendingCommits: () => new Map(),
      removeBranch: async () => true,
      async shutdown() {},
    }
    stable.use(
      createApp({
        storage,
        assets: new NullAssetStore(),
        config: { ...authConfig, githubAuth: null },
        bridgeScript: "// bridge",
        github: testGithubRuntime({ overrides: { buildQueue } }),
      }),
    )
    const app = stable.app

    const res = await request(app)
      .post(`/api/v1/projects/${project.id}/builds`)
      .set(admin)
    expect(res.status).toBe(409)
    expect(res.body.deploymentId).toBe("dep-123")
  })
})

/** MOD-122 S0: who clicked Deploy, so a failure can reach them. */
describe("POST /projects/:id/builds records who started it", () => {
  async function trigger(headersFor: (cookie: string, pat: string) => Record<string, string>) {
    const storage = new InMemoryStorage()
    const { project, owner } = await makeMembersProject(storage)
    await storage.setProjectRepoConfig(project.id, {
      installationId: 1,
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      branch: "main",
      installCommand: "npm ci",
      buildCommand: "npm run build",
      outputDir: "dist",
    })
    const calls: Parameters<BuildQueue["start"]>[] = []
    const buildQueue: BuildQueue = {
      async start(...args) {
        calls.push(args)
        return "dep-1"
      },
      startFromPush: async () => "dropped",
      activeDeploymentFor: () => undefined,
      isWaiting: () => false,
      pendingCommits: () => new Map(),
      removeBranch: async () => true,
      async shutdown() {},
    }
    stable.use(
      createApp({
        storage,
        assets: new NullAssetStore(),
        config: authConfig,
        bridgeScript: "// bridge",
        github: testGithubRuntime({ overrides: { buildQueue } }),
      }),
    )
    const pat = await patFor(storage, owner.user.id, ["read", "write"])
    const res = await request(stable.app)
      .post(`/api/v1/projects/${project.id}/builds`)
      .set(headersFor(owner.cookie, pat))
    expect(res.status).toBe(202)
    return { opts: calls[0][1], ownerId: owner.user.id }
  }

  it("a signed-in manager", async () => {
    const { opts, ownerId } = await trigger((cookie) => ({ Cookie: cookie }))
    expect(opts).toEqual({ branch: "main", commitSha: null, startedByUserId: ownerId })
  })

  it("a machine token's owner", async () => {
    const { opts, ownerId } = await trigger((_cookie, pat) => ({ Authorization: pat }))
    expect(opts.startedByUserId).toBe(ownerId)
  })

  it("null for the admin bearer, which is nobody in particular", async () => {
    const { opts } = await trigger(() => admin)
    expect(opts.startedByUserId).toBeNull()
  })
})

describe("GET /projects/:id/builds/:buildId/log/live (S7 — manage authority only)", () => {
  let storage: InMemoryStorage

  beforeEach(() => {
    storage = new InMemoryStorage()
  })

  function app() {
    stable.use(
      createApp({
        storage,
        assets: new NullAssetStore(),
        config: authConfig,
        bridgeScript: "// bridge",
        github: testGithubRuntime(),
      }),
    )
    return stable.app
  }

  it("404s an anonymous caller, same as an unreadable project", async () => {
    const { project } = await makeMembersProject(storage)
    const dep = await storage.createDeployment({ projectId: project.id })
    await storage.updateDeployment(dep.id, { status: "deployed", buildLog: "secret log\n" })

    const res = await request(app()).get(`/api/v1/projects/${project.id}/builds/${dep.id}/log/live`)
    expect(res.status).toBe(404)
  })

  // The repo-wide rule: a private project's 404 must be byte-identical to a
  // nonexistent one. `denied` (a real deployment on a project this anonymous
  // caller cannot read) and `missing` (a deployment id that does not exist at
  // all) must be indistinguishable — status, body, AND content-type. This is
  // the template `server-log`'s own paired test was copied from. ONE app
  // instance for both requests, per `createSwappableApp`'s "last `use()`
  // wins" rule.
  it("answers a byte-identical 404 for an unreadable project and an unknown deployment id", async () => {
    const { project } = await makeMembersProject(storage)
    const dep = await storage.createDeployment({ projectId: project.id })
    const requestApp = app()

    const denied = await request(requestApp).get(`/api/v1/projects/${project.id}/builds/${dep.id}/log/live`)
    const missing = await request(requestApp).get(`/api/v1/projects/${project.id}/builds/does-not-exist/log/live`)

    expect(denied.status).toBe(404)
    expect(denied.status).toBe(missing.status)
    expect(denied.text).toBe(missing.text)
    expect(denied.headers["content-type"]).toBe(missing.headers["content-type"])
  })

  // Under Authorization v2 the log stream is `requireProjectManageRead`: the
  // caller must be able to READ the project (this one is `invited`, so a
  // membership row is what gets them in) AND hold a managing instance role.
  // No write scope — see the read-PAT test further down for why.
  // `signInAs` defaults to `editor`, so this member has both.
  it("succeeds for any signed-in EDITOR on the access list, owner or not", async () => {
    const { project, member } = await makeMembersProject(storage)
    const dep = await storage.createDeployment({ projectId: project.id })
    await storage.updateDeployment(dep.id, { status: "deployed", buildLog: "member-visible log\n" })

    const res = await request(app())
      .get(`/api/v1/projects/${project.id}/builds/${dep.id}/log/live`)
      .set("Cookie", member.cookie)
    expect(res.status).toBe(200)
    expect(res.text).toContain("member-visible log")
  })

  // Authorization v2 MOVED this boundary from membership to instance role.
  // A signed-in VIEWER can read the project and is still refused the log,
  // while an EDITOR holding no membership row at all is admitted — the log
  // carries the install/build command line, which is a manager's concern.
  it("403s a signed-in VIEWER on a project they can read; an EDITOR with no membership row streams it", async () => {
    const project = await storage.createProject({ slug: "open", name: "Open" })
    const dep = await storage.createDeployment({ projectId: project.id })
    await storage.updateDeployment(dep.id, { status: "deployed", buildLog: "secret log\n" })
    const { cookie: viewerCookie } = await signInAs(storage, "reader@x.com", "viewer")
    const { cookie: editorCookie } = await signInAs(storage, "stranger@x.com", "editor")

    const refused = await request(app())
      .get(`/api/v1/projects/${project.id}/builds/${dep.id}/log/live`)
      .set("Cookie", viewerCookie)
    expect(refused.status).toBe(403)

    const streamed = await request(app())
      .get(`/api/v1/projects/${project.id}/builds/${dep.id}/log/live`)
      .set("Cookie", editorCookie)
    expect(streamed.status).toBe(200)
    expect(streamed.text).toContain("secret log")
  })

  /**
   * The scope half of the gate, and the reason this route uses
   * `requireProjectManageRead` rather than `requireProjectManage`.
   *
   * `GET /projects/:id/builds` embeds the identical bytes as
   * `Deployment.buildLog` and is scope-blind, like every read path. While
   * this stream required `write` scope the two disagreed: a read-scoped PAT
   * was refused here and handed the same log there, so this gate gated
   * nothing. Both must admit exactly the same callers.
   *
   * The role check is unaffected — a viewer's PAT is still refused however it
   * is scoped, which is what stops "drop the scope check" from becoming
   * "drop the gate".
   */
  it("streams for an EDITOR's READ-scoped PAT — scope follows the verb, and this route mutates nothing", async () => {
    const { project, member } = await makeMembersProject(storage)
    const dep = await storage.createDeployment({ projectId: project.id })
    await storage.updateDeployment(dep.id, { status: "deployed", buildLog: "pat-visible log\n" })
    const editorPat = await patFor(storage, member.user.id, ["read"])

    const streamed = await request(app())
      .get(`/api/v1/projects/${project.id}/builds/${dep.id}/log/live`)
      .set("Authorization", editorPat)
    expect(streamed.status).toBe(200)
    expect(streamed.text).toContain("pat-visible log")

    // The SAME caller, the SAME credential, against the list route that
    // serves the same bytes: both must admit them, or neither gates anything.
    const listed = await request(app())
      .get(`/api/v1/projects/${project.id}/builds`)
      .set("Authorization", editorPat)
    expect(listed.status).toBe(200)
    expect(listed.body.deployments[0].buildLog).toContain("pat-visible log")
  })

  it("still refuses a VIEWER's write-scoped PAT — dropping the scope check did not drop the role check", async () => {
    const { project } = await makeMembersProject(storage)
    const dep = await storage.createDeployment({ projectId: project.id })
    await storage.updateDeployment(dep.id, { status: "deployed", buildLog: "secret log\n" })
    const reader = await signInAs(storage, "reader@x.com", "viewer")
    await storage.addProjectMember({ projectId: project.id, userId: reader.user.id })
    const readerPat = await patFor(storage, reader.user.id, ["read", "write"])

    const refused = await request(app())
      .get(`/api/v1/projects/${project.id}/builds/${dep.id}/log/live`)
      .set("Authorization", readerPat)
    expect(refused.status).toBe(403)
    expect(refused.body).toEqual({ error: "Only editors and admins may view the build log" })
  })

  it("streams for the project OWNER", async () => {
    const { project, owner } = await makeMembersProject(storage)
    const dep = await storage.createDeployment({ projectId: project.id })
    // Already terminal (not "building") — `send()`'s first tick writes the
    // `done` event and ends the response immediately, so a plain request
    // resolves instead of hanging on an open SSE connection.
    await storage.updateDeployment(dep.id, { status: "deployed", buildLog: "owner-visible log\n" })

    const res = await request(app())
      .get(`/api/v1/projects/${project.id}/builds/${dep.id}/log/live`)
      .set("Cookie", owner.cookie)
    expect(res.status).toBe(200)
    expect(res.text).toContain("owner-visible log")
    expect(res.text).toContain("event: done")
  })

  it("ends with the reason when the deployment failed", async () => {
    const { project, owner } = await makeMembersProject(storage)
    const dep = await storage.createDeployment({ projectId: project.id })
    await storage.failDeployment(dep.id, { reason: "Install failed", notify: false })
    const res = await request(app()).get(`/api/v1/projects/${project.id}/builds/${dep.id}/log/live`).set("Cookie", owner.cookie)
    expect(res.text).toMatch(/event: done\ndata: .*"failureReason":"Install failed"/)
  })

  it("streams for the admin bearer", async () => {
    const { project } = await makeMembersProject(storage)
    const dep = await storage.createDeployment({ projectId: project.id })
    await storage.updateDeployment(dep.id, { status: "deployed", buildLog: "admin-visible log\n" })

    const res = await request(app()).get(`/api/v1/projects/${project.id}/builds/${dep.id}/log/live`).set(admin)
    expect(res.status).toBe(200)
    expect(res.text).toContain("admin-visible log")
  })
})

/**
 * `GET /projects/:id/builds/:buildId/server-log` — a server prototype's stdout/stderr.
 * Gated exactly like the build log stream above: same 404s, same 403, same
 * manage authority. Copied from that describe block rather than sharing it,
 * because the fake process manager below is specific to this route.
 */
describe("GET /projects/:id/builds/:buildId/server-log (same gate as the build log)", () => {
  let storage: InMemoryStorage

  beforeEach(() => {
    storage = new InMemoryStorage()
  })

  /**
   * A distinguishable status (not the "stopped" a null fake would answer),
   * so a passing 200 test proves the route is really reading
   * `deps.prototypeProcesses`, not a hardcoded shape.
   */
  const fakeStatus: ProcessStatus = { state: "running", port: 4321, since: "2026-09-10T00:00:00.000Z", generation: 1 }

  function fakeProcesses(): PrototypeProcesses {
    return {
      ensure: () => Promise.reject(new Error("not used by this route")),
      touch: () => {},
      setPageOpen: () => {},
      withLease: (_id, fn) => fn(),
      stop: () => Promise.resolve(),
      forget: () => Promise.resolve(),
      retire: () => Promise.resolve(),
      filesChanged: async () => undefined,
      markUnreachable: () => Promise.resolve(),
      status: () => fakeStatus,
      subscribe: () => () => {},
      serverLog: () => "hello",
      waitingForMemory: () => false,
      pausedFor: () => null,
      startReaper: () => () => {},
      recordCount: () => 0,
      reapOrphans: () => Promise.resolve(0),
      shutdown: () => Promise.resolve(),
    }
  }

  function app() {
    stable.use(
      createApp({
        storage,
        assets: new NullAssetStore(),
        config: authConfig,
        bridgeScript: "// bridge",
        github: testGithubRuntime(),
        prototypeProcesses: fakeProcesses(),
      }),
    )
    return stable.app
  }

  it("404s for an unknown deployment", async () => {
    const project = await storage.createProject({ slug: "known", name: "Known" })
    const res = await request(app()).get(`/api/v1/projects/${project.id}/builds/does-not-exist/server-log`).set(admin)
    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: "Project not found" })
  })

  // The repo-wide rule: a private project's 404 must be byte-identical to a
  // nonexistent one, so a caller cannot learn a private deployment exists
  // from the response body. `denied` (a real deployment on a project this
  // anonymous caller cannot read) and `missing` (a deployment id that does
  // not exist at all) must be indistinguishable — status, body, AND
  // content-type. Same pattern as `open.test.ts`'s
  // "answers a byte-identical 404 for an unreadable project and a missing
  // id". ONE app instance for both requests — `createSwappableApp`'s "last
  // `use()` wins" rule means a second `app()` call mid-test would swap the
  // handler out from under the first request if issued afterward.
  it("answers a byte-identical 404 for an unreadable project and an unknown deployment id", async () => {
    const { project } = await makeMembersProject(storage)
    const dep = await storage.createDeployment({ projectId: project.id })
    const requestApp = app()

    // Anonymous caller against an `invited` project with no access-list row.
    const denied = await request(requestApp).get(`/api/v1/projects/${project.id}/builds/${dep.id}/server-log`)
    const missing = await request(requestApp).get(`/api/v1/projects/${project.id}/builds/does-not-exist/server-log`)

    expect(denied.status).toBe(404)
    expect(denied.status).toBe(missing.status)
    expect(denied.text).toBe(missing.text)
    expect(denied.headers["content-type"]).toBe(missing.headers["content-type"])
  })

  it("403s a signed-in VIEWER on a project they can read", async () => {
    const project = await storage.createProject({ slug: "open3", name: "Open" })
    const dep = await storage.createDeployment({ projectId: project.id })
    const { cookie: viewerCookie } = await signInAs(storage, "reader3@x.com", "viewer")

    const res = await request(app())
      .get(`/api/v1/projects/${project.id}/builds/${dep.id}/server-log`)
      .set("Cookie", viewerCookie)
    expect(res.status).toBe(403)
    expect(res.body).toEqual({ error: "Only editors and admins may view the server log" })
  })

  it.each(["log/live", "server-log"])("has no %s for a build of another project", async (end) => {
    const project = await storage.createProject({ slug: "one", name: "One" })
    const other = await storage.createProject({ slug: "other", name: "Other" })
    const build = await storage.createDeployment({ projectId: project.id })
    const res = await request(app()).get(`/api/v1/projects/${other.id}/builds/${build.id}/${end}`).set(admin)
    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: "Project not found" })
  })

  it("200s { log, status } for a manager", async () => {
    const { project, member } = await makeMembersProject(storage)
    const dep = await storage.createDeployment({ projectId: project.id })

    const res = await request(app())
      .get(`/api/v1/projects/${project.id}/builds/${dep.id}/server-log`)
      .set("Cookie", member.cookie)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ log: "hello", status: fakeStatus })
  })
})
