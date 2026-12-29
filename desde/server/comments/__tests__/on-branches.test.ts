import http from "node:http"
import request from "supertest"
import { beforeEach, describe, expect, it } from "vitest"
import type { AssetStore } from "../../shared/assets/types"
import { signSessionId } from "../../auth/session-cookie"
import { createBuildChangeBus, type BuildChangeBus } from "../../builds/build-change-bus"
import { createCommentChangeBus, type CommentChangeBus } from "../change-bus"
import { loadConfig } from "../../config"
import { InMemoryStorage } from "../../shared/storage/in-memory-storage"
import type { ProjectAccess, StoredComment, User } from "../../shared/storage/types"
import { createSwappableApp } from "../../__tests__/swappable-app"
import { createApp } from "../../__tests__/test-app"
import { tmpViewerDataDir } from "../../__tests__/test-config"
import { testGithubRuntime } from "../../__tests__/test-github-runtime"
import { upsertTestUser } from "../../__tests__/user-fixtures"

const stable = createSwappableApp()
const position = { anchorSelector: "#cta", page: "/" }
const guest = { uid: "viewer:guest", displayName: "Guest", email: "", photoURL: "" }
const nullAssets: AssetStore = { async put() {}, async get() { return null }, async deleteDeployment() {} }

type Headers = Record<string, string>
const publicLink: Headers = {}
const admin: Headers = { Authorization: "Bearer secret" }

const config = loadConfig({
  VIEWER_ADMIN_TOKEN: "secret",
  VIEWER_GITHUB_CLIENT_ID: "client-id",
  VIEWER_GITHUB_CLIENT_SECRET: "client-secret",
  VIEWER_SESSION_SECRET: "sesh-secret",
  VIEWER_PUBLIC_URL: "http://localhost:3100",
  VIEWER_DATA_DIR: tmpViewerDataDir(),
})

describe("comments belong to a branch", () => {
  let storage: InMemoryStorage
  let changeBus: CommentChangeBus
  let buildChangeBus: BuildChangeBus
  let projectId: string
  let ann: User
  /** Wrote the comments. */
  let asAnn: Headers
  let asBob: Headers

  const signIn = async (name: string) => {
    const user = await upsertTestUser(storage, {
      provider: "github",
      providerUserId: name,
      email: `${name}@x.com`,
      displayName: name,
      avatarUrl: "",
    })
    const session = await storage.createSession({ userId: user.id, expiresAt: new Date(Date.now() + 60_000).toISOString() })
    return { user, headers: { Cookie: `viewer_session=${signSessionId(config.sessionSecret, session.id)}` } }
  }

  const setMain = (branch: string) =>
    storage.setProjectRepoConfig(projectId, {
      installationId: 1,
      owner: "acme",
      name: "proto",
      defaultBranch: "main",
      branch,
      installCommand: "",
      buildCommand: "",
      outputDir: "",
    })

  const newApp = () =>
    // desde-allow-own-server: `stable` gets the first one. Each stream has a server
    // of its own, because its response never ends and supertest would wait for it.
    createApp({ storage, assets: nullAssets, config, bridgeScript: "", changeBus, buildChangeBus, github: testGithubRuntime() })

  async function project(access: ProjectAccess, { hasRepo = true } = {}) {
    projectId = (await storage.createProject({ slug: "acme", name: "Acme", access })).id
    if (hasRepo) await setMain("main")
    await storage.addProjectBranch(projectId, "pushed")
  }

  beforeEach(async () => {
    storage = new InMemoryStorage()
    changeBus = createCommentChangeBus()
    buildChangeBus = createBuildChangeBus()
    stable.use(newApp())
    const [a, b] = [await signIn("ann"), await signIn("bob")]
    ann = a.user
    asAnn = a.headers
    asBob = b.headers
  })

  const url = (rest = "", branch?: string) =>
    `/api/v1/projects/${projectId}/comments${rest}${branch === undefined ? "" : `?branch=${encodeURIComponent(branch)}`}`
  const post = (as: Headers, body: string, branch?: string) =>
    request(stable.app).post(url("", branch)).set(as).send({ position, body, author: guest })
  const list = (as: Headers, branch?: string) => request(stable.app).get(url("", branch)).set(as)
  const seen = async (as: Headers, branch?: string) => {
    const res = await list(as, branch)
    return res.status === 200 ? res.body.comments.map((c: { body: string }) => c.body) : res.status
  }
  const only = async (body: string) =>
    (await storage.listComments(projectId)).find((c) => c.body === body) as StoredComment

  /** One comment of Ann's on `main`, on a pushed branch, and on one that is only on her laptop. */
  async function threeComments() {
    await post(asAnn, "on main")
    await post(asAnn, "on pushed", "pushed")
    await post(asAnn, "on local", "local")
  }

  describe("where a comment goes, and where it shows", () => {
    beforeEach(() => project("public-link"))

    it("goes on the branch that is open", async () => {
      await threeComments()
      expect((await storage.listComments(projectId)).map((c) => c.branch)).toEqual([null, "pushed", "local"])
    })

    it("on the main branch the name is not stored, so another main branch takes the comments over", async () => {
      await post(asAnn, "on main", "main")
      expect((await only("on main")).branch).toBeNull()
      await storage.addProjectBranch(projectId, "main")
      await setMain("develop")
      expect(await seen(asBob)).toEqual(["on main"])
      expect(await seen(asBob, "develop")).toEqual(["on main"])
    })

    it("every branch shows only its own comments, and the main branch is one of them", async () => {
      await threeComments()
      expect(await seen(asAnn)).toEqual(["on main"])
      expect(await seen(asAnn, "main")).toEqual(["on main"])
      expect(await seen(asAnn, "pushed")).toEqual(["on pushed"])
      expect(await seen(asAnn, "local")).toEqual(["on local"])
    })

    it("a reply, an edit and a resolve leave the comment on its branch", async () => {
      await threeComments()
      const { id } = await only("on pushed")
      await request(stable.app).post(url(`/${id}/replies`)).set(asBob).send({ body: "yes" }).expect(200)
      await request(stable.app).patch(url(`/${id}`)).set(asBob).send({ resolved: true }).expect(200)
      await request(stable.app).patch(url(`/${id}`)).set(asAnn).send({ body: "edited" }).expect(200)
      expect(await only("edited")).toMatchObject({ branch: "pushed", resolved: true })
      expect(await seen(asBob)).toEqual(["on main"])
    })

    it("the branch is not in the answer", async () => {
      const res = await post(asAnn, "on pushed", "pushed")
      expect(res.body).not.toHaveProperty("branch")
      expect(res.body).not.toHaveProperty("isBranchDeleted")
    })

    it.each(["", "x".repeat(251)])("a branch name that can't be one is not found", async (branch) => {
      expect(await seen(asAnn, branch)).toBe(404)
      expect((await post(asAnn, "x", branch)).status).toBe(404)
    })
  })

  describe("on a branch that was never pushed", () => {
    beforeEach(async () => {
      await project("public-link")
      await threeComments()
    })

    it("only the author reads the comment, also when somebody else has a branch with the same name", async () => {
      expect(await seen(asBob, "local")).toEqual([])
      expect(await seen(publicLink, "local")).toBe(404)
      expect(await seen(admin, "local")).toBe(404)
    })

    it("everyone who can open the branch reads it after the first push", async () => {
      await storage.addProjectBranch(projectId, "local")
      expect(await seen(asBob, "local")).toEqual(["on local"])
      expect(await seen(admin, "local")).toEqual(["on local"])
      expect(await seen(publicLink, "local")).toEqual(["on local"])
    })
  })

  /**
   * Each person against a comment of Ann's in each place. `true` is allowed.
   * Ann is always allowed, so the last answer also shows that the comment was there.
   */
  describe("who can read, edit, resolve, reply to and delete", () => {
    const cases: [string, ProjectAccess, "public" | "bob" | "admin", string, boolean][] = [
      ["a public link", "public-link", "public", "on main", true],
      ["a public link", "public-link", "public", "on pushed", true],
      ["a public link", "public-link", "public", "on local", false],
      ["a member", "public-link", "bob", "on main", true],
      ["a member", "public-link", "bob", "on pushed", true],
      ["a member", "public-link", "bob", "on local", false],
      ["a member", "all-members", "bob", "on pushed", true],
      ["a member without access", "invited", "bob", "on main", false],
      ["a member without access", "invited", "bob", "on pushed", false],
      ["a member without access", "invited", "bob", "on local", false],
      ["an Admin", "invited", "admin", "on pushed", true],
      ["an Admin", "invited", "admin", "on local", false],
    ]

    it.each(cases)("%s, project open to %s: %s, a comment %s: %s", async (_who, access, person, body, isAllowed) => {
      await project(access)
      await storage.addProjectMember({ projectId, userId: ann.id })
      await threeComments()
      const as = { public: publicLink, bob: asBob, admin }[person]
      const { id } = await only(body)
      const branch = { "on main": undefined, "on pushed": "pushed", "on local": "local" }[body]

      const read = await seen(as, branch)
      expect(Array.isArray(read) && read.includes(body)).toBe(isAllowed)

      const reply = () => request(stable.app).post(url(`/${id}/replies`)).set(as).send({ body: "r", author: guest })
      const resolve = () => request(stable.app).patch(url(`/${id}`)).set(as).send({ resolved: true })
      const edit = () => request(stable.app).patch(url(`/${id}`)).set(as).send({ body: "changed" })
      const remove = () => request(stable.app).delete(url(`/${id}`)).set(as)

      if (isAllowed) {
        expect((await reply()).status).toBe(200)
        expect((await resolve()).status).toBe(200)
        // Rewriting and deleting somebody else's words is for an Admin or a person on the project's list, as before.
        expect((await edit()).status).toBe(person === "admin" ? 200 : 404)
        expect((await remove()).status).toBe(person === "admin" ? 204 : 404)
        return
      }
      for (const [act, method, rest] of [
        [reply, "post", "/no-such-id/replies"],
        [resolve, "patch", "/no-such-id"],
        [edit, "patch", "/no-such-id"],
        [remove, "delete", "/no-such-id"],
      ] as const) {
        const refused = await act()
        const missing = await request(stable.app)[method](url(rest)).set(as).send({ body: "r", author: guest })
        expect(refused.status).toBe(404)
        expect(refused.body).toEqual(missing.body)
      }
      const after = await storage.getComment(id)
      expect(after).toMatchObject({ body, resolved: false, replies: [] })
    })

    it("the author on a branch that was never pushed can do all of it", async () => {
      await project("invited")
      await storage.addProjectMember({ projectId, userId: ann.id })
      await threeComments()
      const { id } = await only("on local")
      expect(await seen(asAnn, "local")).toEqual(["on local"])
      await request(stable.app).post(url(`/${id}/replies`)).set(asAnn).send({ body: "r" }).expect(200)
      await request(stable.app).patch(url(`/${id}`)).set(asAnn).send({ resolved: true, body: "changed" }).expect(200)
      await request(stable.app).delete(url(`/${id}`)).set(asAnn).expect(204)
    })

    it("a public link writes and reads on every pushed branch, and nowhere else", async () => {
      await project("public-link")
      expect((await post(publicLink, "hi")).status).toBe(201)
      expect((await post(publicLink, "hi", "main")).status).toBe(201)
      expect((await post(publicLink, "on pushed", "pushed")).status).toBe(201)
      expect(await seen(publicLink, "pushed")).toEqual(["on pushed"])
      await post(asAnn, "on local", "local")
      const refused = await post(publicLink, "hi", "local")
      expect(await seen(publicLink, "local")).toBe(404)
      expect(refused.status).toBe(404)
      expect(refused.body).toEqual((await post(publicLink, "hi", "nope")).body)
      expect(await storage.listComments(projectId)).toHaveLength(4)
    })
  })

  describe("when a branch is deleted", () => {
    beforeEach(async () => {
      await project("public-link")
      await threeComments()
      await storage.removeProjectBranch(projectId, "pushed")
    })

    it("its comments show on no other branch, also not on the main one", async () => {
      await storage.addProjectBranch(projectId, "other")
      for (const as of [asAnn, asBob, publicLink]) expect(await seen(as)).toEqual(["on main"])
      expect(await seen(asBob, "other")).toEqual([])
      expect(await seen(publicLink, "pushed")).toBe(404)
    })

    it("they are kept, and are back when the branch is pushed again", async () => {
      await storage.addProjectBranch(projectId, "pushed")
      expect(await seen(asBob, "pushed")).toEqual(["on pushed"])
      expect(await seen(publicLink, "pushed")).toEqual(["on pushed"])
      expect(await seen(publicLink)).toEqual(["on main"])
    })

    it("a new comment by somebody whose laptop is still on it is theirs again until a push", async () => {
      await post(asAnn, "still here", "pushed")
      expect(await seen(asAnn, "pushed")).toEqual(["on pushed", "still here"])
      expect(await seen(asBob, "pushed")).toEqual(["on pushed"])
      expect(await seen(asBob)).toEqual(["on main"])
    })
  })

  describe("the main branch", () => {
    it("a branch that becomes the main one brings its comments along", async () => {
      await project("public-link")
      await threeComments()
      await setMain("pushed")
      for (const as of [asBob, publicLink]) expect(await seen(as)).toEqual(["on main", "on pushed"])
    })

    it("an uploaded project has one list, whatever branch an Editor names", async () => {
      await project("public-link", { hasRepo: false })
      await post(asAnn, "from a branch", "local")
      expect((await only("from a branch")).branch).toBeNull()
      expect(await seen(publicLink)).toEqual(["from a branch"])
      expect(await seen(asBob, "whatever")).toEqual(["from a branch"])
    })

    it("a project whose repo was disconnected shows every comment to the people who may read it", async () => {
      await project("public-link")
      await threeComments()
      await storage.clearProjectRepoConfig(projectId)
      for (const as of [asBob, publicLink]) expect(await seen(as)).toEqual(["on main", "on pushed"])
    })
  })

  describe("the stream", () => {
    beforeEach(() => project("public-link"))

    /** Counts the changes one person hears of, with a server of its own: a stream never ends. */
    async function listen(as: Headers, branch: string | undefined, during: () => Promise<unknown>): Promise<number | string> {
      const server = newApp().listen(0)
      const { port } = server.address() as { port: number }
      let text = ""
      try {
        const status = await new Promise<number>((resolve, reject) => {
          const req = http.get({ port, path: url("", branch).replace("/comments", "/live/comments"), headers: as }, (res) => {
            res.on("data", (chunk: Buffer) => {
              text += chunk.toString()
              if (text.includes("connected")) resolve(200)
            })
            if (res.statusCode !== 200) resolve(res.statusCode ?? 0)
          })
          req.on("error", reject)
        })
        if (status !== 200) return `${status}`
        await during()
        await new Promise((resolve) => setTimeout(resolve, 50))
        return text.split('"changed"').length - 1
      } finally {
        server.closeAllConnections()
        server.close()
      }
    }

    it("says nothing to people who may not read the comment, or have another branch open", async () => {
      const write = () => post(asAnn, "x", "pushed")
      expect(await listen(asBob, "pushed", write)).toBe(1)
      expect(await listen(asBob, undefined, write)).toBe(0)
      expect(await listen(publicLink, undefined, write)).toBe(0)
      const writeLocal = () => post(asAnn, "x", "local")
      expect(await listen(asAnn, "local", writeLocal)).toBe(1)
      expect(await listen(asBob, "local", writeLocal)).toBe(0)
    })

    it("a comment on the main branch is news there, and not on another branch", async () => {
      expect(await listen(asBob, "pushed", () => post(asAnn, "x"))).toBe(0)
      expect(await listen(asBob, undefined, () => post(asAnn, "x"))).toBe(1)
      expect(await listen(publicLink, undefined, () => post(asAnn, "x"))).toBe(1)
    })

    it("says so when a first push opens a branch's comments to somebody else", async () => {
      await post(asAnn, "x", "local")
      const push = async () => {
        await storage.addProjectBranch(projectId, "local")
        buildChangeBus.emitBuilds(projectId)
      }
      expect(await listen(asBob, "local", push)).toBe(1)
    })

    it("a deleted branch is no news on the main one", async () => {
      await post(asAnn, "x", "pushed")
      const remove = async () => {
        await storage.removeProjectBranch(projectId, "pushed")
        buildChangeBus.emitBuilds(projectId)
      }
      expect(await listen(asBob, undefined, remove)).toBe(0)
    })

    it("a build without news for the comments says nothing", async () => {
      expect(await listen(asBob, undefined, async () => buildChangeBus.emitBuilds(projectId))).toBe(0)
    })

    it("a branch this person can't open is not found", async () => {
      expect(await listen(publicLink, "local", async () => {})).toBe("404")
    })

    it("tells a person with only the public link about a comment on a pushed branch", async () => {
      expect(await listen(publicLink, "pushed", () => post(asAnn, "on pushed", "pushed"))).toBe(1)
    })

    it("lets go of both signals when the page closes", async () => {
      await listen(asBob, "pushed", async () => {
        expect([changeBus.listenerCount(projectId), buildChangeBus.buildsListenerCount(projectId)]).toEqual([1, 1])
      })
      await expect.poll(() => [changeBus.listenerCount(projectId), buildChangeBus.buildsListenerCount(projectId)]).toEqual([0, 0])
    })
  })
})
