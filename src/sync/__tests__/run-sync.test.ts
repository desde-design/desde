import { existsSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { git } from "../git"
import { writeBranchLink, writeRepoLink } from "../link"
import { messageFor } from "../messages"
import { runSync } from "../run-sync"
import { saveToken } from "../server-api"
import { readLast, setTurn, stateDir } from "../state"
import { makeRepo } from "./helpers"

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

  it("says the repo isn't connected when the token ran out", async () => {
    api = { status: 401, error: "Connect this repo again with /desde:connect" }
    const last = await runSync({ repo, kind: "claude" })
    expect(last?.outcome).toEqual({ state: "not-connected" })
    expect(messageFor(last!)).toBe("Desde: this repo isn't connected. Run /desde:connect.")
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
    expect(seen).toEqual([`PUT /api/v1/sync/versions/${VERSION.versionId}/branch`])
  })
})

it("writes nothing in a repo that isn't connected, even when asked to sync", async () => {
  const repo = await makeRepo()
  expect((await runSync({ repo, kind: "claude", inTurn: true }))?.outcome).toEqual({ state: "not-connected" })
  expect(existsSync(join(repo, ".git", "desde"))).toBe(false)
  expect(await git(repo, ["for-each-ref", "refs/desde"])).toBe("")
})

it("says the repo isn't connected when the token is gone", async () => {
  const repo = await makeRepo()
  await writeRepoLink(repo, { server: "https://nobody.test", projectId: "p1" })
  expect((await runSync({ repo, kind: "claude" }))?.outcome).toEqual({ state: "not-connected" })
  const dir = await stateDir(repo)
  expect((await readLast(dir))?.outcome.state).toBe("not-connected")
  await setTurn(dir, "s", process.pid, false)
})
