import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdtemp, writeFile } from "node:fs/promises"
import { createServer, request, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Duplex } from "node:stream"
import type { Express } from "express"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { git } from "../../../../src/sync/git"
import { syncOnce, type SyncOutcome, type SyncTarget } from "../../../../src/sync/sync"
import { startRunnerFront } from "../../../runner/front"
import { createApp } from "../../__tests__/test-app"
import { workingVersionServeDeps } from "../../create-app"
import { testGithubRuntime } from "../../__tests__/test-github-runtime"
import { tmpViewerDataDir } from "../../__tests__/test-config"
import { upsertTestUser } from "../../__tests__/user-fixtures"
import type { AssetStore } from "../../assets/types"
import { generateMachineToken } from "../../auth/machine-token"
import { SESSION_COOKIE_NAME, signSessionId } from "../../auth/session-cookie"
import { loadConfig } from "../../config"
import { SHELL_ORIGIN_HEADER } from "../../serve/prototype-origin-resolve"
import type { RunnerAddress } from "../../serve/ws-tunnel"
import { InMemoryStorage } from "../../storage/in-memory-storage"
import type { Project, User } from "../../storage/types"
import { createGitStore } from "../git-store"
import type { RunnerLauncher } from "../runner-launcher"
import { attachWorkingVersionUpgrades } from "../serve"
import { createWorkingVersions, type WorkingVersions, type WorkingVersionView } from "../service"
import { versionLabel } from "../version-id"
import { mintVersionKey, VERSION_KEY_TTL_MS } from "../version-key"
import { UNSUPPORTED } from "../unsupported"
import { PrototypeProcessError } from "../../serve/prototype-processes"

for (const who of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${who}_NAME`] = "Test"
  process.env[`GIT_${who}_EMAIL`] = "test@example.com"
}
const SECRET = "s".repeat(40)

describe("working versions", () => {
  const storage = new InMemoryStorage()
  let server: Server
  let shell: EventEmitter
  let port: number
  let at: RunnerAddress | null
  let opened: string[]
  let log: string
  let refusal: Error
  let launcher: RunnerLauncher
  let people: Record<"mo" | "ana" | "vic", User>
  let project: Project
  let versions: WorkingVersions
  /** The folder with the server's git repos. A restart keeps it. */
  let gitFolder: string
  /** A folder that plays the project's repo on GitHub, or null for a server without GitHub. */
  let onGithub: string | null
  const closers: (() => void)[] = []

  beforeEach(async () => {
    at = null
    opened = []
    log = ""
    refusal = new Error("no runner in this test")
    onGithub = null
    gitFolder = await mkdtemp(join(tmpdir(), "desde-store-"))
    launcher = {
      open: async (spec) => {
        opened.push(spec.versionId)
        throw refusal
      },
      address: () => at,
      update: vi.fn(async () => null),
      filesChanged: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      status: () => log ? { state: "crashed", exitCode: 1, restarts: 1, reason: "It stopped.", retryable: true, generation: 1 } : (at ? { state: "running", port: at.port, since: "", generation: 1 } : { state: "stopped" }),
      log: () => log,
      waitingForMemory: () => false,
      touch: vi.fn(),
      withLease: (_id, fn) => fn(),
      subscribe: () => () => undefined,
      versionForKey: () => null,
      removeUnused: async () => [],
    }
    const run = Math.random().toString(36).slice(2)
    const user = (name: string, role: User["role"]) =>
      upsertTestUser(storage, { provider: "github", providerUserId: `${name}-${run}`, email: `${name}-${run}@example.com`, displayName: name, avatarUrl: "", role })
    people = { mo: await user("mo", "editor"), ana: await user("ana", "editor"), vic: await user("vic", "viewer") }
    const created = await storage.createProject({ slug: `demo-${run}`, name: "Demo", access: "all-members" })
    project = await storage.setProjectRepoConfig(created.id, {
      owner: "acme",
      name: run,
      installationId: 1,
      defaultBranch: "main",
      branch: "main",
      installCommand: "npm ci",
      buildCommand: "",
      outputDir: "",
      autoDeploy: false,
    })
    await startServer({ VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test" })
  })
  const startServer = async (env: Record<string, string>) => {
    const config = loadConfig({ VIEWER_DATA_DIR: tmpViewerDataDir(), VIEWER_SESSION_SECRET: SECRET, ...env })
    const appClient = { createInstallationToken: async () => ({ token: "t" }) } as never
    const github = testGithubRuntime(onGithub === null ? {} : { overrides: { appClient } })
    const store = createGitStore(gitFolder)
    const workingVersions = createWorkingVersions({
      storage,
      store: {
        ...store,
        refresh: async (projectId) => {
          await git(store.dirFor(projectId), ["fetch", "-q", onGithub ?? "", "+refs/heads/*:refs/heads/*"])
        },
      },
      launcher,
      github,
    })
    versions = workingVersions
    const deps = { storage, assets: {} as AssetStore, config, bridgeScript: "/* bridge */", github, workingVersions, runnerLauncher: launcher }
    shell = new EventEmitter()
    // desde-allow-own-server: live reload is an upgrade on a real server, which supertest cannot make.
    const app: Express = createApp(deps)
    server = createServer(app)
    attachWorkingVersionUpgrades(server, shell, workingVersionServeDeps(deps as never, () => "http://desde.test"))
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    port = (server.address() as AddressInfo).port
    const started = server
    closers.push(() => started.close())
  }
  afterEach(() => closers.splice(0).forEach((close) => close()))

  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
    new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
      const text = body === undefined ? undefined : JSON.stringify(body)
      const req = request(
        { host: "127.0.0.1", port, method, path, headers: { host: "desde.test", ...(text ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) } : {}), ...headers } },
        (res) => {
          const chunks: Buffer[] = []
          res.on("data", (c: Buffer) => chunks.push(c))
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString(), headers: res.headers }))
        },
      )
      req.on("upgrade", (res, socket) => {
        socket.destroy()
        resolve({ status: res.statusCode ?? 0, body: "", headers: res.headers })
      })
      req.on("error", reject)
      req.end(text)
    })
  const session = async (user: User) => {
    const { id } = await storage.createSession({ userId: user.id, expiresAt: new Date(Date.now() + 60_000).toISOString() })
    return { cookie: `${SESSION_COOKIE_NAME}=${signSessionId(SECRET, id)}`, origin: "http://desde.test" }
  }
  const token = async (user: User, scopes: ("read" | "write" | "sync")[] = ["sync"]) => {
    const made = generateMachineToken()
    await storage.createMachineToken({ id: made.id, userId: user.id, name: "t", scopes, tokenHash: made.tokenHash, expiresAt: null } as never)
    return { authorization: `Bearer ${made.token}` }
  }
  /** A repo with one pushed commit and one uncommitted change, sent to the server once. */
  const syncedVersion = async (user: User) => {
    const auth = await token(user)
    const made = await call("POST", "/api/v1/sync/versions", auth, { projectId: project.id, branch: "feature-x" })
    const { id, ref } = JSON.parse(made.body) as { id: string; ref: string }
    const repo = await mkdtemp(join(tmpdir(), "desde-laptop-"))
    await git(repo, ["init", "-q", "-b", "feature-x"])
    await writeFile(join(repo, "a.txt"), "one")
    await git(repo, ["add", "."])
    await git(repo, ["commit", "-qm", "one"])
    await writeFile(join(repo, "a.txt"), "two")
    return { id, repo, auth, sync: syncer(repo, { id, ref }, auth) }
  }
  /** One sync of `repo`, to wherever the server is by then. */
  const syncer = (repo: string, { id, ref }: { id: string; ref: string }, auth: { authorization: string }) => (choice?: "bring-in") => {
    const target: SyncTarget = { versionId: id, ref, gitUrl: `http://127.0.0.1:${port}/git/${id}.git`, authHeader: auth.authorization }
    return syncOnce({ repo, target, kind: "claude", choice, turnActive: async () => false })
  }

  it("lists a synced version for the team, with its counts", async () => {
    const { id, sync } = await syncedVersion(people.mo)
    expect((await sync()).state).toBe("synced")
    await vi.waitFor(() => expect(opened).toEqual([id]))
    const got = JSON.parse((await call("GET", `/api/v1/working-versions/${id}`, await session(people.vic))).body)
    expect(got.version satisfies WorkingVersionView).toMatchObject({ branch: "feature-x", owner: { name: "mo" }, uncommittedFiles: 1 })
    expect(got.origin).toMatchObject({ mode: "subdomain", origin: `http://${versionLabel(id)}.apps.test`, serve: "server" })
    expect(got.history).toEqual([expect.objectContaining({ kind: "claude", files: ["a.txt"] })])
  })

  it("sends a runner that was still starting the work that arrived meanwhile", async () => {
    let ready = (): void => undefined
    const starting = new Promise<void>((done) => (ready = done))
    launcher.open = async (spec) => {
      opened.push(spec.versionId)
      await starting
      return (at = { host: "127.0.0.1", port: 1, secret: "x" })
    }
    const { id, repo, sync } = await syncedVersion(people.mo)
    await sync()
    await writeFile(join(repo, "a.txt"), "three")
    await sync()
    await vi.waitFor(() => expect(opened).toEqual([id, id]))
    expect(launcher.update).not.toHaveBeenCalled()
    ready()
    await vi.waitFor(() => expect(launcher.update).toHaveBeenCalledWith(id))
  })

  it("gives a version that kept failing a fresh start when new work arrives", async () => {
    const calls: string[] = []
    launcher.filesChanged = async () => void calls.push("files changed")
    launcher.open = async () => {
      calls.push("open")
      throw refusal
    }
    const { sync } = await syncedVersion(people.mo)
    await sync()
    await vi.waitFor(() => expect(calls).toEqual(["files changed", "open"]))
  })

  it("gives the page an address of its own on a laptop, where the page asks from inside", async () => {
    const { id } = await syncedVersion(people.mo)
    await startServer({ VIEWER_PUBLIC_URL: "http://desde.localhost:3100", PORT: "3100" })
    const ask = async (stated: string) => {
      const { cookie } = await session(people.mo)
      const got = await call("GET", `/api/v1/working-versions/${id}`, { cookie, host: "127.0.0.1:3100", [SHELL_ORIGIN_HEADER]: stated })
      return JSON.parse(got.body).origin
    }
    expect(await ask("http://desde.localhost:3100")).toMatchObject({ mode: "subdomain", origin: `http://${versionLabel(id)}.apps.desde.localhost:3100` })
    expect(await ask("http://evil.test")).not.toMatchObject({ origin: expect.stringContaining("evil") })
  })

  it("says why one shared address can't show working versions", async () => {
    await startServer({ VIEWER_PUBLIC_URL: "http://desde.test" })
    const headers = { host: "desde.test", ...(await session(people.mo)) }
    const first = await new Promise<string>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: `/api/v1/projects/${project.id}/working-versions/stream`, headers }, (res) =>
        res.once("data", (chunk: Buffer) => {
          resolve(chunk.toString())
          req.destroy()
        }),
      )
      req.on("error", reject)
      req.end()
    })
    expect(first).toContain("Desde serves every prototype from one address here, so it can't show working versions.")
  })

  it("gives the same branch the same version, and each person their own", async () => {
    const make = async (user: User) =>
      JSON.parse((await call("POST", "/api/v1/sync/versions", await token(user), { projectId: project.id, branch: "main" })).body).id
    const mine = await make(people.mo)
    expect(await make(people.mo)).toBe(mine)
    expect(await make(people.ana)).not.toBe(mine)
  })

  it("keeps a sync token away from everything else, and other tokens away from sync", async () => {
    const auth = await token(people.mo)
    for (const path of ["/api/v1/projects", `/api/v1/projects/${project.id}`, "/api/v1/tokens"]) {
      expect((await call("GET", path, auth)).status, path).toBe(401)
    }
    const wide = await token(people.mo, ["read", "write"])
    expect((await call("POST", "/api/v1/sync/versions", wide, { projectId: project.id, branch: "x" })).status).toBe(401)
    expect((await call("POST", "/api/v1/sync/versions", await token(people.vic), { projectId: project.id, branch: "x" })).status).toBe(403)
  })

  it("lets nobody sync somebody else's version", async () => {
    const { id } = await syncedVersion(people.mo)
    const other = await token(people.ana)
    expect((await call("PUT", `/api/v1/sync/versions/${id}/branch`, other, { branch: "y" })).status).toBe(404)
    expect((await call("GET", `/git/${id}.git/info/refs?service=git-receive-pack`, other)).status).toBe(404)
  })

  it("stops a push as soon as the person loses the editor role", async () => {
    const { sync } = await syncedVersion(people.mo)
    await sync()
    await storage.updateUserRole(people.mo.id, "viewer")
    expect((await sync()).state).not.toBe("synced")
  })

  it("shows a reported problem", async () => {
    const { id, auth, sync } = await syncedVersion(people.mo)
    await sync()
    const problem = { state: "conflict", files: ["a.txt"], detail: "" }
    expect((await call("PUT", `/api/v1/sync/versions/${id}/problem`, auth, { problem })).status).toBe(204)
    expect(JSON.parse((await call("GET", `/api/v1/working-versions/${id}`, await session(people.ana))).body).version.problem).toEqual(problem)
  })

  describe("the page", () => {
    let id: string
    let host: string
    let liveReloadPaths: (string | undefined)[]
    const key = (user: User) => mintVersionKey({ secret: SECRET, versionId: id, userId: user.id })
    beforeEach(async () => {
      const made = await syncedVersion(people.mo)
      id = made.id
      host = `${versionLabel(id)}.apps.test`
      opened.length = 0
      const dev = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<head></head>hello"))
      liveReloadPaths = []
      dev.on("upgrade", (req, socket) => {
        liveReloadPaths.push(req.url)
        socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
      })
      await new Promise<void>((done) => dev.listen(0, "127.0.0.1", done))
      const front = await startRunnerFront({
        secret: "x",
        port: 0,
        devServer: () => ({ host: "127.0.0.1", port: (dev.address() as AddressInfo).port }),
        control: async (_req, res) => void res.end(),
      })
      closers.push(() => dev.close(), () => front.close())
      at = { host: "127.0.0.1", port: (front.address() as AddressInfo).port, secret: "x" }
    })

    it("needs a key that still works", async () => {
      expect((await call("GET", "/", { host })).status).toBe(404)
      const page = await call("GET", `/?~c=${key(people.vic)}`, { host })
      expect(page.status).toBe(200)
      expect(page.body).toMatch(/__desde\/bridge.*hello/s)
      const cookie = String(page.headers["set-cookie"]).split(";")[0] ?? ""
      expect((await call("GET", "/", { host, cookie })).status).toBe(200)
      await storage.setUserStatus(people.vic.id, "removed")
      expect((await call("GET", "/", { host, cookie })).status).toBe(404)
    })

    it("opens live reload only with a key and from its own page", async () => {
      const ws = { host, connection: "Upgrade", upgrade: "websocket", origin: `http://${host}` }
      const path = `/?~c=${key(people.ana)}`
      expect((await call("GET", path, ws)).status).toBe(101)
      expect((await call("GET", "/", ws)).status).toBe(404)
      expect((await call("GET", path, { ...ws, origin: "http://evil.test" })).status).toBe(403)
      at = null
      expect((await call("GET", path, ws)).status).toBe(503)
    })

    it("never passes the key on to the prototype", async () => {
      const ws = { host, connection: "Upgrade", upgrade: "websocket", origin: `http://${host}` }
      expect((await call("GET", `/hmr?token=a%20b&~c=${key(people.ana)}`, ws)).status).toBe(101)
      expect(liveReloadPaths).toEqual(["/hmr?token=a%20b"])
    })

    it("keeps live reload away from Desde's own Next, which closes a socket for a page it has", async () => {
      const ws = { host, connection: "Upgrade", upgrade: "websocket", origin: `http://${host}` }
      expect((await call("GET", "/", { ...ws, host: "desde.test" })).status).toBe(404)
      const seen: string[] = []
      shell.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
        seen.push(String(req.headers.host))
        socket.end("HTTP/1.1 418 Mine\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
      })
      expect((await call("GET", `/?~c=${key(people.ana)}`, ws)).status).toBe(101)
      expect((await call("GET", "/", { ...ws, host: "desde.test" })).status).toBe(418)
      expect(seen).toEqual(["desde.test"])
    })

    it("says to reload when the key ran out, and only for a key that was real", async () => {
      const old = mintVersionKey({ secret: SECRET, versionId: id, userId: people.ana.id, now: Date.now() - VERSION_KEY_TTL_MS - 1000 })
      const page = await call("GET", `/?~c=${old}`, { host })
      expect(page.status).toBe(401)
      expect(page.body).toContain("open for 12 hours. Reload the project page.")
      expect((await call("GET", `/?~c=${old.slice(0, -2)}xx`, { host })).status).toBe(404)
      const ws = { host, connection: "Upgrade", upgrade: "websocket", origin: `http://${host}` }
      expect((await call("GET", `/?~c=${old}`, ws)).status).toBe(404)
    })

    it("says why a project can't run live", async () => {
      at = null
      log = `installing\n${UNSUPPORTED} It uses <b>nothing</b> we know.\n`
      const page = await call("GET", `/?~c=${key(people.vic)}`, { host, "sec-fetch-dest": "iframe" })
      expect(page.body).toContain("This prototype can't run live yet. It uses &lt;b>nothing&lt;/b> we know.")
      expect(opened).toEqual([])
    })

    it("says how much memory is in use when there is none left", async () => {
      at = null
      const GB = 1024 ** 3
      refusal = new PrototypeProcessError({ state: "stopped" }, "busy", 5, { used: 7.6 * GB, budget: 8 * GB, inUseMs: 120_000 })
      const page = await call("GET", `/?~c=${key(people.vic)}`, { host, "sec-fetch-dest": "iframe" })
      expect(page.status).toBe(503)
      expect(page.body).toContain("7.6 GB of the 8 GB")
    })

    it("starts for a page load, and not for a forgotten tab", async () => {
      at = null
      const path = `/?~c=${key(people.ana)}`
      expect((await call("GET", path, { host, "sec-fetch-dest": "empty" })).body).toBe("Paused")
      expect(opened).toEqual([])
      expect((await call("GET", path, { host, "sec-fetch-dest": "iframe" })).body).toContain("Starting")
      expect(opened).toEqual([id])
    })
  })

  it("asks a version that a page started whether its packages could be installed", async () => {
    const { id, sync } = await syncedVersion(people.mo)
    await sync()
    await vi.waitFor(() => expect(opened).toEqual([id]))
    launcher.open = async () => (at = { host: "127.0.0.1", port: 1, secret: "x" })
    launcher.update = async () => ({ shown: "a", shownAt: "2026-12-22T10:00:00Z", installing: false, failed: { commit: "b", log: "" } })
    const key = mintVersionKey({ secret: SECRET, versionId: id, userId: people.ana.id })
    await call("GET", `/?~c=${key}`, { host: `${versionLabel(id)}.apps.test`, "sec-fetch-dest": "iframe" })
    const headers = await session(people.ana)
    await vi.waitFor(async () => {
      const { version } = JSON.parse((await call("GET", `/api/v1/working-versions/${id}`, headers)).body) as { version: WorkingVersionView }
      expect(version.installFailed).toEqual({ showing: "2026-12-22T10:00:00Z" })
    })
  })

  describe("one person at a time on a branch", () => {
    const ask = async (user: User, id: string) => call("GET", `/api/v1/sync/versions/${id}`, await token(user))
    const open = async (user: User, branch = "feature-x") =>
      call("POST", "/api/v1/sync/versions", await token(user), { projectId: project.id, branch })
    const heldByMo = { name: "mo", branch: "feature-x", since: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) }
    const expectTaken = (answer: { status: number; body: string }) => {
      expect(answer.status).toBe(409)
      expect(JSON.parse(answer.body)).toEqual({ error: "mo has unfinished work on feature-x", takenBy: heldByMo })
    }
    /** GitHub with one commit on `feature-x`, and a server that can reach it. */
    const withGithub = async () => {
      onGithub = await mkdtemp(join(tmpdir(), "desde-github-"))
      await git(onGithub, ["init", "-q", "-b", "feature-x"])
      await git(onGithub, ["config", "receive.denyCurrentBranch", "ignore"])
      await writeFile(join(onGithub, "a.txt"), "one")
      await git(onGithub, ["add", "."])
      await git(onGithub, ["commit", "-qm", "one"])
      await startServer({ VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test" })
    }
    /** A clone of GitHub on `feature-x`, with nothing changed yet. */
    const clone = async (user: User) => {
      const auth = await token(user)
      const made = JSON.parse((await open(user)).body) as { id: string; ref: string }
      const repo = await mkdtemp(join(tmpdir(), "desde-laptop-"))
      await git(repo, ["clone", "-q", onGithub!, "."])
      return { id: made.id, repo, sync: syncer(repo, made, auth) }
    }

    /** Syncs, and waits until the server has counted it. Git answers before that. */
    const counted = async (one: { id: string; sync: () => Promise<SyncOutcome> }) => {
      const outcome = await one.sync()
      if (outcome.state !== "synced") throw new Error(`Expected a sync, got ${outcome.state}`)
      return vi.waitFor(async () => {
        const version = await storage.getWorkingVersion(one.id)
        expect(version?.commitSha).toBe(outcome.commit)
        return version!
      })
    }

    it("refuses the second person, and leaves the first person's version as it was", async () => {
      const mo = await syncedVersion(people.mo)
      const ana = await syncedVersion(people.ana)
      expect((await ask(people.ana, ana.id)).status).toBe(204)
      const before = await counted(mo)
      expect((await ana.sync()).state).toBe("refused")
      expect(await storage.getWorkingVersion(mo.id)).toEqual(before)
      expect((await storage.getWorkingVersion(ana.id))?.commitSha).toBeNull()
      expectTaken(await ask(people.ana, ana.id))
      expect((await ask(people.mo, mo.id)).status).toBe(204)
    })

    it("makes no version for the second person, until they are on a branch of their own", async () => {
      const mo = await syncedVersion(people.mo)
      await mo.sync()
      expectTaken(await open(people.ana))
      expect((await storage.listWorkingVersions(project.id)).map((v) => v.userId)).toEqual([people.mo.id])
      expect((await open(people.ana, "anas-own")).status).toBe(200)
    })

    it("lets exactly one in when two push at the same moment", async () => {
      const both = [await syncedVersion(people.mo), await syncedVersion(people.ana)]
      const states = (await Promise.all(both.map((one) => one.sync()))).map((outcome) => outcome.state)
      expect(states.sort()).toEqual(["refused", "synced"])
      expect((await storage.listWorkingVersions(project.id)).filter((v) => v.heldSince !== null)).toHaveLength(1)
    })

    it("lets both in at the same moment when neither has unfinished work", async () => {
      await withGithub()
      const both = [await clone(people.mo), await clone(people.ana)]
      await Promise.all(both.map(counted))
      await vi.waitFor(async () =>
        expect((await storage.listWorkingVersions(project.id)).map((v) => v.heldSince)).toEqual([null, null]),
      )
    })

    it("frees the branch once the work is on GitHub, also when it was committed after the last sync", async () => {
      await withGithub()
      const mo = await clone(people.mo)
      const ana = await clone(people.ana)
      await writeFile(join(mo.repo, "a.txt"), "two")
      await mo.sync()
      expectTaken(await ask(people.ana, ana.id))
      await git(mo.repo, ["commit", "-qam", "two"])
      await versions.refresh(project, true)
      expectTaken(await ask(people.ana, ana.id))
      await git(mo.repo, ["push", "-q", "origin", "feature-x"])
      await versions.refresh(project, true)
      expect((await ask(people.ana, ana.id)).status).toBe(204)
      await git(ana.repo, ["pull", "-q"])
      await writeFile(join(ana.repo, "a.txt"), "three")
      expect((await ana.sync()).state).toBe("synced")
      expect((await ask(people.mo, mo.id)).status).toBe(409)
    })

    it("frees the branch once the changes are thrown away", async () => {
      await withGithub()
      const mo = await clone(people.mo)
      const ana = await clone(people.ana)
      await writeFile(join(mo.repo, "a.txt"), "two")
      await mo.sync()
      expectTaken(await ask(people.ana, ana.id))
      await git(mo.repo, ["checkout", "-q", "--", "."])
      expect((await mo.sync()).state).toBe("synced")
      expect((await ask(people.ana, ana.id)).status).toBe(204)
    })

    it("keeps the day the work began while it goes on", async () => {
      const mo = await syncedVersion(people.mo)
      const since = (await counted(mo)).heldSince
      expect(since).toMatch(/^\d{4}-/)
      await writeFile(join(mo.repo, "a.txt"), "three")
      expect((await counted(mo)).heldSince).toBe(since)
    })

    it("lets the same person go on from a second laptop", async () => {
      const mo = await syncedVersion(people.mo)
      await mo.sync()
      const second = await open(people.mo)
      expect(second.status).toBe(200)
      const repo = await mkdtemp(join(tmpdir(), "desde-laptop-"))
      await git(repo, ["clone", "-q", mo.repo, "."])
      await writeFile(join(repo, "b.txt"), "from the second")
      const version = JSON.parse(second.body) as { id: string; ref: string }
      expect(version.id).toBe(mo.id)
      expect((await syncer(repo, version, await token(people.mo))("bring-in")).state).toBe("synced")
      await vi.waitFor(async () => expect(await storage.getWorkingVersion(mo.id)).toMatchObject({ uncommittedFiles: 2 }))
    })

    it.each([
      ["is removed", () => storage.setUserStatus(people.mo.id, "removed")],
      ["may only view", () => storage.updateUserRole(people.mo.id, "viewer")],
    ])("passes the branch on when the person %s, and keeps their version", async (_what, change) => {
      const mo = await syncedVersion(people.mo)
      const ana = await syncedVersion(people.ana)
      await counted(mo)
      expectTaken(await ask(people.ana, ana.id))
      await change()
      expect((await ana.sync()).state).toBe("synced")
      const shown = await call("GET", `/api/v1/working-versions/${mo.id}`, await session(people.vic))
      expect(JSON.parse(shown.body).version).toMatchObject({ id: mo.id, uncommittedFiles: 1 })
    })

    it("does not take the branch back when that person may sync again", async () => {
      const mo = await syncedVersion(people.mo)
      const ana = await syncedVersion(people.ana)
      await mo.sync()
      await storage.updateUserRole(people.mo.id, "viewer")
      await ana.sync()
      await storage.updateUserRole(people.mo.id, "editor")
      expect((await ask(people.ana, ana.id)).status).toBe(204)
      expect((await ask(people.mo, mo.id)).status).toBe(409)
    })

    it("still knows who has the branch after a restart", async () => {
      const mo = await syncedVersion(people.mo)
      const ana = await syncedVersion(people.ana)
      await counted(mo)
      await startServer({ VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test" })
      expectTaken(await ask(people.ana, ana.id))
      expect((await ana.sync()).state).toBe("refused")
      await writeFile(join(mo.repo, "a.txt"), "three")
      expect((await mo.sync()).state).toBe("synced")
    })

    it("still knows it when the server stopped between a push and counting it", async () => {
      const mo = await syncedVersion(people.mo)
      const ana = await syncedVersion(people.ana)
      await counted(mo)
      await storage.updateWorkingVersion(mo.id, { uncommittedFiles: 0, unpushedCommits: 0 })
      await startServer({ VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test" })
      expectTaken(await ask(people.ana, ana.id))
    })

    it("gives the same answer when a branch is renamed to one that somebody has", async () => {
      const mo = await syncedVersion(people.mo)
      await mo.sync()
      const { id } = JSON.parse((await open(people.ana, "anas-own")).body) as { id: string }
      const rename = async (branch: string) =>
        call("PUT", `/api/v1/sync/versions/${id}/branch`, await token(people.ana), { branch })
      expectTaken(await rename("feature-x"))
      expect((await storage.getWorkingVersion(id))?.branch).toBe("anas-own")
      expect((await rename("something-else")).status).toBe(204)
    })
  })

  it("stops everything and deletes the git folder with the project", async () => {
    const { id, sync } = await syncedVersion(people.mo)
    await sync()
    const headers = await session(people.mo)
    expect((await call("DELETE", `/api/v1/projects/${project.id}`, headers)).status).toBe(204)
    expect(launcher.stop).toHaveBeenCalledWith(id)
    expect(await storage.getWorkingVersion(id)).toBeNull()
    expect((await sync()).state).not.toBe("synced")
  })

  it("keeps the git folder when the project could not be deleted", async () => {
    const { repo, sync } = await syncedVersion(people.mo)
    await sync()
    const broken = vi.spyOn(storage, "deleteProject").mockRejectedValueOnce(new Error("disk full"))
    expect((await call("DELETE", `/api/v1/projects/${project.id}`, await session(people.mo))).status).toBe(500)
    broken.mockRestore()
    await writeFile(join(repo, "a.txt"), "three")
    expect((await sync()).state).toBe("synced")
  })

  const CHALLENGED = "v".repeat(50)
  const approve = async (user: User) =>
    call("POST", "/api/v1/connect/approve", await session(user), {
      challenge: createHash("sha256").update(CHALLENGED).digest("base64url"),
      device: "Mo's Mac",
    })
  const swap = async (code: string, proof = CHALLENGED) => call("POST", "/api/v1/connect/token", {}, { code, verifier: proof })

  it("signs a laptop in with a one-time code that only the asking plugin can use", async () => {
    expect((await approve(people.vic)).status).toBe(403)
    const stolen = JSON.parse((await approve(people.mo)).body).code
    expect((await swap(stolen, "wrong")).status).toBe(400)
    expect((await swap(stolen)).status).toBe(400)
    const got = JSON.parse((await swap(JSON.parse((await approve(people.mo)).body).code)).body)
    expect(Object.keys(got)).toEqual(["token"])
    const auth = { authorization: `Bearer ${got.token}` }
    expect((await call("POST", "/api/v1/sync/versions", auth, { projectId: project.id, branch: "z" })).status).toBe(200)
  })

  it("says who is signing in, and whether they may sync", async () => {
    const account = async (user: User) => JSON.parse((await call("GET", "/api/v1/connect/account", await session(user))).body)
    expect(await account(people.mo)).toEqual({ name: "mo", canSync: true })
    expect(await account(people.vic)).toEqual({ name: "vic", canSync: false })
    expect((await call("GET", "/api/v1/connect/account")).status).toBe(401)
  })

  it("lists the projects a laptop can match its repos with, and no others", async () => {
    await storage.createProject({ slug: `no-repo-${project.slug}`, name: "No repo", access: "all-members" })
    const hidden = await storage.createProject({ slug: `hidden-${project.slug}`, name: "Hidden", access: "invited" })
    await storage.setProjectRepoConfig(hidden.id, { ...project.repoConfig!, name: "hidden" })
    const auth = { authorization: `Bearer ${JSON.parse((await swap(JSON.parse((await approve(people.mo)).body).code)).body).token}` }
    const listed = await call("GET", "/api/v1/sync/projects", auth)
    expect(listed.status).toBe(200)
    const mine = (JSON.parse(listed.body) as { projects: { id: string }[] }).projects.filter((p) => [project.id, hidden.id].includes(p.id))
    expect(mine).toEqual([{ id: project.id, name: "Demo", owner: "acme", repo: project.repoConfig!.name }])
    expect(listed.body).not.toContain("No repo")
    // A browser session is not a laptop, and nobody at all is nobody.
    expect((await call("GET", "/api/v1/sync/projects", await session(people.mo))).status).toBe(401)
    expect((await call("GET", "/api/v1/sync/projects")).status).toBe(401)
  })
})
