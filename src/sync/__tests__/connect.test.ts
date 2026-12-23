import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, readFile } from "node:fs/promises"
import { createServer, request, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { connect } from "../connect"
import { git } from "../git"
import { readRepoLink } from "../link"
import { readToken } from "../server-api"
import { makeRepo } from "./helpers"

/** The test plays the browser: it reads the page's address and calls the laptop back, as the page does. */
describe("connect", () => {
  let repo: string
  let server: Server
  let url: string
  let seen: string[]
  let accept: boolean
  let printed: string[]

  beforeEach(async () => {
    process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
    repo = await makeRepo()
    await git(repo, ["remote", "add", "origin", "https://mo:hunter2@github.com/acme/shop.git"])
    seen = []
    accept = true
    printed = []
    vi.spyOn(console, "log").mockImplementation((...args) => void printed.push(args.join(" ")))
    server = createServer((req, res) => {
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => {
        seen.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)} ${body}`)
        res.setHeader("content-type", "application/json")
        if (!accept) return void res.writeHead(400).end(JSON.stringify({ error: "This approval has expired. Run /desde:connect again" }))
        res.end(JSON.stringify({ token: "dsv_secret", project: { id: "p1", slug: "shop", name: "Shop" } }))
      })
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await new Promise((done) => server.close(done))
  })

  const callBack = (page: URL, state: string, code: string): Promise<Response> =>
    fetch(`http://127.0.0.1:${page.searchParams.get("port")}/connected?${new URLSearchParams({ state, code })}`)

  it("ignores a wrong state, and saves the link and the token after a right one", async () => {
    let wrong: Response | undefined
    let savedTooEarly: unknown
    const name = await connect({
      repo,
      server: `${url}/projects`,
      open: (address) => {
        const page = new URL(address)
        void (async () => {
          // Any program on this laptop can call the port. Fetch would tidy this address up.
          await new Promise((done) => request({ port: page.searchParams.get("port"), path: "//" }, done).end())
          wrong = await callBack(page, "somebody-else", "stolen")
          savedTooEarly = await readRepoLink(repo)
          await callBack(page, page.searchParams.get("state")!, "code-1")
        })()
      },
    })
    expect(name).toBe("Shop")
    expect(wrong?.status).toBe(404)
    expect(savedTooEarly).toBeNull()
    expect(await readRepoLink(repo)).toEqual({ server: url, projectId: "p1" })
    expect(await readToken(url)).toBe("dsv_secret")
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain("POST /api/v1/connect/token")
    expect(seen[0]).toContain('"code":"code-1"')
    expect(printed.join("\n")).not.toContain("dsv_secret")
    expect(await readFile(join(repo, ".git", "config"), "utf8")).not.toContain("dsv_secret")
  })

  it("proves with a secret that only this laptop has", async () => {
    let challenge: string | null = null
    await connect({
      repo,
      server: url,
      open: (address) => {
        const page = new URL(address)
        challenge = page.searchParams.get("challenge")
        void callBack(page, page.searchParams.get("state")!, "code-1")
      },
    })
    const { verifier } = JSON.parse(seen[0]!.slice(seen[0]!.lastIndexOf('{"code"'))) as { verifier: string }
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(challenge)
    expect(printed.join("\n")).not.toContain(verifier)
  })

  it("saves nothing when the code is refused", async () => {
    accept = false
    const attempt = connect({
      repo,
      server: url,
      open: (address) => {
        const page = new URL(address)
        void callBack(page, page.searchParams.get("state")!, "code-1")
      },
    })
    await expect(attempt).rejects.toThrow("This approval has expired. Run /desde:connect again")
    expect(await readRepoLink(repo)).toBeNull()
    expect(existsSync(join(process.env.XDG_CONFIG_HOME!, "desde"))).toBe(false)
  })

  it.each([
    ["https://mo:hunter2@github.com/acme/shop.git", "https://github.com/acme/shop.git"],
    ["https://mo:hunter2@more@github.com/acme/shop.git", "https://github.com/acme/shop.git"],
    ["ssh://git:hunter2@github.com/acme/shop.git", "ssh://github.com/acme/shop.git"],
    ["git@github.com:acme/shop.git", "git@github.com:acme/shop.git"],
  ])("keeps a password in %s on this laptop", async (remote, sent) => {
    await git(repo, ["remote", "set-url", "origin", remote])
    let page: URL | undefined
    await connect({
      repo,
      server: url,
      open: (address) => {
        page = new URL(address)
        void callBack(page, page.searchParams.get("state")!, "code-1")
      },
    })
    expect(page?.searchParams.get("remote")).toBe(sent)
    expect(page?.href + seen.join("") + printed.join("")).not.toContain("hunter2")
  })

  it("says what to do in a repo with no origin", async () => {
    await git(repo, ["remote", "remove", "origin"])
    await expect(connect({ repo, server: url, open: () => undefined })).rejects.toThrow(
      "This repo has no remote named origin. Desde uses its address to find the project.",
    )
  })
})
