import { existsSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { git, readRef } from "../git"
import { handleHook } from "../hook"
import { readBranchLink, writeBranchLink, writeRepoLink } from "../link"
import { messageFor } from "../messages"
import { runSync } from "../run-sync"
import { localRef } from "../snapshot"
import { saveToken } from "../server-api"
import { readLast, setTurn, stateDir } from "../state"
import { makeRepo, makeWorld } from "./helpers"

const VERSION = { projectId: "p1", versionId: "abcdefghijklmnop", ref: "refs/desde/live/u1/abcdefghijklmnop" }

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

  it("says the laptop is signed out when the token ran out", async () => {
    api = { status: 401, error: "Sign in again with /desde:connect" }
    const last = await runSync({ repo, kind: "claude" })
    expect(last?.outcome).toEqual({ state: "signed-out" })
    expect(messageFor(last!)).toBe("Desde: this laptop is signed out. Run /desde:connect.")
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
    const asked = `GET /api/v1/sync/versions/${VERSION.versionId}`
    expect(seen).toEqual([asked, asked])
  })

  it("still saves the turn as an entry when nobody answers, so it isn't taken for a hand edit later", async () => {
    await new Promise((done) => server.close(done))
    await writeFile(join(repo, "a.txt"), "by Claude")
    await runSync({ repo, kind: "claude" })
    const entry = await git(repo, ["log", "-1", "--format=%(trailers:key=Desde-Entry,valueonly)", localRef(VERSION.versionId)])
    expect(entry.trim()).toBe("claude")
  })
})

describe("when somebody else has the branch", () => {
  const TAKEN = "Desde: Mo has unfinished work on main since Dec 23. Your changes here don't show in Desde. Make a branch to show them."
  // Noon, so that it is the same day in most places a test runs.
  const takenBy = { name: "Mo", branch: "main", since: "2026-12-23T12:00:00.000Z" }
  let repo: string
  let server: Server
  let seen: string[]
  let taken: Set<string>

  const say = (event: string) =>
    handleHook({ hook_event_name: event, session_id: "s1", cwd: repo }, { claudePid: process.pid, startSync: () => undefined })
  /** What Claude Code shows at the start of a turn, and the sync at its end. */
  const turn = async (): Promise<string | null> => {
    const said = await say("UserPromptSubmit")
    await say("Stop")
    await runSync({ repo, kind: "claude" })
    return said
  }

  beforeEach(async () => {
    repo = await makeRepo()
    seen = []
    taken = new Set(["main"])
    /** Each version's branch, as the server knows it. */
    const branches = new Map([[VERSION.versionId, "main"]])
    server = createServer((req, res) => {
      let text = ""
      req.on("data", (chunk) => (text += chunk))
      req.on("end", () => {
        seen.push(`${req.method} ${req.url}`)
        if (!req.url?.startsWith("/api/")) return void res.writeHead(404).end()
        const body = (text ? JSON.parse(text) : {}) as { branch?: string }
        const id = /versions\/([a-z0-9]{16})/.exec(req.url)?.[1]
        const branch = body.branch ?? branches.get(id ?? "") ?? ""
        res.setHeader("content-type", "application/json")
        if (taken.has(branch)) return void res.writeHead(409).end(JSON.stringify({ error: "Mo has unfinished work", takenBy: { ...takenBy, branch } }))
        if (id) return void res.writeHead(204).end()
        branches.set("b".repeat(16), branch)
        res.end(JSON.stringify({ id: "b".repeat(16), ref: `refs/desde/live/u1/${"b".repeat(16)}` }))
      })
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    await writeRepoLink(repo, { server: url, projectId: "p1" })
    await saveToken(url, "secret-token")
  })
  afterEach(() => new Promise((done) => server.close(done)))

  it("says so at every prompt, also when nothing was changed here", async () => {
    await turn()
    for (let prompt = 0; prompt < 3; prompt++) expect(await turn()).toBe(TAKEN)
  })

  it.each([["a branch that never synced", false], ["a branch that synced before", true]])("sends nothing and changes nothing on %s", async (_what, linked) => {
    if (linked) await writeBranchLink(repo, "main", VERSION)
    await writeFile(join(repo, "a.txt"), "mine")
    const last = await runSync({ repo, kind: "claude" })
    expect(last?.outcome).toEqual({ state: "taken", by: takenBy })
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("mine")
    expect(await git(repo, ["for-each-ref", "refs/desde"])).toBe("")
    expect(seen).toEqual([linked ? `GET /api/v1/sync/versions/${VERSION.versionId}` : "POST /api/v1/sync/versions"])
    await say("UserPromptSubmit")
    expect(await git(repo, ["for-each-ref", "refs/desde"])).toBe("")
  })

  it("stops saying it on a branch of your own, and says it again back on the taken one", async () => {
    await turn()
    expect(await turn()).toBe(TAKEN)
    await git(repo, ["switch", "-q", "-c", "mine"])
    expect(await turn()).toBeNull()
    expect((await readBranchLink(repo, "mine"))?.link.versionId).toBe("b".repeat(16))
    await git(repo, ["switch", "-q", "main"])
    await turn()
    expect(await turn()).toBe(TAKEN)
  })

  it("asks again for a renamed branch, until its name is free", async () => {
    await writeBranchLink(repo, "main", VERSION)
    taken = new Set(["feature-x"])
    await git(repo, ["branch", "-m", "main", "feature-x"])
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await runSync({ repo, kind: "claude" }))?.outcome).toEqual({ state: "taken", by: { ...takenBy, branch: "feature-x" } })
    }
    expect((await readBranchLink(repo, "feature-x"))?.renamed).toBe(true)
    taken.clear()
    await runSync({ repo, kind: "claude" })
    expect((await readBranchLink(repo, "feature-x"))?.renamed).toBe(false)
  })
})

it("says who has the branch when that person was faster by a moment", async () => {
  // The first question is answered with "free". Then git's push is refused.
  const world = await makeWorld()
  await writeFile(join(world.store, "hooks", "update"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  let asked = 0
  const server = createServer((req, res) => {
    req.resume()
    if (req.method !== "GET") return void res.writeHead(204).end()
    asked += 1
    if (asked === 1) return void res.writeHead(204).end()
    res.writeHead(409).end(JSON.stringify({ error: "taken", takenBy: { name: "Mo", branch: "main", since: "2026-12-23T12:00:00.000Z" } }))
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    await writeRepoLink(world.a, { server: url, projectId: "p1" })
    await writeBranchLink(world.a, "main", VERSION)
    await saveToken(url, "t")
    await git(world.a, ["config", `url.${world.store}.insteadOf`, `${url}/git/${VERSION.versionId}.git`])
    await writeFile(join(world.a, "page.txt"), "mine")
    expect((await runSync({ repo: world.a, kind: "claude" }))?.outcome.state).toBe("taken")
    expect(await readRef(world.a, localRef(VERSION.versionId))).toBeNull()
  } finally {
    await new Promise((done) => server.close(done))
  }
})

it("writes nothing in a repo that isn't connected, even when asked to sync", async () => {
  const repo = await makeRepo()
  expect((await runSync({ repo, kind: "claude", inTurn: true }))?.outcome).toEqual({ state: "not-connected" })
  expect(existsSync(join(repo, ".git", "desde"))).toBe(false)
  expect(await git(repo, ["for-each-ref", "refs/desde"])).toBe("")
})

it("says the laptop is signed out when the token is gone", async () => {
  const repo = await makeRepo()
  await writeRepoLink(repo, { server: "https://nobody.test", projectId: "p1" })
  expect((await runSync({ repo, kind: "claude" }))?.outcome).toEqual({ state: "signed-out" })
  const dir = await stateDir(repo)
  expect((await readLast(dir))?.outcome.state).toBe("signed-out")
  await setTurn(dir, "s", process.pid, false)
})
