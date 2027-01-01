import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createSwappableApp } from "../../__tests__/swappable-app"
import { createApp } from "../../__tests__/test-app"
import { tmpViewerDataDir } from "../../__tests__/test-config"
import { testGithubRuntime } from "../../__tests__/test-github-runtime"
import { upsertTestUser } from "../../__tests__/user-fixtures"
import type { AssetStore } from "../../shared/assets/types"
import { SESSION_COOKIE_NAME, signSessionId } from "../../auth/session-cookie"
import type { BuildQueue } from "../build-queue"
import { loadConfig } from "../../config"
import { mintPrototypeCapability } from "../../serve/prototype-capability"
import { ALLOW_PUBLIC_LINKS_KEY, invalidateInstanceSettingsCache } from "../../settings/instance-settings"
import { InMemoryStorage } from "../../shared/storage/in-memory-storage"
import type { Build, Project, User } from "../../shared/storage/types"
import { linkAddress } from "../../branches/link"
import type { Drafts } from "../../drafts/service"

const SECRET = "s".repeat(40)
const REPO = {
  owner: "acme",
  name: "web",
  installationId: 1,
  defaultBranch: "main",
  branch: "main",
  installCommand: "npm ci",
  buildCommand: "npm run build",
  outputDir: "dist",
}

const stable = createSwappableApp()
const { app } = stable

describe("builds of branches", () => {
  let storage: InMemoryStorage
  let project: Project
  let main: Build
  let branch: Build
  let start: ReturnType<typeof vi.fn>
  let refresh: ReturnType<typeof vi.fn>
  let waiting: string | null
  let people: Record<"editor" | "viewer", string>

  const built = async (name: string | null, status: "deployed" | "failed" = "deployed") => {
    const made = await storage.createBuild({ projectId: project.id, branch: name })
    await storage.updateBuild(made.id, { status })
    if (status === "deployed") await storage.activateBuild(project.id, made.id)
    return (await storage.getBuild(made.id))!
  }
  const cookieOf = async (user: User) => {
    const { id } = await storage.createSession({ userId: user.id, expiresAt: new Date(Date.now() + 60_000).toISOString() })
    return `${SESSION_COOKIE_NAME}=${signSessionId(SECRET, id)}`
  }
  const get = (path: string, cookie?: string, host = "desde.test") => {
    const req = request(app).get(path).set("Host", host)
    return cookie ? req.set("Cookie", cookie) : req
  }
  /** Reads an answer that may never end, until `done`, and hangs up. */
  const readUntil = (path: string, done: (text: string) => boolean) =>
    new Promise<string>((resolve) => {
      let text = ""
      get(path, people.viewer)
        .buffer(false)
        .parse((res, hungUp) => {
          res.on("error", () => hungUp(null, ""))
          res.on("data", (chunk: Buffer) => {
            text += chunk.toString()
            if (!done(text)) return
            resolve(text)
            ;(res as unknown as { destroy(): void }).destroy()
          })
        })
        .end(() => undefined)
    })
  const use = async (env: Record<string, string> = {}) => {
    const config = loadConfig({
      VIEWER_DATA_DIR: tmpViewerDataDir(),
      VIEWER_SESSION_SECRET: SECRET,
      VIEWER_PUBLIC_URL: "http://desde.test",
      VIEWER_LOOPBACK_LISTENERS: "off",
      ...env,
    })
    const assets: AssetStore = {
      async put() {},
      async get(id, path) {
        return path === "index.html" ? { body: Buffer.from(`<html><head></head><body>build ${id}</body></html>`), contentType: "text/html" } : null
      },
      async deleteBuild() {},
    }
    stable.use(createApp({
      storage,
      assets,
      config,
      bridgeScript: "",
      github: testGithubRuntime({
        config,
        storage,
        overrides: { appClient: {} as never, buildQueue: { start, activeBuildFor: () => undefined, isWaiting: (_id: string, name: string) => name === waiting } as unknown as BuildQueue },
      }),
      drafts: { refresh, readableProject: async () => null, toShow: async () => null, localState: async () => null, subscribe: () => () => undefined } as unknown as Drafts,
    }))
  }

  beforeEach(async () => {
    storage = new InMemoryStorage()
    waiting = null
    start = vi.fn(async () => "started")
    refresh = vi.fn(async () => undefined)
    const person = (name: string, role: User["role"]) =>
      upsertTestUser(storage, { provider: "github", providerUserId: name, email: `${name}@example.com`, displayName: name, avatarUrl: "", role })
    people = { editor: await cookieOf(await person("ed", "editor")), viewer: await cookieOf(await person("vi", "viewer")) }
    const created = await storage.createProject({ slug: "acme", name: "Acme", access: "public-link" })
    project = await storage.setProjectRepoConfig(created.id, REPO)
    main = await built("main")
    branch = await built("feature/x")
    await use()
  })

  const branches = async (cookie = people.viewer) =>
    (await get(`/api/v1/projects/${project.id}/branches`, cookie).expect(200)).body.branches as Record<string, unknown>[]
  const publicLinksOff = async () => {
    await storage.setInstanceSetting(ALLOW_PUBLIC_LINKS_KEY, "false")
    invalidateInstanceSettingsCache(storage)
  }
  const addressOf = async (name: string) => (await branches()).find((b) => b.branch === name)?.slug as string

  describe("the list", () => {
    it("names every pushed branch but the main one, with its address and its builds, to everyone who can open the project", async () => {
      const failed = await built("feature/x", "failed")
      const list = await branches()
      expect(list).toEqual([
        {
          branch: "feature/x",
          slug: expect.stringMatching(/^br-[a-z0-9]{16}$/),
          activeBuildId: branch.id,
          latest: { id: failed.id, status: "failed", createdAt: failed.createdAt, commitSha: null, commitMessage: null },
        },
      ])
    })

    it("has every branch from before the project was connected, without a build", async () => {
      const old = Array.from({ length: 300 }, (_, i) => ({ branch: `old/${i}`, sha: "a".repeat(40) }))
      await storage.recordStartingBranches(project.id, old)
      const list = await branches()
      expect(list.map((b) => b.branch).sort()).toEqual(["feature/x", ...old.map((b) => b.branch)].sort())
      expect(list.find((b) => b.branch === "old/299")).toMatchObject({ activeBuildId: null, latest: null })
    })

    it("is empty once the repo was disconnected, because no branch's link opens then", async () => {
      await storage.clearProjectRepoConfig(project.id)
      expect(await branches()).toEqual([])
      await get(`/api/v1${linkAddress(project.id, "feature/x")}`, people.viewer).expect(404)
    })

    it("has a branch whose first build waits for its turn", async () => {
      await storage.addProjectBranch(project.id, "new")
      waiting = "new"
      expect((await branches()).at(-1)).toMatchObject({ branch: "new", activeBuildId: null, latest: null })
    })

    it("is the same for a person with only the public link, while public links are on", async () => {
      expect((await get(`/api/v1/projects/${project.id}/branches`).expect(200)).body.branches).toEqual(await branches())
      await publicLinksOff()
      const refused = await get(`/api/v1/projects/${project.id}/branches`)
      const unknown = await get("/api/v1/projects/none/branches")
      expect([refused.status, refused.text]).toEqual([unknown.status, unknown.text])
      expect(refused.status).toBe(404)
    })
  })

  describe("a branch's address", () => {
    it("opens the branch's build, and the project's own address still opens main", async () => {
      const slug = await addressOf("feature/x")
      expect((await get(`/p/${slug}/`, people.viewer).expect(200)).text).toContain(`build ${branch.id}`)
      expect((await get("/p/acme/", people.viewer).expect(200)).text).toContain(`build ${main.id}`)
    })

    it("moves to the branch's next build and keeps the same address", async () => {
      const slug = await addressOf("feature/x")
      const next = await built("feature/x")
      expect(await addressOf("feature/x")).toBe(slug)
      expect((await get(`/p/${slug}/`, people.viewer).expect(200)).text).toContain(`build ${next.id}`)
    })

    it("opens with only the public link, and without a key", async () => {
      const slug = await addressOf("feature/x")
      expect((await get(`/p/${slug}/`).expect(200)).text).toContain(`build ${branch.id}`)
    })

    it("is the same as an address that doesn't exist for a person who may not open the project", async () => {
      const slug = await addressOf("feature/x")
      await publicLinksOff()
      const refused = await get(`/p/${slug}/`)
      const unknown = await get("/p/br-aaaaaaaaaaaaaaaa/")
      expect([refused.status, refused.text]).toEqual([unknown.status, unknown.text])
      expect(refused.status).toBe(404)
    })

    it("opens only for people on the list when the project is for invited people", async () => {
      const slug = await addressOf("feature/x")
      await storage.updateProject(project.id, { access: "invited" })
      await get(`/p/${slug}/`, people.viewer).expect(404)
    })

    it("opens with a key for that branch and build, and a key for main doesn't open it", async () => {
      const slug = await addressOf("feature/x")
      await storage.updateProject(project.id, { access: "all-members" })
      const key = mintPrototypeCapability({ secret: SECRET, slug, buildId: branch.id })
      expect((await get(`/p/${slug}/~c/${key}/`).expect(200)).text).toContain(`build ${branch.id}`)
      const mainKey = mintPrototypeCapability({ secret: SECRET, slug: "acme", buildId: main.id })
      await get(`/p/${slug}/~c/${mainKey}/`).expect(404)
    })

    it("is a host of its own with a serve domain", async () => {
      await use({ VIEWER_SERVE_DOMAIN: "apps.test" })
      const slug = await addressOf("feature/x")
      expect((await get("/", undefined, `${slug}.apps.test`).expect(200)).text).toContain(`build ${branch.id}`)
      await storage.updateProject(project.id, { access: "all-members" })
      const key = mintPrototypeCapability({ secret: SECRET, slug, buildId: branch.id })
      expect((await get(`/?~c=${key}`, undefined, `${slug}.apps.test`).expect(200)).text).toContain(`build ${branch.id}`)
      await get("/", undefined, `${slug}.apps.test`).expect(404)
    })

    it("is gone with the branch", async () => {
      const slug = await addressOf("feature/x")
      await storage.removeProjectBranch(project.id, "feature/x")
      await get(`/p/${slug}/`, people.viewer).expect(404)
    })
  })

  describe("where a branch's build is", () => {
    const open = (branch?: string, cookie?: string) => get(`/api/v1${linkAddress(project.id, branch)}`, cookie)

    it("is answered per branch, and the main branch is the project itself", async () => {
      await use({ VIEWER_SERVE_DOMAIN: "apps.test" })
      const slug = await addressOf("feature/x")
      const one = await open("feature/x", people.viewer).expect(200)
      expect(one.body.origin).toMatchObject({ mode: "subdomain", origin: `http://${slug}.apps.test`, buildId: branch.id, capabilityRequired: false })
      const own = await open(undefined, people.viewer).expect(200)
      expect(own.body.origin).toMatchObject({ origin: "http://acme.apps.test", buildId: main.id, capabilityRequired: false })
      expect((await open("main", people.viewer).expect(200)).body).toEqual(own.body)
      expect((await open("feature/x").expect(200)).body).toEqual(one.body)
      await storage.updateProject(project.id, { access: "all-members" })
      expect((await open("feature/x", people.viewer).expect(200)).body.origin).toMatchObject({ capabilityRequired: true })
    })

    it.each(["", "/live"])("answers a link%s 404 to a person who may not open the project, and for a branch that isn't there", async (end) => {
      await publicLinksOff()
      const refused = await get(`/api/v1${linkAddress(project.id, "feature/x")}${end}`)
      const unknown = await get(`/api/v1${linkAddress(project.id, "nope")}${end}`, people.viewer)
      const noProject = await get(`/api/v1${linkAddress("none")}${end}`, people.viewer)
      expect([refused.status, unknown.status, noProject.status]).toEqual([404, 404, 404])
      expect(new Set([refused.text, unknown.text, noProject.text]).size).toBe(1)
    })

    it("tells a page on a branch about that branch's failed build, and a page on main about main's", async () => {
      const failed = await built("feature/x", "failed")
      const firstEvents = (branch?: string) =>
        readUntil(`/api/v1${linkAddress(project.id, branch)}/live`, (text) =>
          /event: build-failure\ndata: .*\n\n/.test(text),
        )
      const onBranch = await firstEvents("feature/x")
      expect(onBranch).toContain(branch.id)
      expect(onBranch).toContain(`"buildId":"${failed.id}","liveVersionCreatedAt":"${branch.createdAt}"`)
      const onMain = await firstEvents()
      expect(onMain).toContain(main.id)
      expect(onMain).toContain("event: build-failure\ndata: null")
    })

    it.each(["", "/live"])("looks at GitHub when a link%s is opened, for the project and for a branch", async (end) => {
      for (const branch of [undefined, "feature/x"]) {
        refresh.mockClear()
        await readUntil(`/api/v1${linkAddress(project.id, branch)}${end}`, () => refresh.mock.calls.length > 0)
        expect(refresh).toHaveBeenCalledTimes(1)
        // Not forced: the once-a-minute limit applies.
        expect(refresh.mock.calls[0]?.[1]).toBeFalsy()
        expect((refresh.mock.calls[0]?.[0] as Project).slug).toBe("acme")
      }
    })
  })

  describe("the builds list", () => {
    const list = async (query = "", cookie?: string) => {
      const res = await get(`/api/v1/projects/${project.id}/builds${query}`, cookie).expect(200)
      return (res.body.builds as Build[]).map((d) => d.id)
    }

    it("still has the main branch's builds after the repo was disconnected", async () => {
      const failed = await built("main", "failed")
      await storage.clearProjectRepoConfig(project.id)
      const list = (await get(`/api/v1/projects/${project.id}/builds`, people.viewer).expect(200)).body.builds as Build[]
      expect(list.map((d) => d.id).sort()).toEqual([main.id, failed.id].sort())
    })

    it("has the project's own builds: the main branch's and uploads", async () => {
      const upload = await built(null)
      expect(await list("", people.editor)).toEqual([upload.id, main.id])
      expect(await list()).toEqual([upload.id, main.id])
    })

    it("has one branch's builds when asked for that branch", async () => {
      expect(await list("?branch=feature%2Fx", people.viewer)).toEqual([branch.id])
      expect(await list("?branch=feature%2Fx")).toEqual([branch.id])
    })

    it("adds the build a link names, so the link in an email about a branch opens its log", async () => {
      expect(await list(`?build=${branch.id}`, people.editor)).toEqual([branch.id, main.id])
      expect(await list(`?build=${main.id}`, people.editor)).toEqual([main.id])
      expect(await list(`?build=${branch.id}`)).toEqual([branch.id, main.id])
    })

    it("has no log and no reason of a failure for a person with only the public link", async () => {
      const failed = await built("feature/x", "failed")
      await storage.updateBuild(failed.id, { failureReason: "npm said no" })
      const res = await get(`/api/v1/projects/${project.id}/builds?branch=feature%2Fx`).expect(200)
      expect(res.body.builds[0]).toMatchObject({ id: failed.id, status: "failed" })
      expect(res.text).not.toMatch(/npm said no|buildLog|failureReason|startedByUserId/)
    })
  })

  describe("Try again", () => {
    const again = (body: object, cookie: string) =>
      request(app).post(`/api/v1/projects/${project.id}/builds`).set("Host", "desde.test").set("Origin", "http://desde.test").set("Cookie", cookie).send(body)

    it("builds the branch that is asked for, and the main branch when none is", async () => {
      await again({ branch: "feature/x" }, people.editor).expect(202)
      expect(start).toHaveBeenLastCalledWith(project.id, expect.objectContaining({ branch: "feature/x" }))
      await again({}, people.editor).expect(202)
      expect(start).toHaveBeenLastCalledWith(project.id, expect.objectContaining({ branch: "main" }))
    })

    it("refuses a branch the server doesn't know", async () => {
      await again({ branch: "--upload-pack=x" }, people.editor).expect(404)
      await again({ branch: 7 }, people.editor).expect(400)
      expect(start).not.toHaveBeenCalled()
    })
  })
})
