import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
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
import { draftServeDeps } from "../../create-app"
import { testGithubRuntime } from "../../__tests__/test-github-runtime"
import { tmpViewerDataDir } from "../../__tests__/test-config"
import { upsertTestUser } from "../../__tests__/user-fixtures"
import type { AssetStore } from "../../shared/assets/types"
import { createBuildChangeBus } from "../../builds/build-change-bus"
import { linkAddress } from "../../branches/link"
import type { BuiltBy } from "../../branches/shown-key"
import type { BuildQueue } from "../../builds/build-queue"
import { generateMachineToken } from "../../auth/machine-token"
import { SESSION_COOKIE_NAME, signSessionId } from "../../auth/session-cookie"
import { loadConfig } from "../../config"
import { SHELL_ORIGIN_HEADER } from "../../serve/prototype-origin-resolve"
import type { RunnerAddress } from "../../serve/ws-tunnel"
import { InMemoryStorage } from "../../shared/storage/in-memory-storage"
import type { Project, User } from "../../shared/storage/types"
import { createGitStore } from "../git-store"
import type { RunnerLauncher } from "../runner-launcher"
import { attachDraftUpgrades } from "../serve"
import type { DraftList } from "../../../app/projects/drafts"
import { createDrafts, type Drafts, type DraftView } from "../service"
import { draftLabel } from "../draft-id"
import { mintDraftKey, DRAFT_KEY_TTL_MS } from "../draft-key"
import { UNSUPPORTED } from "../unsupported"
import { ASK_HEADER, PAGE_HEADER } from "../../serve/prototype-page"
import { PrototypeProcessError } from "../../serve/prototype-processes"

for (const who of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${who}_NAME`] = "Test"
  process.env[`GIT_${who}_EMAIL`] = "test@example.com"
}
const SECRET = "s".repeat(40)

/** Real git commands run behind most of these, and a busy computer needs more than the usual second for them. */
const waitFor = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, 10_000)

describe("drafts", () => {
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
  let versions: Drafts
  /** A folder that plays the project's repo on GitHub, or null for a server without GitHub. */
  let onGithub: string | null
  /** GitHub answers when this does. */
  let githubAnswers: Promise<void>
  /** What GitHub says about the project's repo, or null when it says nothing. */
  let nameOnGitHub: { id: number; owner: string; name: string } | null
  let fetchedFrom: string[]
  /** Where the server keeps the project's git data. */
  let gitFolder: string
  let buildQueue: BuildQueue | undefined
  const bus = createBuildChangeBus()
  let minutesLater: number
  let stopping: AbortController
  const closers: (() => void)[] = []

  beforeEach(async () => {
    at = null
    opened = []
    log = ""
    refusal = new Error("no runner in this test")
    onGithub = null
    githubAnswers = Promise.resolve()
    nameOnGitHub = null
    fetchedFrom = []
    buildQueue = undefined
    minutesLater = 0
    launcher = {
      open: async (spec) => {
        opened.push(spec.draftId)
        throw refusal
      },
      address: () => at,
      update: vi.fn(async () => null),
      filesChanged: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      status: () => log ? { state: "crashed", exitCode: 1, restarts: 1, reason: "It stopped.", retryable: true, generation: 1 } : (at ? { state: "running", port: at.port, since: "", generation: 1 } : { state: "stopped" }),
      log: () => log,
      waitingForMemory: () => false,
      pausedFor: () => null,
      touch: vi.fn(),
      setPageOpen: vi.fn(),
      withLease: (_id, fn) => fn(),
      subscribe: () => () => undefined,
      draftForKey: () => null,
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
    })
    await startServer({ VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test" })
  })
  const startServer = async (env: Record<string, string>) => {
    const config = loadConfig({ VIEWER_DATA_DIR: tmpViewerDataDir(), VIEWER_SESSION_SECRET: SECRET, ...env })
    const appClient = { createInstallationToken: async () => ({ token: "t" }), findRepo: async () => nameOnGitHub } as never
    const github = testGithubRuntime(onGithub === null ? {} : { overrides: { appClient, ...(buildQueue ? { buildQueue } : {}) } })
    const store = createGitStore(await mkdtemp(join(tmpdir(), "desde-store-")))
    gitFolder = store.dirFor(project.id)
    const drafts = createDrafts({
      storage,
      store: {
        ...store,
        refresh: async (projectId, { url }) => {
          fetchedFrom.push(url)
          await githubAnswers
          await git(store.dirFor(projectId), ["fetch", "-q", onGithub ?? "", "+refs/heads/*:refs/heads/*"])
        },
      },
      launcher,
      github,
      now: () => Date.now() + minutesLater * 60_000,
    })
    versions = drafts
    stopping = new AbortController()
    const deps = { stopping: stopping.signal, storage, assets: {} as AssetStore, config, bridgeScript: "/* bridge */", github, drafts, runnerLauncher: launcher, buildChangeBus: bus, prototypeOriginStreamPingMs: 100 }
    shell = new EventEmitter()
    // desde-allow-own-server: live reload is an upgrade on a real server, which supertest cannot make.
    const app: Express = createApp(deps)
    server = createServer(app)
    attachDraftUpgrades(server, shell, draftServeDeps(deps as never, () => "http://desde.test"))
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
          // A stream never ends by itself.
          if (res.headers["content-type"] === "text/event-stream") {
            resolve({ status: res.statusCode ?? 0, body: "a stream", headers: res.headers })
            return void req.destroy()
          }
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
  const syncedDraft = async (user: User) => {
    const auth = await token(user)
    const made = await call("POST", "/api/v1/plugin/drafts", auth, { projectId: project.id, branch: "feature-x" })
    const { id, ref } = JSON.parse(made.body) as { id: string; ref: string }
    const repo = await mkdtemp(join(tmpdir(), "desde-local-"))
    await git(repo, ["init", "-q", "-b", "feature-x"])
    await writeFile(join(repo, "a.txt"), "one")
    await git(repo, ["add", "."])
    await git(repo, ["commit", "-qm", "one"])
    await writeFile(join(repo, "a.txt"), "two")
    return { id, repo, auth, sync: syncer(repo, { id, ref }, auth) }
  }
  /** One sync of `repo`, after a turn where Claude said `said`. */
  const syncer = (repo: string, { id, ref }: { id: string; ref: string }, auth: { authorization: string }) => (said: string | null = null) => {
    const target: SyncTarget = { draftId: id, ref, gitUrl: `http://127.0.0.1:${port}/git/${id}.git`, authHeader: auth.authorization }
    return syncOnce({ repo, target, kind: "claude", turnActive: async () => false, ended: { said, stopped: false } })
  }

  /** Opens a stream the way a page does. `events` is what it has sent so far. */
  const follow = async (user: User | null, path: string, sent: Record<string, string> = {}) => {
    const headers = { host: "desde.test", ...(user ? await session(user) : {}), ...sent }
    let text = ""
    let ended = false
    const req = request({ host: "127.0.0.1", port, path: `/api/v1${path}`, headers }, (res) => {
      res.on("data", (chunk: Buffer) => (text += chunk))
      res.on("close", () => (ended = true))
    })
    req.on("error", () => (ended = true))
    req.end()
    closers.push(() => req.destroy())
    const events = <T,>(): T[] =>
      [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1] ?? "") as T).filter((sent) => sent !== null)
    const named = (name: string): number => text.split(`event: ${name}\n`).length - 1
    await waitFor(() => expect(events().length).toBeGreaterThan(0))
    /** What a browser sends back when it connects again. */
    const mark = () => ({ "last-event-id": [...text.matchAll(/^id: (.*)$/gm)].at(-1)?.[1] ?? "" })
    return { events, named, mark, ended: () => ended, close: () => req.destroy() }
  }
  /** The owner's page in Desde, which holds the version's stream. */
  const openPage = (id: string, user = people.mo, sent = {}) => follow(user, `/drafts/${id}/live`, sent)
  /** One sync, and the server has done everything it does after one. */
  const counted = async (id: string, sync: () => Promise<SyncOutcome>): Promise<void> => {
    const before = vi.mocked(launcher.filesChanged).mock.calls.length
    const outcome = await sync()
    if (outcome.state !== "synced") throw new Error(`Expected a sync, got ${outcome.state}`)
    await waitFor(() => expect(vi.mocked(launcher.filesChanged).mock.calls.length).toBe(before + 1))
    await waitFor(async () => expect((await storage.getDraft(id))?.commitSha).toBe(outcome.commit))
    await new Promise((done) => setTimeout(done, 50))
  }

  it("shows a synced version to its owner, with its counts", async () => {
    const { id, sync } = await syncedDraft(people.mo)
    await counted(id, sync)
    const got = JSON.parse((await call("GET", `/api/v1/drafts/${id}`, await session(people.mo))).body)
    expect(got.version satisfies DraftView).toMatchObject({ branch: "feature-x", owner: { name: "mo" }, uncommittedFiles: 1 })
    expect(got.origin).toMatchObject({ mode: "subdomain", origin: `http://${draftLabel(id)}.apps.test`, serve: "server" })
  })

  /** What the History tab lists, on the page of `branch` or of the project itself. */
  const historyOf = async (headers: Record<string, string>, branch?: string) => {
    const got = await call("GET", `/api/v1/projects/${project.id}/history${branch ? `?branch=${branch}` : ""}`, headers)
    expect(got.status).toBe(200)
    return JSON.parse(got.body) as { draftId: string | null; entries: { commitSha: string; kind: string; files: string[]; said: string | null }[] }
  }
  const NONE = { draftId: null, entries: [] }

  it("lists each person's own changes on a branch, and an empty history to everyone else", async () => {
    const mos = await syncedDraft(people.mo)
    await counted(mos.id, () => mos.sync("Mo's work."))
    const anas = await syncedDraft(people.ana)
    await counted(anas.id, () => anas.sync("Ana's work."))
    const [mo, ana, vic] = [await session(people.mo), await session(people.ana), await session(people.vic)]
    expect(await historyOf(mo, "feature-x")).toMatchObject({ draftId: mos.id, entries: [{ said: "Mo's work.", files: ["a.txt"] }] })
    expect(await historyOf(ana, "feature-x")).toMatchObject({ draftId: anas.id, entries: [{ said: "Ana's work." }] })
    expect(await historyOf(vic, "feature-x")).toEqual(NONE)
    expect(await historyOf({}, "feature-x")).toEqual(NONE)
    expect(await historyOf(mos.auth, "feature-x")).toEqual(NONE)
    // The project's own link is the main branch's, and an unknown branch has nothing.
    expect(await historyOf(mo)).toEqual(NONE)
    expect(await historyOf(mo, "other")).toEqual(NONE)
  })

  it("lists the changes on main on the project's own link, also when nothing is unpushed any more", async () => {
    const { id, sync } = await syncedDraft(people.mo)
    await counted(id, () => sync("On main."))
    await storage.updateDraft(id, { branch: "main", uncommittedFiles: 0, unpushedCommits: 0 })
    const headers = await session(people.mo)
    expect((await historyOf(headers)).entries).toMatchObject([{ said: "On main." }])
    await storage.setUserStatus(people.mo.id, "removed")
    expect(await historyOf(headers)).toEqual(NONE)
  })

  it("tells an open page about a new entry, on the work and on a build, and nobody else's page", async () => {
    const { id, repo, sync } = await syncedDraft(people.mo)
    await counted(id, sync)
    const work = await openPage(id)
    const marks = () => work.events<{ history: string }>().map(({ history }) => history)
    const build = `${linkAddress(project.id)}/live`
    await storage.updateDraft(id, { branch: "main" })
    const mine = await follow(people.mo, build)
    const anas = await follow(people.ana, build)
    await waitFor(() => expect(mine.named("history")).toBe(1))
    const before = marks().at(-1)
    await writeFile(join(repo, "b.txt"), "new")
    await counted(id, sync)
    await waitFor(() => expect(mine.named("history")).toBe(2))
    await waitFor(() => expect(marks().at(-1)).not.toBe(before))
    expect(anas.named("history")).toBe(0)
  })

  it("shows its owner what Claude said, and the lines that changed", async () => {
    const { id, sync } = await syncedDraft(people.mo)
    await counted(id, () => sync("The text is two now."))
    const headers = await session(people.mo)
    const { entries: history } = await historyOf(headers, "feature-x")
    expect(history).toEqual([expect.objectContaining({ said: "The text is two now.", isStopped: false })])
    const lines = await call("GET", `/api/v1/drafts/${id}/history/${history[0]!.commitSha}`, headers)
    expect(JSON.parse(lines.body)).toEqual({
      moreFiles: 0,
      files: [
        {
          ...{ path: "a.txt", change: "changed", hidden: null },
          places: [{ line: 1, lines: [{ kind: "removed", text: "one" }, { kind: "added", text: "two" }] }],
        },
      ],
    })
    // Only a commit that is an entry, so nothing else in the repo can be read this way.
    const other = await git(gitFolder, ["rev-parse", `${history[0]!.commitSha}^1`])
    for (const commit of [other, "HEAD", "--output=x"]) {
      const got = await call("GET", `/api/v1/drafts/${id}/history/${encodeURIComponent(commit)}`, headers)
      expect(got.status, commit).toBe(404)
    }
  })

  it("sends a runner that was still starting the work that arrived meanwhile", async () => {
    let ready = (): void => undefined
    const starting = new Promise<void>((done) => (ready = done))
    launcher.open = async (spec) => {
      opened.push(spec.draftId)
      await starting
      return (at = { host: "127.0.0.1", port: 1, secret: "x" })
    }
    const { id, repo, sync } = await syncedDraft(people.mo)
    await openPage(id)
    await sync()
    await writeFile(join(repo, "a.txt"), "three")
    await sync()
    await waitFor(() => expect(opened).toEqual([id, id]))
    expect(launcher.update).not.toHaveBeenCalled()
    ready()
    await waitFor(() => expect(launcher.update).toHaveBeenCalledWith(id))
  })

  it("gives a version that kept failing a fresh start when new work arrives", async () => {
    const calls: string[] = []
    launcher.filesChanged = async () => void calls.push("files changed")
    launcher.open = async () => {
      calls.push("open")
      throw refusal
    }
    const { id, sync } = await syncedDraft(people.mo)
    await openPage(id)
    await sync()
    await waitFor(() => expect(calls).toEqual(["files changed", "open"]))
  })

  it("gives the page an address of its own on a computer, where the page asks from inside", async () => {
    const { id } = await syncedDraft(people.mo)
    await startServer({ VIEWER_PUBLIC_URL: "http://desde.localhost:3100", PORT: "3100" })
    const ask = async (stated: string) => {
      const { cookie } = await session(people.mo)
      const got = await call("GET", `/api/v1/drafts/${id}`, { cookie, host: "127.0.0.1:3100", [SHELL_ORIGIN_HEADER]: stated })
      return JSON.parse(got.body).origin
    }
    expect(await ask("http://desde.localhost:3100")).toMatchObject({ mode: "subdomain", origin: `http://${draftLabel(id)}.apps.desde.localhost:3100` })
    expect(await ask("http://evil.test")).not.toMatchObject({ origin: expect.stringContaining("evil") })
  })

  it("says why one shared address can't show drafts", async () => {
    await startServer({ VIEWER_PUBLIC_URL: "http://desde.test" })
    const headers = { host: "desde.test", ...(await session(people.mo)) }
    const first = await new Promise<string>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: `/api/v1/projects/${project.id}/live/branches`, headers }, (res) =>
        res.once("data", (chunk: Buffer) => {
          resolve(chunk.toString())
          req.destroy()
        }),
      )
      req.on("error", reject)
      req.end()
    })
    expect(first).toContain("Unpushed work needs an address of its own, and every prototype on this server shares one.")
  })

  it("gives the same branch the same version, and each person their own", async () => {
    const make = async (user: User) =>
      JSON.parse((await call("POST", "/api/v1/plugin/drafts", await token(user), { projectId: project.id, branch: "main" })).body).id
    const mine = await make(people.mo)
    expect(await make(people.mo)).toBe(mine)
    expect(await make(people.ana)).not.toBe(mine)
  })

  it("keeps a sync token away from everything else, and other tokens away from sync", async () => {
    const auth = await token(people.mo)
    for (const path of ["/api/v1/projects", `/api/v1/projects/${project.id}`, "/api/v1/auth/tokens"]) {
      expect((await call("GET", path, auth)).status, path).toBe(401)
    }
    const wide = await token(people.mo, ["read", "write"])
    expect((await call("POST", "/api/v1/plugin/drafts", wide, { projectId: project.id, branch: "x" })).status).toBe(401)
    expect((await call("POST", "/api/v1/plugin/drafts", await token(people.vic), { projectId: project.id, branch: "x" })).status).toBe(403)
  })

  it("lets nobody sync somebody else's version", async () => {
    const { id } = await syncedDraft(people.mo)
    const other = await token(people.ana)
    expect((await call("PUT", `/api/v1/plugin/drafts/${id}/branch`, other, { branch: "y" })).status).toBe(404)
    expect((await call("GET", `/git/${id}.git/info/refs?service=git-receive-pack`, other)).status).toBe(404)
  })

  describe("a branch that gets another name", () => {
    const comment = (author: User, body: string) =>
      storage.createComment(project.id, {
        position: { anchorSelector: "h1", page: "/" },
        body,
        author: { uid: `user:${author.id}`, displayName: "", email: "", photoURL: "" },
        branch: "feature-x",
      })
    const branches = async () =>
      Object.fromEntries((await storage.listComments(project.id)).map((c) => [c.body, c.branch]))
    const rename = async (branch: string) => {
      const { id, auth } = await syncedDraft(people.mo)
      expect((await call("PUT", `/api/v1/plugin/drafts/${id}/branch`, auth, { branch })).status).toBe(204)
    }

    it("takes its owner's comments along, and nobody else's, when it was never pushed", async () => {
      await comment(people.mo, "mo's")
      await comment(people.ana, "ana's")
      await rename("feature-y")
      expect(await branches()).toEqual({ "mo's": "feature-y", "ana's": "feature-x" })
    })

    it("leaves the comments on the pushed branch, which everyone still has", async () => {
      await storage.addProjectBranch(project.id, "feature-x")
      await comment(people.mo, "mo's")
      await rename("feature-y")
      expect(await branches()).toEqual({ "mo's": "feature-x" })
    })
  })

  it("stops a push as soon as the person loses the editor role", async () => {
    const { sync } = await syncedDraft(people.mo)
    await sync()
    await storage.updateUserRole(people.mo.id, "viewer")
    expect((await sync()).state).not.toBe("synced")
  })

  describe("a sync problem", () => {
    const ONE = "1".repeat(16)
    const TWO = "2".repeat(16)
    const conflict = { state: "conflict", files: ["a.txt"], detail: "" }
    let made: Awaited<ReturnType<typeof syncedDraft>>
    beforeEach(async () => {
      made = await syncedDraft(people.mo)
      await counted(made.id, made.sync)
    })
    /** What one clone says after each of its syncs. */
    const report = async (clone: unknown, problem: unknown) =>
      (await call("PUT", `/api/v1/plugin/drafts/${made.id}/problem`, made.auth, { clone, problem })).status
    const problems = async (): Promise<DraftView["problems"]> =>
      JSON.parse((await call("GET", `/api/v1/drafts/${made.id}`, await session(people.mo))).body).version.problems
    const shown = async () => (await problems()).map(({ id: _, ...problem }) => problem)

    it("shows on the page, until the clone that has it says it is over", async () => {
      expect(await report(ONE, conflict)).toBe(204)
      expect(await shown()).toEqual([conflict])
      expect(await report(ONE, null)).toBe(204)
      expect(await shown()).toEqual([])
    })

    it("stays while another clone goes on syncing", async () => {
      await report(ONE, conflict)
      await writeFile(join(made.repo, "a.txt"), "from the other computer")
      await counted(made.id, made.sync)
      expect(await shown()).toEqual([conflict])
      await report(TWO, null)
      expect(await shown()).toEqual([conflict])
    })

    it("comes first when it is the newest of two", async () => {
      const refused = { state: "refused", files: [], detail: "too large" }
      await report(ONE, conflict)
      await report(TWO, refused)
      expect(await shown()).toEqual([refused, conflict])
      await report(TWO, null)
      expect(await shown()).toEqual([conflict])
    })

    it("stays the same one while the clone says it again, and is a new one once it was over", async () => {
      const idNow = async () => (await problems())[0]?.id
      await report(ONE, conflict)
      const first = await idNow()
      expect(first).toMatch(/./)
      await report(TWO, { state: "refused", files: [], detail: "" })
      await report(ONE, conflict)
      expect(await idNow()).toBe(first)
      await report(ONE, null)
      await report(ONE, conflict)
      const second = await idNow()
      expect(second).not.toBe(first)
      await report(ONE, { ...conflict, files: ["a.txt", "b.txt"] })
      expect(await idNow()).not.toBe(second)
    })

    it("is still the same one when only the reason differs, which the page doesn't say", async () => {
      await report(ONE, { state: "refused", files: [], detail: "one reason" })
      const before = (await problems())[0]?.id
      await report(ONE, { state: "refused", files: [], detail: "another reason" })
      expect((await problems())[0]?.id).toBe(before)
    })

    it("never tells the page which clone it is", async () => {
      await report(ONE, conflict)
      expect(JSON.stringify(await problems())).not.toContain(ONE)
    })

    it("needs to say which clone has it", async () => {
      for (const clone of [undefined, "", 7, "x".repeat(65)]) expect(await report(clone, conflict)).toBe(400)
      expect(await shown()).toEqual([])
    })
  })

  describe("the page", () => {
    let id: string
    let host: string
    let liveReloadPaths: (string | undefined)[]
    const key = (user: User) => mintDraftKey({ secret: SECRET, draftId: id, userId: user.id })
    beforeEach(async () => {
      const made = await syncedDraft(people.mo)
      id = made.id
      host = `${draftLabel(id)}.apps.test`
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
      const page = await call("GET", `/?~c=${key(people.mo)}`, { host })
      expect(page.status).toBe(200)
      expect(page.body).toMatch(/__desde\/bridge.*hello/s)
      const cookie = String(page.headers["set-cookie"]).split(";")[0] ?? ""
      expect((await call("GET", "/", { host, cookie })).status).toBe(200)
      await storage.setUserStatus(people.mo.id, "removed")
      expect((await call("GET", "/", { host, cookie })).status).toBe(404)
    })

    it("opens live reload only with a key and from its own page", async () => {
      const ws = { host, connection: "Upgrade", upgrade: "websocket", origin: `http://${host}` }
      const path = `/?~c=${key(people.mo)}`
      expect((await call("GET", path, ws)).status).toBe(101)
      expect((await call("GET", "/", ws)).status).toBe(404)
      expect((await call("GET", path, { ...ws, origin: "http://evil.test" })).status).toBe(403)
      at = null
      expect((await call("GET", path, ws)).status).toBe(503)
    })

    it("never passes the key on to the prototype", async () => {
      const ws = { host, connection: "Upgrade", upgrade: "websocket", origin: `http://${host}` }
      expect((await call("GET", `/hmr?token=a%20b&~c=${key(people.mo)}`, ws)).status).toBe(101)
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
      expect((await call("GET", `/?~c=${key(people.mo)}`, ws)).status).toBe(101)
      expect((await call("GET", "/", { ...ws, host: "desde.test" })).status).toBe(418)
      expect(seen).toEqual(["desde.test"])
    })

    it("says to reload when the key ran out, and only for a key that was real", async () => {
      const old = mintDraftKey({ secret: SECRET, draftId: id, userId: people.mo.id, now: Date.now() - DRAFT_KEY_TTL_MS - 1000 })
      const page = await call("GET", `/?~c=${old}`, { host })
      expect(page.status).toBe(401)
      expect(page.body).toContain("<h1>Reload needed</h1>")
      expect(page.body).toContain("open for 12 hours. Reload the project page.")
      expect((await call("GET", `/?~c=${old.slice(0, -2)}xx`, { host })).status).toBe(404)
      const ws = { host, connection: "Upgrade", upgrade: "websocket", origin: `http://${host}` }
      expect((await call("GET", `/?~c=${old}`, ws)).status).toBe(404)
    })

    it("says why a project can't run live", async () => {
      at = null
      log = `installing\n${UNSUPPORTED} It uses <b>nothing</b> we know.\n`
      const page = await call("GET", `/?~c=${key(people.mo)}`, { host, "sec-fetch-dest": "iframe" })
      expect(page.body).toContain("<h1>Not available</h1>")
      expect(page.body).toContain("This prototype can't run live yet. It uses &lt;b&gt;nothing&lt;/b&gt; we know.")
      expect(opened).toEqual([])
    })

    it("says that it waits when there is no memory left, and how long until it tries again", async () => {
      at = null
      const GB = 1024 ** 3
      refusal = new PrototypeProcessError({ state: "stopped" }, "busy", 5, { used: 7.6 * GB, budget: 8 * GB, inUseMs: 120_000 })
      const page = await call("GET", `/?~c=${key(people.mo)}`, { host, "sec-fetch-dest": "iframe" })
      expect(page.status).toBe(503)
      expect(page.body).toContain("or wait until one has been idle for 2 minutes. Then this one starts by itself.")
      expect(page.body).toContain("Retrying in 5 seconds")
      expect(page.headers["content-security-policy"]).toContain("script-src 'self' 'unsafe-inline'")
      // The page asks by itself, and that counts as a page that is open.
      const ask = { host, "sec-fetch-dest": "empty", [ASK_HEADER]: "1" }
      expect((await call("GET", `/?~c=${key(people.mo)}`, ask)).headers[PAGE_HEADER]).toBe("Waiting for memory")
      refusal = new Error("starting")
      const starting = await call("GET", `/?~c=${key(people.mo)}`, ask)
      // It asks every 2 seconds, and the page has a large picture in it.
      expect([starting.headers[PAGE_HEADER], starting.body]).toEqual(["Starting", ""])
      expect(opened).toEqual([id, id, id])
    })

    it("tells a page that waits when the prototype runs, without loading the prototype for it", async () => {
      const answer = await call("GET", `/?~c=${key(people.mo)}`, { host, [ASK_HEADER]: "1" })
      expect([answer.status, answer.body, answer.headers["cache-control"]]).toEqual([204, "", "no-store"])
    })

    it("needs no script where the server has a security policy of its own", async () => {
      await startServer({ VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test", VIEWER_PROTOTYPE_CSP: "script-src 'self'" })
      at = null
      const page = await call("GET", `/?~c=${key(people.mo)}`, { host, "sec-fetch-dest": "iframe" })
      expect(page.headers["content-security-policy"]).toBe("script-src 'self'")
      expect(page.body).toContain('http-equiv="refresh"')
      expect(page.body).not.toContain("<script")
    })

    it("starts for a page load, and not for a forgotten tab", async () => {
      at = null
      const path = `/?~c=${key(people.mo)}`
      expect((await call("GET", path, { host, "sec-fetch-dest": "empty" })).body).toBe("Paused")
      expect(opened).toEqual([])
      expect((await call("GET", path, { host, "sec-fetch-dest": "iframe" })).body).toContain("<h1>Starting</h1>")
      expect(opened).toEqual([id])
    })
  })

  it("asks a version that a page started whether its packages could be installed", async () => {
    const { id, sync } = await syncedDraft(people.mo)
    await counted(id, sync)
    launcher.open = async () => (at = { host: "127.0.0.1", port: 1, secret: "x" })
    launcher.update = async () => ({ shown: "a", shownAt: "2026-12-22T10:00:00Z", installing: false, restartedAt: null, failed: { commit: "b", log: "" } })
    const key = mintDraftKey({ secret: SECRET, draftId: id, userId: people.mo.id })
    await call("GET", `/?~c=${key}`, { host: `${draftLabel(id)}.apps.test`, "sec-fetch-dest": "iframe" })
    const headers = await session(people.mo)
    await waitFor(async () => {
      const { version } = JSON.parse((await call("GET", `/api/v1/drafts/${id}`, headers)).body) as { version: DraftView }
      expect(version.installFailed).toEqual({ showing: "2026-12-22T10:00:00Z" })
    })
  })

  describe("unpushed work is only for the person who made it", () => {
    const NOBODYS = "0123456789abcdef"
    let id: string
    let sync: (said?: string) => Promise<SyncOutcome>
    let repo: string
    let commit: string
    let admin: User
    const SAID = "Only its owner reads this."
    beforeEach(async () => {
      ;({ id, sync, repo } = await syncedDraft(people.mo))
      await counted(id, () => sync(SAID))
      commit = (await storage.getDraft(id))!.commitSha!
      const name = `admin-${project.slug}`
      admin = await upsertTestUser(storage, { provider: "github", providerUserId: name, email: `${name}@example.com`, displayName: "admin", avatarUrl: "", role: "admin" })
    })
    /** Every way into a version, as one person. */
    const waysIn = async (user: User, version: string, now?: number) => {
      const headers = await session(user)
      const host = `${draftLabel(version)}.apps.test`
      const page = `/?~c=${mintDraftKey({ secret: SECRET, draftId: version, userId: user.id, now })}`
      const answers = {
        details: await call("GET", `/api/v1/drafts/${version}`, headers),
        stream: await call("GET", `/api/v1/drafts/${version}/live`, headers),
        log: await call("GET", `/api/v1/drafts/${version}/log`, headers),
        "changed lines": await call("GET", `/api/v1/drafts/${version}/history/${commit}`, headers),
        address: await call("GET", page, { host, "sec-fetch-dest": "iframe" }),
        "live reload": await call("GET", page, { host, connection: "Upgrade", upgrade: "websocket", origin: `http://${host}` }),
      }
      return Object.fromEntries(Object.entries(answers).map(([way, { status, body }]) => [way, { status, body }]))
    }

    it("answers a teammate, a viewer and an admin as if it didn't exist, on every way in", async () => {
      at = { host: "127.0.0.1", port: 1, secret: "x" }
      for (const user of [people.ana, people.vic, admin]) {
        const got = await waysIn(user, id)
        expect(Object.values(got).map(({ status }) => status), user.displayName).toEqual([404, 404, 404, 404, 404, 404])
        expect(got, user.displayName).toEqual(await waysIn(user, NOBODYS))
      }
    })

    it("gives what Claude said and the changed lines to nobody else, whatever they ask with", async () => {
      const paths = [
        ...[`drafts/${id}`, `drafts/${id}/history/${commit}`, `projects/${project.id}`],
        ...[`projects/${project.id}/history`, `projects/${project.id}/history?branch=feature-x`],
        ...[`projects/${project.id}/latest`, `projects/${project.id}/branches/feature-x`, "projects"],
      ].map((path) => `/api/v1/${path}`)
      await storage.updateProject(project.id, { access: "public-link" })
      const ways: Record<string, Record<string, string>> = {
        nobody: {},
        teammate: await session(people.ana),
        viewer: await session(people.vic),
        admin: await session(admin),
        "teammate's sync token": await token(people.ana),
        "teammate's other token": await token(people.ana, ["read", "write"]),
        "the owner's sync token": await token(people.mo),
      }
      for (const [who, headers] of Object.entries(ways)) {
        for (const path of paths) {
          const got = await call("GET", path, headers)
          expect(got.body, `${who} ${path}`).not.toContain(SAID)
          if (path.includes("/drafts/")) expect(got.status, `${who} ${path}`).not.toBe(200)
        }
      }
      // Another person's version of the same branch doesn't lead to it either.
      const anas = await syncedDraft(people.ana)
      await counted(anas.id, anas.sync)
      expect((await call("GET", `/api/v1/drafts/${anas.id}/history/${commit}`, ways.teammate)).status).toBe(404)
    })

    it("answers a teammate's old page key the same way, instead of saying to reload", async () => {
      const got = await waysIn(people.ana, id, Date.now() - DRAFT_KEY_TTL_MS - 1000)
      expect(got.address).toEqual({ status: 404, body: "Prototype not found" })
    })

    it("lists and streams to each person only their own versions", async () => {
      const anas = await syncedDraft(people.ana)
      await counted(anas.id, anas.sync)
      const listed = async (user: User) => {
        const { events, close } = await follow(user, `/projects/${project.id}/live/branches`)
        return { ids: () => events<{ versions: { id: string }[] }>().map(({ versions: all }) => all.map((v) => v.id)), close }
      }
      const [mo, ana, asAdmin] = [await listed(people.mo), await listed(people.ana), await listed(admin)]
      expect(mo.ids()).toEqual([[id]])
      expect(ana.ids()).toEqual([[anas.id]])
      expect(asAdmin.ids()).toEqual([[]])
      await writeFile(join(repo, "b.txt"), "new")
      await counted(id, sync)
      await waitFor(() => expect(mo.ids().length).toBeGreaterThan(1))
      expect(ana.ids()).toEqual([[anas.id]])
      expect(asAdmin.ids()).toEqual([[]])
    })

    it("still opens for an owner who may only view now, who can no longer sync it", async () => {
      await storage.updateUserRole(people.mo.id, "viewer")
      const { status, body } = await call("GET", `/api/v1/drafts/${id}`, await session(people.mo))
      expect(status).toBe(200)
      expect(JSON.parse(body).version.id).toBe(id)
      expect((await call("GET", `/api/v1/drafts/${id}/log`, await session(people.mo))).status).toBe(200)
      await writeFile(join(repo, "b.txt"), "new")
      expect((await sync()).state).not.toBe("synced")
    })

    it("closes the local port that Safari uses when its owner is removed", async () => {
      await startServer({ VIEWER_PUBLIC_URL: "http://localhost:3100", PORT: "3100" })
      const ask = async (user: User) => {
        const { cookie } = await session(user)
        return call("GET", `/api/v1/drafts/${id}`, { cookie, host: "127.0.0.1:3100", [SHELL_ORIGIN_HEADER]: "http://localhost:3100" })
      }
      const { mode, origin } = (JSON.parse((await ask(people.mo)).body) as { origin: { mode: string; origin: string } }).origin
      expect(mode).toBe("loopback")
      const answers = () => fetch(origin).then(() => true, () => false)
      expect(await answers()).toBe(true)
      const byAdmin = { ...(await session(admin)), host: "localhost:3100", origin: "http://localhost:3100" }
      expect((await call("DELETE", `/api/v1/users/${people.mo.id}`, byAdmin)).status).toBe(204)
      expect(await answers()).toBe(false)
      expect((await ask(people.mo)).status).toBe(404)
      expect(await answers()).toBe(false)
    })

    it("opens for nobody once its owner was removed, and is kept", async () => {
      await storage.setUserStatus(people.mo.id, "removed")
      for (const user of [people.mo, admin]) {
        expect(Object.values(await waysIn(user, id)).every(({ status }) => status === 404 || status === 401), user.displayName).toBe(true)
      }
      expect(await storage.getDraft(id)).toMatchObject({ uncommittedFiles: 1 })
    })
  })

  describe("what a sync starts", () => {
    let id: string
    let repo: string
    let sync: () => Promise<SyncOutcome>
    let edits = 0
    /** One more change, synced. */
    const turn = async () => {
      await writeFile(join(repo, "a.txt"), `turn ${edits++}`)
      await counted(id, sync)
    }
    beforeEach(async () => void ({ id, repo, sync } = await syncedDraft(people.mo)))

    it("starts nothing while nobody has the version open", async () => {
      await turn()
      expect(opened).toEqual([])
    })

    it("starts nothing for a page that was closed, or that shows another version", async () => {
      const other = await call("POST", "/api/v1/plugin/drafts", await token(people.mo), { projectId: project.id, branch: "other" })
      await openPage((JSON.parse(other.body) as { id: string }).id)
      const page = await openPage(id)
      page.close()
      await new Promise((done) => setTimeout(done, 100))
      await turn()
      expect(opened).toEqual([])
    })

    it("doesn't count a page that closed before it was connected", async () => {
      let answer = (): void => undefined
      const held = new Promise<void>((done) => (answer = done))
      const real = storage.getDraft.bind(storage)
      const slow = vi.spyOn(storage, "getDraft").mockImplementationOnce(async (version) => {
        await held
        return real(version)
      })
      const headers = { host: "desde.test", ...(await session(people.mo)) }
      const req = request({ host: "127.0.0.1", port, path: `/api/v1/drafts/${id}/live`, headers })
      req.on("error", () => undefined)
      req.end()
      await waitFor(() => expect(slow).toHaveBeenCalled())
      req.destroy()
      await new Promise((done) => setTimeout(done, 100))
      answer()
      slow.mockRestore()
      await new Promise((done) => setTimeout(done, 50))
      await turn()
      expect(opened).toEqual([])
    })

    it("starts a paused version while its owner has it open, also when one of two pages was closed", async () => {
      const first = await openPage(id)
      await openPage(id)
      first.close()
      await new Promise((done) => setTimeout(done, 100))
      await turn()
      expect(opened).toEqual([id])
    })

    it("lets go of the memory once the last of its pages is closed, and takes it back when one opens", async () => {
      const said = () => vi.mocked(launcher.setPageOpen).mock.calls
      const first = await openPage(id)
      const second = await openPage(id)
      first.close()
      await new Promise((done) => setTimeout(done, 100))
      expect(said()).toEqual([[id, true], [id, true]])
      second.close()
      await waitFor(() => expect(said().slice(2)).toEqual([[id, false]]))
      await openPage(id)
      expect(said().slice(3)).toEqual([[id, true]])
    })

    it.each([
      ["running", { state: "running", port: 1, since: "", generation: 1 }],
      ["starting", { state: "starting", generation: 1 }],
    ] as const)("updates one that is %s with no page open", async (_state, status) => {
      launcher.status = () => status as ReturnType<RunnerLauncher["status"]>
      launcher.open = async () => ({ host: "127.0.0.1", port: 1, secret: "x" })
      await turn()
      await waitFor(() => expect(launcher.update).toHaveBeenCalledWith(id))
    })

    it("starts one when a page comes back after a sync that it missed, and only then", async () => {
      await turn()
      const page = await openPage(id)
      await waitFor(() => expect(opened).toEqual([id]))
      // A page that was only disconnected starts nothing: nothing new arrived.
      page.close()
      await openPage(id)
      await new Promise((done) => setTimeout(done, 50))
      expect(opened).toEqual([id])
    })
  })

  describe("an open page after the server restarts", () => {
    const ENV = { VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test" }
    const settled = () => new Promise((done) => setTimeout(done, 50))
    let id: string
    beforeEach(async () => {
      id = (await syncedDraft(people.mo)).id
      at = { host: "127.0.0.1", port: 1, secret: "x" }
    })

    it("starts its prototype again by itself, once", async () => {
      const page = await openPage(id)
      await startServer(ENV)
      at = null
      const back = await openPage(id, people.mo, page.mark())
      await waitFor(() => expect(opened).toEqual([id]))
      await openPage(id, people.mo, back.mark())
      await settled()
      expect(opened).toEqual([id])
    })

    it("starts one that was waiting for memory", async () => {
      at = null
      launcher.waitingForMemory = () => true
      const page = await openPage(id)
      await startServer(ENV)
      await openPage(id, people.mo, page.mark())
      await waitFor(() => expect(opened).toEqual([id]))
    })

    it("leaves one paused that was paused before", async () => {
      at = null
      const page = await openPage(id)
      await startServer(ENV)
      await openPage(id, people.mo, page.mark())
      await settled()
      expect(opened).toEqual([])
    })

    it("leaves one paused that this server paused while the page was away", async () => {
      const page = await openPage(id)
      at = null
      await openPage(id, people.mo, page.mark())
      await settled()
      expect(opened).toEqual([])
    })

    it("says why it is paused", async () => {
      at = null
      launcher.pausedFor = () => "memory"
      const { version } = JSON.parse((await call("GET", `/api/v1/drafts/${id}`, await session(people.mo))).body)
      expect(version).toMatchObject({ process: { state: "stopped" }, pausedFor: "memory" })
    })

    it("doesn't take the server's own stop for a pause", async () => {
      const page = await openPage(id)
      const before = page.mark()
      stopping.abort()
      at = null
      bus.emitBuilds(project.id)
      await settled()
      expect(page.mark()).toEqual(before)
      expect(page.events()).toHaveLength(1)
    })
  })

  describe("who else is working on a branch", () => {
    interface Checkout { id: string; auth: { authorization: string }; sync: () => Promise<SyncOutcome> }
    /** What the local computer says after a sync, and who else the server names. */
    const says = async (one: Checkout, left?: Checkout): Promise<string[]> => {
      const got = await call("PUT", `/api/v1/plugin/drafts/${one.id}/checkout`, one.auth, { left: left?.id ?? null })
      expect(got.status).toBe(200)
      return (JSON.parse(got.body) as { others: { name: string }[] }).others.map((other) => other.name)
    }
    /** A sync that has to work, counted by the server. Git answers before that. */
    const synced = async (one: Checkout, left?: Checkout): Promise<string[]> => {
      const outcome = await one.sync()
      if (outcome.state !== "synced") throw new Error(`Expected a sync, got ${outcome.state}`)
      await waitFor(async () => expect((await storage.getDraft(one.id))?.commitSha).toBe(outcome.commit))
      return says(one, left)
    }
    /** The same checkout after `git switch -c`. */
    const onNewBranch = async (user: User, one: Checkout & { repo: string }, branch: string): Promise<Checkout & { repo: string }> => {
      await git(one.repo, ["switch", "-qc", branch])
      const made = await call("POST", "/api/v1/plugin/drafts", one.auth, { projectId: project.id, branch })
      const version = JSON.parse(made.body) as { id: string; ref: string }
      expect(version.ref).toContain(user.id)
      return { ...one, id: version.id, sync: syncer(one.repo, version, one.auth) }
    }

    it("takes both people's work, keeps both versions, and tells each about the other", async () => {
      const mo = await syncedDraft(people.mo)
      const ana = await syncedDraft(people.ana)
      expect(await synced(mo)).toEqual([])
      expect(await synced(ana)).toEqual(["mo"])
      expect(await synced(mo)).toEqual(["ana"])
      const kept = await storage.listDrafts(project.id)
      expect(kept.map((v) => [v.userId, v.uncommittedFiles]).sort()).toEqual([[people.ana.id, 1], [people.mo.id, 1]].sort())
    })

    it("says which version it is and when it last changed", async () => {
      const mo = await syncedDraft(people.mo)
      const ana = await syncedDraft(people.ana)
      await synced(mo)
      const { updatedAt } = (await storage.getDraft(mo.id))!
      const got = await call("PUT", `/api/v1/plugin/drafts/${ana.id}/checkout`, ana.auth, { left: null })
      expect(JSON.parse(got.body)).toMatchObject({ others: [{ version: mo.id, name: "mo", changedAt: updatedAt }] })
    })

    it("stops when that person moves to another branch, also with unpushed commits left behind", async () => {
      const mo = await syncedDraft(people.mo)
      const ana = await syncedDraft(people.ana)
      await git(mo.repo, ["commit", "-qam", "not pushed"])
      await synced(mo)
      expect(await synced(ana)).toEqual(["mo"])
      const moved = await onNewBranch(people.mo, mo, "mos-own")
      await synced(moved, mo)
      expect((await storage.getDraft(mo.id))?.unpushedCommits).toBeGreaterThan(0)
      expect(await says(ana)).toEqual([])
      // Back again, with a change.
      await git(mo.repo, ["switch", "-q", "feature-x"])
      await writeFile(join(mo.repo, "a.txt"), "again")
      await synced(mo, moved)
      expect(await says(ana)).toEqual(["mo"])
    })

    it("gives the local computer the branch's one link and the project's name", async () => {
      const mo = await syncedDraft(people.mo)
      await call("PUT", `/api/v1/plugin/drafts/${mo.id}/branch`, mo.auth, { branch: "feat/new card" })
      const got = await call("PUT", `/api/v1/plugin/drafts/${mo.id}/checkout`, mo.auth, { left: null })
      expect(JSON.parse(got.body)).toEqual({ others: [], link: `/projects/${project.slug}/feat/new%20card`, project: "Demo" })
    })

    describe("the prototype's own address, which a check asks for", () => {
      const ask = async (host = "desde.test", env?: Record<string, string>) => {
        const mo = await syncedDraft(people.mo)
        if (env) await startServer(env)
        const got = await call("PUT", `/api/v1/plugin/drafts/${mo.id}/checkout`, { ...mo.auth, host }, { left: null, prototype: true })
        return { id: mo.id, prototype: (JSON.parse(got.body) as { prototype: { canShow: boolean; address: string | null } }).prototype }
      }

      it("comes without the key that opens it", async () => {
        const { id, prototype } = await ask()
        expect(prototype).toEqual({ canShow: true, address: `http://${draftLabel(id)}.apps.test` })
      })

      it("is a local port on a computer where each prototype has one", async () => {
        const env = { VIEWER_PUBLIC_URL: "http://localhost:3100", PORT: "3100" }
        expect((await ask("localhost:3100", env)).prototype).toEqual({ canShow: true, address: expect.stringMatching(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/) })
      })

      it("says when this server can't show unpushed work", async () => {
        const env = { VIEWER_PUBLIC_URL: "http://desde.test" }
        expect((await ask("desde.test", env)).prototype).toEqual({ canShow: false, address: null })
      })
    })

    describe("an open page hears where the local computer is", () => {
      type Local = { page: string; isCheckedOut: boolean; on: string; changed: { branch: string; at: number } | null; since: string }
      const page = async (user: User, branch?: string) => {
        const { events, named } = await follow(user, `${linkAddress(project.id, branch)}/live`)
        return {
          local: () => events<{ isCheckedOut?: boolean } & Local>().filter((e) => typeof e.isCheckedOut === "boolean").at(-1),
          times: () => named("local"),
        }
      }
      const settled = () => new Promise((done) => setTimeout(done, 250))
      /** Two syncs in one millisecond have no order. */
      const laterThanNow = () => new Promise((done) => setTimeout(done, 5))

      it("on the version's own page, on the project's page, and nobody else's", async () => {
        const mo = await syncedDraft(people.mo)
        await synced(mo)
        const own = await openPage(mo.id)
        const onOwn = () => own.events<{ local?: Local }>().at(-1)?.local
        const main = await page(people.mo)
        const anas = await page(people.ana)
        expect(onOwn()).toMatchObject({ page: "feature-x", isCheckedOut: true, on: "feature-x" })
        await waitFor(() => expect(main.local()).toMatchObject({ page: "main", isCheckedOut: false, on: "feature-x" }))
        const moved = await onNewBranch(people.mo, mo, "feature-y")
        await synced(moved, mo)
        await waitFor(() => expect(onOwn()).toMatchObject({ page: "feature-x", isCheckedOut: false, on: "feature-y" }))
        await waitFor(() => expect(main.local()).toMatchObject({ page: "main", isCheckedOut: false, on: "feature-y" }))
        await settled()
        expect(anas.times()).toBe(0)
      })

      it("also on the pushed main, when the local computer leaves main", async () => {
        const mo = await syncedDraft(people.mo)
        await git(mo.repo, ["branch", "-m", "main"])
        await call("PUT", `/api/v1/plugin/drafts/${mo.id}/branch`, mo.auth, { branch: "main" })
        await synced(mo)
        const main = await page(people.mo)
        await waitFor(() => expect(main.local()).toMatchObject({ page: "main", isCheckedOut: true, on: "main" }))
        await synced(await onNewBranch(people.mo, mo, "feature-y"), mo)
        await waitFor(() => expect(main.local()).toMatchObject({ page: "main", isCheckedOut: false, on: "feature-y" }))
      })

      it("that both branches are checked out, with two worktrees", async () => {
        const mo = await syncedDraft(people.mo)
        await synced(mo)
        const own = await openPage(mo.id)
        // A second worktree left nothing.
        await synced(await onNewBranch(people.mo, mo, "feature-y"))
        const onOwn = () => own.events<{ local?: Local }>().at(-1)?.local
        await waitFor(() => expect(onOwn()).toMatchObject({ page: "feature-x", isCheckedOut: true, on: "feature-y" }))
      })

      it("the branch that was synced last, also when nothing changed there", async () => {
        const mo = await syncedDraft(people.mo)
        await synced(mo)
        const second = await onNewBranch(people.mo, mo, "feature-y")
        await synced(second)
        const main = await page(people.mo)
        await waitFor(() => expect(main.local()?.on).toBe("feature-y"))
        await says(mo)
        await waitFor(() => expect(main.local()?.on).toBe("feature-x"))
      })

      it("where the last change was, and not where a turn changed nothing", async () => {
        const mo = await syncedDraft(people.mo)
        await synced(mo)
        const main = await page(people.mo)
        await waitFor(() => expect(main.local()?.changed?.branch).toBe("feature-x"))
        const first = main.local()!.changed!.at

        // A second worktree. Its first sync brings the change it was made with.
        const second = await onNewBranch(people.mo, mo, "feature-y")
        await writeFile(join(second.repo, "a.txt"), "on feature-y")
        await synced(second)
        await waitFor(() => expect(main.local()?.changed?.branch).toBe("feature-y"))
        const { at } = main.local()!.changed!
        expect(at).toBeGreaterThan(first)

        // A turn over there that changes nothing, and one that only says something.
        await laterThanNow()
        await says(mo)
        await waitFor(() => expect(main.local()?.on).toBe("feature-x"))
        expect(main.local()?.changed).toEqual({ branch: "feature-y", at })
      })

      it("a change that the server counts only after the local computer has said it is done", async () => {
        const mo = await syncedDraft(people.mo)
        await synced(mo)
        const main = await page(people.mo)
        const second = await onNewBranch(people.mo, mo, "feature-y")
        // The usual order: git answers first.
        const counted = versions.onPushed
        let count = (): void => undefined
        const waiting = new Promise<void>((done) => (count = done))
        versions.onPushed = async (id) => (await waiting, counted(id))
        await writeFile(join(second.repo, "a.txt"), "on feature-y")
        await second.sync()
        await says(second)
        await waitFor(() => expect(main.local()?.on).toBe("feature-y"))
        expect(main.local()?.changed?.branch).toBe("feature-x")
        count()
        await waitFor(() => expect(main.local()?.changed?.branch).toBe("feature-y"))
        const { at } = main.local()!.changed!
        await says(second)
        await settled()
        expect(main.local()?.changed?.at).toBe(at)
      })

      it("a switch of branches as a change, also when no file is different", async () => {
        const mo = await syncedDraft(people.mo)
        await synced(mo)
        const other = await onNewBranch(people.mo, mo, "feature-y")
        await synced(other, mo)
        const main = await page(people.mo)
        await waitFor(() => expect(main.local()?.changed?.branch).toBe("feature-y"))
        const { at } = main.local()!.changed!
        await laterThanNow()
        await says(mo, other)
        await waitFor(() => expect(main.local()?.changed?.branch).toBe("feature-x"))
        expect(main.local()!.changed!.at).toBeGreaterThan(at)
      })

      it("nothing about a change from before the server started", async () => {
        const mo = await syncedDraft(people.mo)
        await synced(mo)
        const before = await page(people.mo)
        await waitFor(() => expect(before.local()?.changed?.branch).toBe("feature-x"))
        await startServer({ VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test" })
        const after = await page(people.mo)
        await waitFor(() => expect(after.local()).toMatchObject({ on: "feature-x", changed: null }))
        expect(after.local()!.since).not.toBe(before.local()!.since)
      })

      it("nothing for a person who never synced this project, or where unpushed work can't be shown", async () => {
        const mo = await syncedDraft(people.mo)
        const never = await page(people.ana)
        await synced(mo)
        await settled()
        expect(never.times()).toBe(0)
        await startServer({ VIEWER_PUBLIC_URL: "http://desde.test" })
        const shared = await page(people.mo)
        await settled()
        expect(shared.times()).toBe(0)
      })
    })

    it("lets nobody say that somebody else has moved", async () => {
      const mo = await syncedDraft(people.mo)
      const ana = await syncedDraft(people.ana)
      await synced(mo)
      expect(await says(ana, mo)).toEqual(["mo"])
      expect((await call("PUT", `/api/v1/plugin/drafts/${mo.id}/checkout`, ana.auth, { left: null })).status).toBe(404)
      expect((await call("PUT", `/api/v1/plugin/drafts/${ana.id}/checkout`, ana.auth, { left: 7 })).status).toBe(400)
    })

    it("stops when the work is on GitHub, also when it was committed after the last sync", async () => {
      onGithub = await mkdtemp(join(tmpdir(), "desde-github-"))
      await git(onGithub, ["init", "-q", "--bare"])
      await startServer({ VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test" })
      const mo = await syncedDraft(people.mo)
      const ana = await syncedDraft(people.ana)
      await synced(mo)
      expect(await synced(ana)).toEqual(["mo"])
      await git(mo.repo, ["commit", "-qam", "two"])
      await git(mo.repo, ["push", "-q", onGithub, "feature-x"])
      // As when GitHub reports a push.
      await versions.refresh(project, true)
      expect(await says(ana)).toEqual([])
    })

    it.each([
      ["was removed", () => storage.setUserStatus(people.mo.id, "removed")],
      ["may only view", () => storage.updateUserRole(people.mo.id, "viewer")],
    ])("doesn't name a person who %s, and keeps their version", async (_what, change) => {
      const mo = await syncedDraft(people.mo)
      const ana = await syncedDraft(people.ana)
      await synced(mo)
      expect(await synced(ana)).toEqual(["mo"])
      await change()
      expect(await says(ana)).toEqual([])
      expect(await storage.getDraft(mo.id)).toMatchObject({ id: mo.id, uncommittedFiles: 1 })
    })

    it("doesn't name the person's own second local computer", async () => {
      const mo = await syncedDraft(people.mo)
      await synced(mo)
      const second = await syncedDraft(people.mo)
      expect(second.id).toBe(mo.id)
      expect(await says(second)).toEqual([])
    })
  })

  describe("with no message from GitHub", () => {
    let queue: { startFromPush: ReturnType<typeof vi.fn>; pendingCommits: () => Map<string, string | null>; removeBranch: ReturnType<typeof vi.fn> }
    let local: string
    const pushTo = async (branch: string) => {
      await git(local, ["commit", "-q", "--allow-empty", "-m", branch])
      await git(local, ["push", "-q", String(onGithub), `HEAD:refs/heads/${branch}`])
      return git(local, ["rev-parse", "HEAD"])
    }
    beforeEach(async () => {
      const github = await mkdtemp(join(tmpdir(), "desde-github-"))
      await git(github, ["init", "-q", "--bare"])
      onGithub = github
      local = await mkdtemp(join(tmpdir(), "desde-local-"))
      await git(local, ["init", "-q", "-b", "main"])
      queue = {
        startFromPush: vi.fn(async (id: string, push: { branch: string; commitSha: string }) => {
          await storage.setBranchPush(id, push.branch, push.commitSha)
          return "started"
        }),
        pendingCommits: () => new Map(),
        removeBranch: vi.fn(async () => true),
      }
      buildQueue = queue as never
      await startServer({ VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test" })
    })
    const built = () => queue.startFromPush.mock.calls.map(([, push]) => [push.branch, push.commitSha])

    it("builds what was pushed, once, and looks at most once a minute", async () => {
      const main = await pushTo("main")
      await pushTo("old")
      await Promise.all([versions.refresh(project), versions.refresh(project)])
      expect(built()).toEqual([["main", main]])
      const old = await pushTo("old")
      await versions.refresh(project)
      expect(built()).toEqual([["main", main]])
      await versions.refresh(project, true)
      await versions.refresh(project, true)
      expect(built()).toEqual([["main", main], ["old", old]])
    })
  })

  describe("a branch's link", () => {
    /** Pushes that wait for a build, by branch. */
    let waits: Set<string>
    let mo: Awaited<ReturnType<typeof syncedDraft>>
    beforeEach(async () => {
      waits = new Set()
      onGithub = await mkdtemp(join(tmpdir(), "desde-github-"))
      await git(onGithub, ["init", "-q", "--bare"])
      buildQueue = {
        isWaiting: (_id: string, branch: string) => waits.has(branch),
        pendingCommits: () => new Map(),
        removeBranch: async (id: string, branch: string) => {
          await storage.removeProjectBranch(id, branch)
          bus.emitBuilds(id)
          return true
        },
        // What the tests call "building": nobody finishes it for them.
        startFromPush: async (id: string, push: { branch: string; commitSha: string }) => {
          await storage.createBuild({ projectId: id, branch: push.branch, commitSha: push.commitSha })
          await storage.setBranchPush(id, push.branch, push.commitSha)
          bus.emitBuilds(id)
          return "started"
        },
      } as unknown as BuildQueue
      await startServer({ VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test" })
      mo = await syncedDraft(people.mo)
      // The branches of a repo are noted when it is connected. Only later pushes are built.
      await versions.refresh(project, true)
    })
    const push = async (repo = mo.repo, branch = "feature-x") => {
      await git(repo, ["push", "-q", String(onGithub), `HEAD:refs/heads/${branch}`])
      await versions.refresh(project, true)
    }
    const commit = (repo = mo.repo) => git(repo, ["commit", "-qam", "more"])
    const finish = async (status: "deployed" | "failed" = "deployed", branch = "feature-x") => {
      const made = (await storage.listBuilds(project.id)).find((d) => d.branch === branch && d.status === "building")
      if (!made) throw new Error(`Nothing is building on ${branch}`)
      await storage.updateBuild(made.id, { status })
      if (status === "deployed") await storage.activateBuild(project.id, made.id)
      bus.emitBuilds(project.id)
      return made.id
    }
    const ask = async (user: User | null, branch: string | null = "feature-x") =>
      call("GET", `/api/v1${linkAddress(project.id, branch ?? undefined)}`, user ? await session(user) : {})
    const shows = async (user: User | null, branch?: string | null) => {
      const { status, body } = await ask(user, branch)
      return status === 200 ? JSON.parse(body) : status
    }
    const version = () => ({ kind: "draft", id: mo.id })
    const build = (buildId: string) => ({ kind: "build", slug: expect.stringMatching(/^br-[a-z0-9]{16}$/), buildId, origin: expect.objectContaining({ buildId }) })
    const firstBuild = (state: string) => ({ kind: "first-build", state })
    const notBuilt = (builtBy: BuiltBy) => ({ ...firstBuild("none"), builtBy })

    it("shows its owner their work from the first sync on, and nobody else that the branch exists", async () => {
      await counted(mo.id, mo.sync)
      expect(await shows(people.mo)).toEqual(version())
      const name = `admin-${project.slug}`
      const admin = await upsertTestUser(storage, { provider: "github", providerUserId: name, email: `${name}@example.com`, displayName: "admin", avatarUrl: "", role: "admin" })
      for (const user of [people.ana, people.vic, admin]) {
        expect((await ask(user)).status).toBe(404)
        expect((await ask(user)).body).toBe((await ask(user, "never-there")).body)
      }
    })

    it("goes from the owner's work to the build of it, without the change going missing in between", async () => {
      await counted(mo.id, mo.sync)
      await commit()
      await push()
      await counted(mo.id, mo.sync)
      expect((await storage.getDraft(mo.id))).toMatchObject({ uncommittedFiles: 0, unpushedCommits: 0 })
      expect(await shows(people.mo)).toEqual(version())
      expect(await shows(people.ana)).toEqual(firstBuild("building"))
      const first = await finish()
      for (const user of [people.mo, people.ana]) expect(await shows(user)).toEqual(build(first))

      await writeFile(join(mo.repo, "a.txt"), "three")
      await counted(mo.id, mo.sync)
      expect(await shows(people.mo)).toEqual(version())
      expect(await shows(people.ana)).toEqual(build(first))
      // Committed and pushed in one go: the local computer has not synced since.
      await commit()
      await push()
      expect(await shows(people.mo)).toEqual(version())
      expect(await shows(people.ana)).toEqual(build(first))
      const second = await finish()
      for (const user of [people.mo, people.ana]) expect(await shows(user)).toEqual(build(second))
    })

    it("stays on the last build while somebody else's push is built", async () => {
      await counted(mo.id, mo.sync)
      await commit()
      await push()
      await counted(mo.id, mo.sync)
      const first = await finish()
      const ana = await mkdtemp(join(tmpdir(), "desde-local-"))
      await git(ana, ["clone", "-q", "-b", "feature-x", String(onGithub), "."])
      await writeFile(join(ana, "a.txt"), "ana")
      await commit(ana)
      await push(ana)
      expect(await shows(people.mo)).toEqual(build(first))
    })

    it("shows the last build again when the build of the owner's push failed", async () => {
      await counted(mo.id, mo.sync)
      await commit()
      await push()
      await counted(mo.id, mo.sync)
      await finish("failed")
      for (const user of [people.mo, people.ana]) expect(await shows(user)).toEqual(firstBuild("failed"))
    })

    it("says that a pushed branch waits for its build, or gets one at its next push", async () => {
      await storage.addProjectBranch(project.id, "old")
      expect(await shows(people.ana, "old")).toEqual(notBuilt("opening"))
      waits.add("old")
      expect(await shows(people.ana, "old")).toEqual(firstBuild("waiting"))
    })

    it("still opens for its owner after they took their changes back", async () => {
      await counted(mo.id, mo.sync)
      await git(mo.repo, ["push", "-q", String(onGithub), "HEAD:refs/heads/main"])
      await writeFile(join(mo.repo, "a.txt"), "one")
      await versions.refresh(project, true)
      await counted(mo.id, mo.sync)
      expect(await storage.getDraft(mo.id)).toMatchObject({ uncommittedFiles: 0, unpushedCommits: 0 })
      expect(await shows(people.mo)).toEqual(version())
      expect(await shows(people.ana)).toBe(404)
    })

    it("shows the work that was synced last, when a branch got the name of an older one", async () => {
      await counted(mo.id, mo.sync)
      const checkout = (id: string, left: string | null) =>
        call("PUT", `/api/v1/plugin/drafts/${id}/checkout`, mo.auth, { left })
      await checkout(mo.id, null)
      // A newer branch with work of its own, which is deleted on the local computer. Then feature-x gets its name.
      await git(mo.repo, ["switch", "-qc", "card"])
      const card = JSON.parse((await call("POST", "/api/v1/plugin/drafts", mo.auth, { projectId: project.id, branch: "card" })).body) as { id: string; ref: string }
      await writeFile(join(mo.repo, "a.txt"), "card")
      minutesLater = 1
      await counted(card.id, syncer(mo.repo, card, mo.auth))
      await checkout(card.id, mo.id)
      expect(await shows(people.mo, "card")).toEqual({ kind: "draft", id: card.id })
      minutesLater = 2
      await call("PUT", `/api/v1/plugin/drafts/${mo.id}/branch`, mo.auth, { branch: "card" })
      await checkout(mo.id, card.id)
      expect(await shows(people.mo, "card")).toEqual(version())
      expect((await versions.list(project.id, people.mo.id)).map((v) => [v.branch, v.id])).toEqual([["card", mo.id]])
      // A second clone of the repo joins the same work.
      const again = await call("POST", "/api/v1/plugin/drafts", mo.auth, { projectId: project.id, branch: "card" })
      expect(JSON.parse(again.body)).toMatchObject({ id: mo.id })
    })

    it("works for main too, and the project's own link always shows the last push", async () => {
      const main = await storage.createBuild({ projectId: project.id, branch: "main" })
      expect(await shows(people.ana, null)).toEqual(firstBuild("building"))
      expect(await shows(people.ana, "main")).toEqual(firstBuild("building"))
      await finish("deployed", "main")
      await storage.updateDraft(mo.id, { branch: "main", uncommittedFiles: 1 })
      expect(await shows(people.mo, "main")).toEqual(version())
      const live = { kind: "build", slug: project.slug, buildId: main.id, origin: expect.objectContaining({ buildId: main.id }) }
      expect(await shows(people.mo, null)).toEqual(live)
      expect(await shows(people.ana, "main")).toEqual(live)
    })

    it("opens every pushed branch for a person with only the public link, and nobody's unpushed work", async () => {
      await storage.updateProject(project.id, { access: "public-link" })
      await storage.createBuild({ projectId: project.id, branch: "main" })
      await storage.addProjectBranch(project.id, "pushed")
      expect(await shows(null, null)).toEqual(firstBuild("building"))
      expect(await shows(null, "main")).toEqual(firstBuild("building"))
      expect(await shows(people.ana, "pushed")).toEqual(notBuilt("opening"))
      expect(await shows(null, "pushed")).toEqual(notBuilt("sign-in"))
      await counted(mo.id, mo.sync)
      expect(await shows(null)).toBe(404)
      expect((await ask(null)).body).toBe((await ask(null, "never-there")).body)
    })

    it("lists the pushed branches for a person with only the public link, without anything about unpushed work", async () => {
      await counted(mo.id, mo.sync)
      // As on GitHub: the server looks there, forgets a branch that is gone, and builds a commit without a build.
      await git(mo.repo, ["push", "-q", String(onGithub), "HEAD:refs/heads/pushed"])
      const commitSha = (await git(mo.repo, ["rev-parse", "HEAD"])).trim()
      await storage.createBuild({ projectId: project.id, branch: "pushed", commitSha })
      await storage.addProjectBranch(project.id, "pushed")
      const path = `/projects/${project.id}/live/branches`
      expect((await call("GET", `/api/v1${path}`)).status).toBe(404)
      await storage.updateProject(project.id, { access: "public-link" })
      const { events, ended } = await follow(null, path)
      const visible = {
        versions: [],
        unavailable: null,
        main: { branch: "main", state: "none", pushedAt: null },
        branches: [{ branch: "pushed", state: "building", pushedAt: expect.any(String) }],
      }
      expect(events()).toEqual([visible])
      await startServer({ VIEWER_PUBLIC_URL: "http://desde.test" })
      expect((await follow(null, path)).events()).toEqual([visible])
      await storage.updateProject(project.id, { access: "all-members" })
      bus.emitBuilds(project.id)
      await waitFor(() => expect(ended()).toBe(true))
    })

    it("has no branches in an uploaded project", async () => {
      const uploaded = await storage.createProject({ slug: `up-${project.slug}`, name: "Up", access: "all-members" })
      const get = async (branch?: string) => (await call("GET", `/api/v1${linkAddress(uploaded.id, branch)}`, await session(people.mo)))
      expect(JSON.parse((await get()).body)).toEqual(notBuilt("push"))
      expect((await get("main")).status).toBe(404)
    })

    it("looks at GitHub before it says that a branch isn't there", async () => {
      await git(mo.repo, ["push", "-q", String(onGithub), "HEAD:refs/heads/just-pushed"])
      expect(await shows(people.ana, "just-pushed")).toBe(404)
      minutesLater = 1
      expect(await shows(people.ana, "just-pushed")).toEqual(firstBuild("building"))
    })

    it("shows the last build where one address is shared, and says why the owner's work can't run", async () => {
      await counted(mo.id, mo.sync)
      onGithub = String(onGithub)
      await startServer({ VIEWER_PUBLIC_URL: "http://desde.test" })
      expect(await shows(people.mo)).toEqual({ kind: "no-address" })
      expect(await shows(people.ana)).toBe(404)
      const made = await storage.createBuild({ projectId: project.id, branch: "feature-x" })
      await storage.updateBuild(made.id, { status: "deployed" })
      await storage.activateBuild(project.id, made.id)
      expect(await shows(people.mo)).toEqual(build(made.id))
    })

    it("lists the pushed branches beside the owner's work, and tells an open menu about a new one", async () => {
      await counted(mo.id, mo.sync)
      await storage.recordStartingBranches(project.id, [{ branch: "from-before", sha: "a".repeat(40) }])
      const menu = async (user: User) => {
        const { events } = await follow(user, `/projects/${project.id}/live/branches`)
        return () => events<DraftList>().at(-1)
      }
      const [mos, anas] = [await menu(people.mo), await menu(people.ana)]
      const main = { branch: "main", state: "none", pushedAt: null }
      const branches = [{ branch: "from-before", state: "none", pushedAt: null }]
      expect(mos()).toMatchObject({ main, branches, versions: [{ branch: "feature-x" }] })
      expect(anas()).toMatchObject({ main, branches, versions: [] })
      await commit()
      await push()
      const building = { branch: "feature-x", state: "building", pushedAt: expect.any(String) }
      for (const list of [mos, anas]) await waitFor(() => expect(list()?.branches).toEqual([building]))
    })

    it("says in the menu when a branch was pushed, and what its newest build is doing", async () => {
      const last = async () => {
        const { events, close } = await follow(people.ana, `/projects/${project.id}/live/branches`)
        const list = events<DraftList>().at(-1)
        close()
        return list
      }
      const build = async (branch: string, commitSha: string, status: "deployed" | "failed") => {
        const made = await storage.createBuild({ projectId: project.id, branch, commitSha })
        await storage.updateBuild(made.id, { status, commitSha })
        return made.createdAt
      }
      const first = await build("main", "a".repeat(40), "failed")
      expect((await last())?.main).toEqual({ branch: "main", state: "failed", pushedAt: first })
      // "Try again" builds the same push.
      await build("main", "a".repeat(40), "deployed")
      expect((await last())?.main).toEqual({ branch: "main", state: "built", pushedAt: first })
      waits.add("main")
      expect((await last())?.main).toMatchObject({ state: "waiting" })
      waits.clear()
      await storage.setProjectRepoConfig(project.id, { ...project.repoConfig!, branch: "develop" })
      expect((await last())?.main).toMatchObject({ branch: "develop", state: "none" })
    })

    it("lists a branch without changes while it is checked out, because it has a page", async () => {
      await counted(mo.id, mo.sync)
      await call("PUT", `/api/v1/plugin/drafts/${mo.id}/checkout`, mo.auth, { left: null })
      await git(mo.repo, ["commit", "-qam", "x"])
      await git(mo.repo, ["push", "-q", String(onGithub), "HEAD:refs/heads/main"])
      await versions.refresh(project, true)
      const made = await call("POST", "/api/v1/plugin/drafts", mo.auth, { projectId: project.id, branch: "empty" })
      const { id } = JSON.parse(made.body) as { id: string }
      const listed = async () => (await versions.list(project.id, people.mo.id)).map((v) => v.branch)
      expect(await listed()).not.toContain("empty")
      await call("PUT", `/api/v1/plugin/drafts/${id}/checkout`, mo.auth, { left: null })
      expect(await listed()).toContain("empty")
      await call("PUT", `/api/v1/plugin/drafts/${mo.id}/checkout`, mo.auth, { left: id })
      expect(await listed()).not.toContain("empty")
    })

    describe("an open page hears", () => {
      const lastShown = (page: { events: <T>() => T[] }) =>
        page.events<unknown>().flatMap((e) => (typeof e === "string" ? [e] : [])).at(-1)
      const originOf = (branch: string) => `${linkAddress(project.id, branch)}/live`

      it("on its owner's work, that the push was built, and on the build, that there is new work", async () => {
        await counted(mo.id, mo.sync)
        const live = await openPage(mo.id)
        const shown = () => live.events<{ shown: string }>().at(-1)?.shown
        expect(shown()).toBe("draft")
        await commit()
        await push()
        await counted(mo.id, mo.sync)
        expect(shown()).toBe("draft")
        await finish()
        await waitFor(() => expect(shown()).toBe("build"))

        const built = await follow(people.mo, originOf("feature-x"))
        await waitFor(() => expect(lastShown(built)).toBe("build"))
        await writeFile(join(mo.repo, "a.txt"), "three")
        await counted(mo.id, mo.sync)
        await waitFor(() => expect(lastShown(built)).toBe("draft"))
      })

      it("on a first build, every step of it", async () => {
        await storage.addProjectBranch(project.id, "old")
        waits.add("old")
        const page = await follow(people.ana, originOf("old"))
        await waitFor(() => expect(lastShown(page)).toBe("first-build:waiting"))
        waits.clear()
        await storage.createBuild({ projectId: project.id, branch: "old" })
        bus.emitBuilds(project.id)
        await waitFor(() => expect(lastShown(page)).toBe("first-build:building"))
        await finish("deployed", "old")
        await waitFor(() => expect(lastShown(page)).toBe("build"))
      })

      it("that the builds changed, so its list of builds stays right", async () => {
        await counted(mo.id, mo.sync)
        const pages = [await openPage(mo.id), await follow(people.ana, `${linkAddress(project.id)}/live`)]
        expect(pages.map((page) => page.named("builds"))).toEqual([0, 0])
        bus.emitBuilds(project.id)
        await waitFor(() => expect(pages.map((page) => page.named("builds"))).toEqual([1, 1]))
      })

      it("that the branch is gone from GitHub", async () => {
        await storage.addProjectBranch(project.id, "old")
        const page = await follow(people.ana, originOf("old"))
        await waitFor(() => expect(lastShown(page)).toBe("first-build:none"))
        await storage.removeProjectBranch(project.id, "old")
        bus.emitBuilds(project.id)
        await waitFor(() => expect(lastShown(page)).toBe("none"))
        await waitFor(() => expect(page.ended()).toBe(true))
      })

      it("nothing about somebody else's unpushed work", async () => {
        await storage.addProjectBranch(project.id, "feature-x")
        const page = await follow(people.ana, originOf("feature-x"))
        await waitFor(() => expect(lastShown(page)).toBe("first-build:none"))
        const before = page.events().length
        await counted(mo.id, mo.sync)
        await new Promise((done) => setTimeout(done, 250))
        expect(page.events().length).toBe(before)
      })
    })
  })

  describe("a project that gets another repo", () => {
    const useRepo = async (name: string | null) => {
      const now = (await storage.getProject(project.id))!
      if (name === null) project = await storage.clearProjectRepoConfig(project.id)
      else project = await storage.setProjectRepoConfig(project.id, { ...(now.repoConfig ?? first), name })
      await versions.repoChanged(project.id)
    }
    let first: NonNullable<Project["repoConfig"]>
    beforeEach(() => {
      first = project.repoConfig!
    })
    const listed = async (user = people.mo) => (await versions.list(project.id, user.id)).map((v) => v.id)
    const shown = async () =>
      (await call("GET", `/api/v1${linkAddress(project.id, "feature-x")}`, await session(people.mo))).status
    const checkout = async (one: Awaited<ReturnType<typeof syncedDraft>>) =>
      call("PUT", `/api/v1/plugin/drafts/${one.id}/checkout`, one.auth, { left: null })

    it("keeps the work from the first repo, and shows it again only when that repo is back", async () => {
      const old = await syncedDraft(people.mo)
      await counted(old.id, old.sync)
      expect((await checkout(old)).status).toBe(200)
      expect(await listed()).toEqual([old.id])
      expect(await shown()).toBe(200)

      await useRepo("another")
      expect(await listed()).toEqual([])
      expect(await shown()).toBe(404)
      expect(await versions.localState(people.mo, project.id, "feature-x")).toBeNull()
      expect((await call("GET", `/api/v1/drafts/${old.id}`, await session(people.mo))).status).toBe(404)
      expect((await old.sync()).state).toBe("offline")
      expect(await storage.getDraft(old.id)).toMatchObject({ uncommittedFiles: 1 })

      await useRepo(first.name.toUpperCase())
      expect(await listed()).toEqual([old.id])
      expect(await shown()).toBe(200)
      await writeFile(join(old.repo, "a.txt"), "three")
      expect((await old.sync()).state).toBe("synced")
    })

    it("asks nothing about older work, and warns about nobody from the other repo", async () => {
      const mos = await syncedDraft(people.mo)
      const anas = await syncedDraft(people.ana)
      for (const one of [mos, anas]) {
        await counted(one.id, one.sync)
        await checkout(one)
      }
      await useRepo("another")
      const now = await syncedDraft(people.mo)
      expect(now.id).not.toBe(mos.id)
      expect((await now.sync()).state).toBe("synced")
      expect(JSON.parse((await checkout(now)).body)).toMatchObject({ others: [] })
      expect(await listed()).toEqual([now.id])
    })

    it("stops the programs of the other repo, and no others", async () => {
      const old = await syncedDraft(people.mo)
      await useRepo("another")
      expect(vi.mocked(launcher.stop).mock.calls).toEqual([[old.id]])
      const now = await syncedDraft(people.mo)
      vi.mocked(launcher.stop).mockClear()
      await versions.repoChanged(project.id)
      expect(vi.mocked(launcher.stop).mock.calls).toEqual([[old.id]])
      await useRepo(null)
      expect(vi.mocked(launcher.stop).mock.calls.flat()).toContain(now.id)
      expect(await listed()).toEqual([])
    })
  })

  it("follows a repo that gets a new name on GitHub, and hides and stops nothing", async () => {
    onGithub = await mkdtemp(join(tmpdir(), "desde-github-"))
    await git(onGithub, ["init", "-q", "-b", "main"])
    await git(onGithub, ["commit", "-q", "--allow-empty", "-m", "one"])
    await startServer({ VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test" })
    const old = await syncedDraft(people.mo)
    await counted(old.id, old.sync)
    const before = project.repoConfig!

    nameOnGitHub = { id: 7, owner: "acme", name: "renamed" }
    await versions.refresh(project, true)
    const after = (await storage.getProject(project.id))!
    expect(after.repoConfig).toMatchObject({ repoId: 7, name: "renamed", formerNames: [`acme/${before.name}`.toLowerCase()] })
    expect(fetchedFrom.at(-1)).toBe("https://github.com/acme/renamed.git")
    expect((await versions.list(project.id, people.mo.id)).map((v) => v.id)).toContain(old.id)
    expect(launcher.stop).not.toHaveBeenCalled()
    await writeFile(join(old.repo, "a.txt"), "three")
    expect((await old.sync()).state).toBe("synced")
  })

  it("stops everything and deletes the git folder with the project", async () => {
    const { id, sync } = await syncedDraft(people.mo)
    await sync()
    const headers = await session(people.mo)
    expect((await call("DELETE", `/api/v1/projects/${project.id}`, headers)).status).toBe(204)
    expect(launcher.stop).toHaveBeenCalledWith(id)
    expect(await storage.getDraft(id)).toBeNull()
    expect((await sync()).state).not.toBe("synced")
  })

  it("leaves nothing running when a page opens while the project is deleted", async () => {
    const { id, sync } = await syncedDraft(people.mo)
    await sync()
    const running = new Set<string>()
    launcher.open = async (spec) => {
      running.add(spec.draftId)
      return { port: 1 } as never
    }
    vi.mocked(launcher.stop).mockImplementationOnce(async (draftId) => {
      running.delete(draftId)
      // Stopping takes a moment, and the page loads again meanwhile.
      const found = await versions.readable(people.mo, id)
      if (found) await versions.start(found.version, found.project)
    })
    expect((await call("DELETE", `/api/v1/projects/${project.id}`, await session(people.mo))).status).toBe(204)
    expect([...running]).toEqual([])
  })

  it("leaves no git folder when GitHub is still being asked while the project is deleted", async () => {
    onGithub = await mkdtemp(join(tmpdir(), "desde-github-"))
    await git(onGithub, ["init", "-q", "--bare"])
    await startServer({ VIEWER_SERVE_DOMAIN: "apps.test", VIEWER_PUBLIC_URL: "http://desde.test" })
    await versions.refresh(project, true)
    expect(existsSync(gitFolder)).toBe(true)
    let answer = () => {}
    githubAnswers = new Promise((done) => (answer = done))
    const asking = [versions.refresh(project, true), versions.refresh(project, true)].map((r) => r.catch(() => undefined))
    await new Promise((done) => setTimeout(done, 50))
    const deleted = call("DELETE", `/api/v1/projects/${project.id}`, await session(people.mo))
    await new Promise((done) => setTimeout(done, 100))
    answer()
    expect((await deleted).status).toBe(204)
    await Promise.all(asking)
    await waitFor(() => expect(existsSync(gitFolder)).toBe(false))
  })

  it("keeps the git folder when the project could not be deleted", async () => {
    const { repo, sync } = await syncedDraft(people.mo)
    await sync()
    const broken = vi.spyOn(storage, "deleteProject").mockRejectedValueOnce(new Error("disk full"))
    expect((await call("DELETE", `/api/v1/projects/${project.id}`, await session(people.mo))).status).toBe(500)
    broken.mockRestore()
    await writeFile(join(repo, "a.txt"), "three")
    expect((await sync()).state).toBe("synced")
  })

  const CHALLENGED = "v".repeat(50)
  const approve = async (user: User) =>
    call("POST", "/api/v1/plugin/connect/approve", await session(user), {
      challenge: createHash("sha256").update(CHALLENGED).digest("base64url"),
      device: "Mo's Mac",
    })
  const swap = async (code: string, proof = CHALLENGED) => call("POST", "/api/v1/plugin/connect/token", {}, { code, verifier: proof })

  it("signs a computer in with a one-time code that only the asking plugin can use", async () => {
    expect((await approve(people.vic)).status).toBe(403)
    const stolen = JSON.parse((await approve(people.mo)).body).code
    expect((await swap(stolen, "wrong")).status).toBe(400)
    expect((await swap(stolen)).status).toBe(400)
    const got = JSON.parse((await swap(JSON.parse((await approve(people.mo)).body).code)).body)
    expect(Object.keys(got)).toEqual(["token"])
    const auth = { authorization: `Bearer ${got.token}` }
    expect((await call("POST", "/api/v1/plugin/drafts", auth, { projectId: project.id, branch: "z" })).status).toBe(200)
  })

  it("says who is signing in, and whether they may sync", async () => {
    const account = async (user: User) => JSON.parse((await call("GET", "/api/v1/plugin/connect/account", await session(user))).body)
    expect(await account(people.mo)).toEqual({ name: "mo", canSync: true })
    expect(await account(people.vic)).toEqual({ name: "vic", canSync: false })
    expect((await call("GET", "/api/v1/plugin/connect/account")).status).toBe(401)
  })

  it("lists the projects a computer can match its repos with, and no others", async () => {
    await storage.createProject({ slug: `no-repo-${project.slug}`, name: "No repo", access: "all-members" })
    const hidden = await storage.createProject({ slug: `hidden-${project.slug}`, name: "Hidden", access: "invited" })
    await storage.setProjectRepoConfig(hidden.id, { ...project.repoConfig!, name: "hidden" })
    await storage.followRepo(project.id, project.repoConfig!, { id: 7, owner: "acme", name: "renamed" })
    const auth = { authorization: `Bearer ${JSON.parse((await swap(JSON.parse((await approve(people.mo)).body).code)).body).token}` }
    const listed = await call("GET", "/api/v1/plugin/projects", auth)
    expect(listed.status).toBe(200)
    const mine = (JSON.parse(listed.body) as { projects: { id: string }[] }).projects.filter((p) => [project.id, hidden.id].includes(p.id))
    expect(mine).toEqual([{ id: project.id, name: "Demo", owner: "acme", repo: "renamed", formerNames: [`acme/${project.repoConfig!.name}`] }])
    expect(listed.body).not.toContain("No repo")
    // A browser session is not a computer, and nobody at all is nobody.
    expect((await call("GET", "/api/v1/plugin/projects", await session(people.mo))).status).toBe(401)
    expect((await call("GET", "/api/v1/plugin/projects")).status).toBe(401)
  })
})
