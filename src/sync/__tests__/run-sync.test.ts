import { existsSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { git } from "../git"
import { handleHook } from "../hook"
import { writeBranchLink, writeRepoLink } from "../link"
import { messageFor } from "../messages"
import { runSync } from "../run-sync"
import { saveToken } from "../server-api"
import { readLast, setTurn, stateDir, writeLast } from "../state"
import { makeRepo, makeWorld } from "./helpers"

const VERSION = { projectId: "p1", draftId: "abcdefghijklmnop", ref: "refs/desde/live/u1/abcdefghijklmnop" }

describe("when git can't reach this version", () => {
  let repo: string
  let server: Server
  let url: string
  let seen: string[]
  /** What the API says. The git address says 404 whatever the reason, as the real server does. */
  let api: { status: number; error?: string }

  beforeEach(async () => {
    repo = await makeRepo()
    seen = []
    server = createServer((req, res) => {
      if (!req.url?.startsWith("/api/")) return void res.writeHead(404).end()
      req.resume()
      seen.push(`${req.method} ${req.url}`)
      res.writeHead(api.status, { "content-type": "application/json" })
      res.end(api.status === 204 ? undefined : JSON.stringify({ error: api.error }))
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    await writeRepoLink(repo, { server: url, projectId: "p1" })
    await writeBranchLink(repo, "main", VERSION)
    await saveToken(url, "secret-token")
  })
  afterEach(() => new Promise((done) => server.close(done)))

  it("says the local computer is signed out when the token ran out", async () => {
    api = { status: 401, error: "Sign in again with /desde:connect" }
    const last = await runSync({ repo, kind: "claude" })
    expect(last?.outcome).toEqual({ state: "signed-out" })
    expect(messageFor(last!)).toBe("Desde: this computer is signed out. Run /desde:connect.")
  })

  it.each([
    [403, "Only editors and admins can sync"],
    [404, "Working version not found"],
  ])("says what the server said when it answers %i", async (status, error) => {
    api = { status, error }
    const last = await runSync({ repo, kind: "claude" })
    expect(last?.outcome).toEqual({ state: "refused", detail: error })
    expect(messageFor(last!)).toBe(`Desde: the changes were not accepted. ${error}`)
  })

  it.each([502, 503, 504])("is offline when only a proxy answers, with %i", async (status) => {
    api = { status, error: "Bad gateway" }
    expect((await runSync({ repo, kind: "claude" }))?.outcome.state).toBe("offline")
  })

  it("is offline when nobody answers", async () => {
    await new Promise((done) => server.close(done))
    const last = await runSync({ repo, kind: "claude" })
    expect(last?.outcome.state).toBe("offline")
    expect(messageFor(last!)).toBe("Desde: couldn't connect. Your changes will sync later.")
  })

  it("asks without touching the problem the server shows", async () => {
    api = { status: 204 }
    expect((await runSync({ repo, kind: "claude" }))?.outcome.state).toBe("offline")
    expect(seen).toEqual([`PUT /api/v1/plugin/drafts/${VERSION.draftId}/branch`])
  })
})

describe("when the project got another repo", () => {
  const NEW = "b".repeat(16)
  let repo: string
  let store: string
  let server: Server
  let uses: { owner: string; repo: string }
  let opened: number

  beforeEach(async () => {
    const world = await makeWorld()
    repo = world.a
    store = world.store
    opened = 0
    server = createServer((req, res) => {
      req.resume()
      res.setHeader("content-type", "application/json")
      const asked = `${req.method} ${req.url}`
      if (asked === "GET /api/v1/plugin/projects") return void res.end(JSON.stringify({ projects: [{ id: "p1", name: "Shop", ...uses }] }))
      if (asked === "POST /api/v1/plugin/drafts") {
        opened++
        return void res.end(JSON.stringify({ id: NEW, ref: `refs/desde/live/u1/${NEW}` }))
      }
      if (!asked.includes(NEW)) return void res.writeHead(404).end(JSON.stringify({ error: "Working version not found" }))
      res.end(JSON.stringify({ others: [] }))
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    await writeRepoLink(repo, { server: url, projectId: "p1" })
    await writeBranchLink(repo, "main", VERSION)
    await saveToken(url, "secret-token")
    await git(repo, ["config", "--add", `url.${store}.insteadOf`, `${url}/git/${NEW}.git`])
    await git(repo, ["config", "remote.origin.url", "https://github.com/acme/shop.git"])
  })
  afterEach(() => new Promise((done) => server.close(done)))

  it("goes on in a new version when that is this repo, under the name it has now", async () => {
    uses = { owner: "acme", repo: "shop" }
    await writeFile(join(repo, "page.txt"), "mine")
    expect((await runSync({ repo, kind: "claude" }))?.outcome.state).toBe("synced")
    expect(await git(store, ["show", `refs/desde/live/u1/${NEW}:page.txt`])).toBe("mine")
    expect((await runSync({ repo, kind: "claude" }))?.outcome.state).toBe("synced")
    expect(opened).toBe(1)
  })

  it("sends nothing to a project of another repo, and says why", async () => {
    uses = { owner: "acme", repo: "another" }
    const last = await runSync({ repo, kind: "claude" })
    expect(messageFor(last!)).toBe(
      "Desde: the changes were not accepted. The project in Desde doesn't use this repo any more, or you can't open it.",
    )
    expect(opened).toBe(0)
  })
})

describe("when somebody else is working on the branch", () => {
  const OWN = "b".repeat(16)
  // Noon, so that it is the same day in most places a test runs.
  const mo = { version: "m".repeat(16), name: "Mo", changedAt: "2026-12-23T12:00:00.000Z" }
  const ana = { version: "n".repeat(16), name: "Ana", changedAt: "2026-12-24T12:00:00.000Z" }
  const rest = "You can go on, or make your own branch to keep the work apart."
  const MO = `Desde: Mo is also working on main (last change Dec 23). ${rest}`
  let repo: string
  let store: string
  let server: Server
  /** Who else the server names, for each version. Null when it can't answer. */
  let others: Record<string, (typeof mo)[]> | null
  /** Each checkout the local computer told the server about: the version it is on, and the one it left. */
  let told: [string, string | null][]
  /** The link the server gives for each version. */
  let links: Record<string, string>
  let url: string

  const say = (event: string) =>
    handleHook({ hook_event_name: event, session_id: "s1", cwd: repo }, { claudePid: process.pid, startSync: () => undefined }).then((answer) => answer.person)
  const sync = async (): Promise<string | undefined> => (await runSync({ repo, kind: "claude" }))?.outcome.state
  /** What Claude Code shows at the start of a turn. The turn then ends with a sync. */
  const turn = async (): Promise<string | null> => {
    const said = await say("UserPromptSubmit")
    await say("Stop")
    await sync()
    return said
  }

  beforeEach(async () => {
    const world = await makeWorld()
    repo = world.a
    store = world.store
    told = []
    links = {}
    others = { [VERSION.draftId]: [mo] }
    server = createServer((req, res) => {
      let text = ""
      req.on("data", (chunk) => (text += chunk))
      req.on("end", () => {
        const id = /drafts\/([a-z0-9]{16})\/checkout/.exec(req.url ?? "")?.[1]
        res.setHeader("content-type", "application/json")
        if (req.method === "POST") return void res.end(JSON.stringify({ id: OWN, ref: `refs/desde/live/u1/${OWN}` }))
        if (!id) return void res.writeHead(204).end()
        if (others === null) return void res.writeHead(500).end()
        told.push([id, (JSON.parse(text) as { left: string | null }).left])
        res.end(JSON.stringify({ others: others[id] ?? [], link: links[id] }))
      })
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    await writeRepoLink(repo, { server: url, projectId: "p1" })
    await writeBranchLink(repo, "main", VERSION)
    await saveToken(url, "secret-token")
    for (const id of [VERSION.draftId, OWN]) {
      await git(repo, ["config", "--add", `url.${store}.insteadOf`, `${url}/git/${id}.git`])
    }
  })
  afterEach(() => new Promise((done) => server.close(done)))

  it("says so once, and sends the changes all the same", async () => {
    await writeFile(join(repo, "page.txt"), "mine")
    expect(await sync()).toBe("synced")
    expect(await git(store, ["show", `${VERSION.ref}:page.txt`])).toBe("mine")
    expect([await turn(), await turn(), await turn()]).toEqual([MO, null, null])
  })

  it("says so again when another person starts, and names everyone", async () => {
    await sync()
    expect(await turn()).toBe(MO)
    others = { [VERSION.draftId]: [ana, mo] }
    await sync()
    expect([await turn(), await turn()]).toEqual([
      `Desde: Ana and Mo are also working on main (last change Dec 24). ${rest}`,
      null,
    ])
    // Nobody new, so there is nothing to say.
    others = { [VERSION.draftId]: [ana] }
    await sync()
    expect(await turn()).toBeNull()
  })

  it("says so again when a person comes back", async () => {
    await sync()
    expect(await turn()).toBe(MO)
    others = {}
    await sync()
    expect(await turn()).toBeNull()
    others = { [VERSION.draftId]: [mo] }
    await sync()
    expect(await turn()).toBe(MO)
  })

  it("keeps showing a real problem, with the warning under it once", async () => {
    await sync()
    const dir = await stateDir(repo)
    const last = (await readLast(dir))!
    await writeLast(dir, { ...last, outcome: { state: "conflict", files: ["a.txt"], theirs: "" } })
    const problem = "Desde: sync is paused. a.txt changed here and in Desde in the same place. Run /desde:sync to choose what to keep."
    expect([await say("UserPromptSubmit"), await say("UserPromptSubmit")]).toEqual([`${problem}\n${MO}`, problem])
  })

  it("says nothing about a branch you have left", async () => {
    await sync()
    await git(repo, ["switch", "-qc", "mine"])
    expect([await turn(), await turn()]).toEqual([null, null])
  })

  it("tells the server which branch it left, until the server has heard it", async () => {
    await sync()
    await git(repo, ["switch", "-q", "--detach"])
    expect(await sync()).toBe("paused")
    await git(repo, ["switch", "-qc", "mine"])
    others = null
    expect(await sync()).toBe("synced")
    others = {}
    await sync()
    await sync()
    expect(told).toEqual([[VERSION.draftId, null], [OWN, VERSION.draftId], [OWN, null]])
  })

  describe("the branch's link", () => {
    const at = (branch: string) => `Desde: ${branch} is at ${url}/projects/demo/${branch}`
    beforeEach(() => {
      links = { [VERSION.draftId]: "/projects/demo/main", [OWN]: "/projects/demo/mine" }
      others = {}
    })

    it("shows the first time the branch goes up, and not on later turns", async () => {
      await sync()
      expect([await turn(), await turn(), await turn()]).toEqual([at("main"), null, null])
      await git(repo, ["switch", "-qc", "mine"])
      expect([await turn(), await turn(), await turn()]).toEqual([null, at("mine"), null])
      // Back on the first one, whose link never changed.
      await git(repo, ["switch", "-q", "main"])
      expect([await turn(), await turn()]).toEqual([null, null])
    })

    it("comes under the warning about somebody else", async () => {
      others = { [VERSION.draftId]: [mo] }
      await sync()
      expect([await turn(), await turn()]).toEqual([`${MO}\n${at("main")}`, null])
    })

    it("waits while there is a real problem, because the branch did not go up", async () => {
      await sync()
      const dir = await stateDir(repo)
      const last = (await readLast(dir))!
      await writeLast(dir, { ...last, outcome: { state: "refused", detail: "Too large." } })
      expect(await say("UserPromptSubmit")).toBe("Desde: the changes were not accepted. Too large.")
      await writeLast(dir, last)
      expect(await say("UserPromptSubmit")).toBe(at("main"))
    })

    it("comes under the list of files that were left out", async () => {
      await writeFile(join(repo, ".env"), "KEY=1")
      await sync()
      expect(await turn()).toBe(`Desde: Not sent to Desde: .env (.env files stay on this computer).\n${at("main")}`)
    })

    it("says nothing about a name that is gone, after a rename since the last sync", async () => {
      await sync()
      await turn()
      await git(repo, ["branch", "-m", "main", "card"])
      expect(await say("UserPromptSubmit")).toBeNull()
      expect(await git(repo, ["config", "--list", "--local"])).not.toContain("branch.main.")
    })

    it("shows again after a rename, because that changes it", async () => {
      await sync()
      await turn()
      await git(repo, ["branch", "-m", "main", "card"])
      links = { [VERSION.draftId]: "/projects/demo/card" }
      await sync()
      expect([await turn(), await turn()]).toEqual([at("card"), null])
    })
  })

  it("doesn't take a renamed branch for another one", async () => {
    await sync()
    await git(repo, ["branch", "-m", "main", "feature-x"])
    await sync()
    expect(told).toEqual([[VERSION.draftId, null], [VERSION.draftId, null]])
  })
})

it("writes nothing in a repo that isn't connected, even when asked to sync", async () => {
  const repo = await makeRepo()
  expect((await runSync({ repo, kind: "claude", inTurn: true }))?.outcome).toEqual({ state: "not-connected" })
  expect(existsSync(join(repo, ".git", "desde"))).toBe(false)
  expect(await git(repo, ["for-each-ref", "refs/desde"])).toBe("")
})

it("says the local computer is signed out when the token is gone", async () => {
  const repo = await makeRepo()
  await writeRepoLink(repo, { server: "https://nobody.test", projectId: "p1" })
  expect((await runSync({ repo, kind: "claude" }))?.outcome).toEqual({ state: "signed-out" })
  const dir = await stateDir(repo)
  expect((await readLast(dir))?.outcome.state).toBe("signed-out")
  await setTurn(dir, "s", process.pid, false)
})
