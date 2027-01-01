import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, readFile } from "node:fs/promises"
import { createServer, request, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { connect, connectByItself, disconnect } from "../connect"
import { git } from "../git"
import { handleHook } from "../hook"
import { readRepoLink, writeRepoLink } from "../link"
import { readToken, saveToken } from "../server-api"
import { makeRepo } from "./helpers"

const SHOP = { id: "p1", name: "Shop", owner: "Acme", repo: "shop" }
const SHOP_TWO = { id: "p2", name: "Shop two", owner: "acme", repo: "Shop" }
const OTHER = { id: "p3", name: "Other", owner: "acme", repo: "other" }

/** A Desde with some projects. It knows one token, `dsv_secret`, and hands that out. */
async function startServer(projects: object[]) {
  const seen: string[] = []
  const state = { accept: true, projects, knows: "dsv_secret" }
  const server: Server = createServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => (body += chunk))
    req.on("end", () => {
      seen.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)} ${body}`)
      res.setHeader("content-type", "application/json")
      if (req.url === "/api/v1/plugin/projects") {
        if (req.headers.authorization !== `Bearer ${state.knows}`) return void res.writeHead(401).end(JSON.stringify({ error: "Sign in again" }))
        return void res.end(JSON.stringify({ projects: state.projects }))
      }
      if (!state.accept) return void res.writeHead(400).end(JSON.stringify({ error: "This approval has expired. Run /desde:connect again" }))
      res.end(JSON.stringify({ token: "dsv_secret" }))
    })
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, state, close: () => new Promise((done) => server.close(done)) }
}

let repo: string
let desde: Awaited<ReturnType<typeof startServer>>
let printed: string[]
let pages: URL[]
const closers: (() => Promise<unknown>)[] = []

const callBack = (page: URL, state: string, code: string): Promise<Response> =>
  fetch(`http://127.0.0.1:${page.searchParams.get("port")}/connected?${new URLSearchParams({ state, code })}`)
/** The test plays the browser: it reads the page's address and calls the local computer back, as the page does. */
const approve = (address: string): void => {
  const page = new URL(address)
  pages.push(page)
  void callBack(page, page.searchParams.get("state")!, "code-1")
}
const nobody = (): void => {
  throw new Error("The browser must not open")
}
const prompt = (): Promise<string | null> =>
  handleHook({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: repo }, { claudePid: process.pid, startSync: () => undefined }).then((answer) => answer.person)

beforeEach(async () => {
  process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
  repo = await makeRepo()
  await git(repo, ["remote", "add", "origin", "https://mo:hunter2@github.com/acme/shop.git"])
  printed = []
  pages = []
  vi.spyOn(console, "log").mockImplementation((...args) => void printed.push(args.join(" ")))
  desde = await startServer([SHOP, OTHER])
  closers.push(desde.close)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(closers.splice(0).map((close) => close()))
})

describe("signing a computer in", () => {
  it("ignores a wrong state, and saves the token and the link after a right one", async () => {
    let wrong: Response | undefined
    let savedTooEarly: unknown
    const result = await connect({
      repo,
      server: `${desde.url}/projects`,
      open: (address) => {
        const page = new URL(address)
        void (async () => {
          // Any program on this computer can call the port. Fetch would tidy this address up.
          await new Promise((done) => request({ port: page.searchParams.get("port"), path: "//" }, done).end())
          wrong = await callBack(page, "somebody-else", "stolen")
          savedTooEarly = await readRepoLink(repo)
          await callBack(page, page.searchParams.get("state")!, "code-1")
        })()
      },
    })
    expect(result).toEqual({ state: "connected", name: "Shop" })
    expect(wrong?.status).toBe(404)
    expect(savedTooEarly).toBeNull()
    expect(await readRepoLink(repo)).toEqual({ server: desde.url, projectId: "p1" })
    expect(await readToken(desde.url)).toBe("dsv_secret")
    expect(desde.seen[0]).toContain("POST /api/v1/plugin/connect/token")
    expect(desde.seen[0]).toContain('"code":"code-1"')
    expect(printed.join("\n")).not.toContain("dsv_secret")
    expect(await readFile(join(repo, ".git", "config"), "utf8")).not.toContain("dsv_secret")
  })

  it("proves with a secret that only this computer has", async () => {
    await connect({ repo, server: desde.url, open: approve })
    const { verifier } = JSON.parse(desde.seen[0]!.slice(desde.seen[0]!.lastIndexOf('{"code"'))) as { verifier: string }
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(pages[0]?.searchParams.get("challenge"))
    expect(printed.join("\n")).not.toContain(verifier)
  })

  it("saves nothing when the code is refused", async () => {
    desde.state.accept = false
    await expect(connect({ repo, server: desde.url, open: approve })).rejects.toThrow("This approval has expired. Run /desde:connect again")
    expect(await readRepoLink(repo)).toBeNull()
    expect(existsSync(join(process.env.XDG_CONFIG_HOME!, "desde"))).toBe(false)
  })

  it("keeps the repo's address on this computer, and names the local computer without its network", async () => {
    await connect({ repo, server: desde.url, open: approve })
    const sent = pages[0]!.href + desde.seen.join("")
    expect(sent).not.toMatch(/acme|shop|hunter2/)
    expect(pages[0]?.searchParams.get("device")).toMatch(/^[^.]+$/)
  })

  it("works outside a repo, and in a repo no project uses", async () => {
    expect(await connect({ repo: null, server: desde.url, open: approve })).toEqual({ state: "signed-in" })
    await git(repo, ["remote", "set-url", "origin", "git@github.com:acme/unknown.git"])
    expect(await connect({ repo, open: nobody })).toEqual({ state: "no-project", address: "acme/unknown" })
    await git(repo, ["remote", "remove", "origin"])
    expect(await connect({ repo, open: nobody })).toEqual({ state: "no-project", address: null })
    expect(await readRepoLink(repo)).toBeNull()
  })
})

describe("/desde:connect on a computer that is signed in", () => {
  beforeEach(() => saveToken(desde.url, "dsv_secret"))

  it("needs no address and no browser", async () => {
    expect(await connect({ repo, open: nobody })).toEqual({ state: "connected", name: "Shop" })
    expect(await readRepoLink(repo)).toEqual({ server: desde.url, projectId: "p1" })
  })

  it("asks which project when several use the repo, and takes the answer", async () => {
    desde.state.projects = [SHOP, SHOP_TWO]
    expect(await connect({ repo, open: nobody })).toEqual({
      state: "choose-project",
      projects: [{ id: "p1", name: "Shop" }, { id: "p2", name: "Shop two" }],
    })
    expect(await readRepoLink(repo)).toBeNull()
    expect(await connect({ repo, projectId: "p2", open: nobody })).toEqual({ state: "connected", name: "Shop two" })
    // Asking again is how a person changes it.
    expect((await connect({ repo, open: nobody })).state).toBe("choose-project")
    await expect(connect({ repo, projectId: "p3", open: nobody })).rejects.toThrow("That project doesn't use this repo.")
  })

  it("signs in again when the token no longer works, and keeps the project", async () => {
    desde.state.projects = [SHOP, SHOP_TWO]
    await writeRepoLink(repo, { server: desde.url, projectId: "p2" })
    await saveToken(desde.url, "dsv_old")
    expect(await connect({ repo, open: approve })).toEqual({ state: "connected", name: "Shop two" })
    expect(await readToken(desde.url)).toBe("dsv_secret")
  })

  it("asks for the address when it can't know it", async () => {
    await saveToken("https://second.test", "dsv_other")
    await expect(connect({ repo, open: nobody })).rejects.toThrow(
      `This computer uses more than one Desde. Say which: /desde:connect ${desde.url} or /desde:connect https://second.test`,
    )
    await writeRepoLink(repo, { server: desde.url, projectId: "p1" })
    expect((await connect({ repo, open: nobody })).state).toBe("connected")
    process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
    await expect(connect({ repo: null, open: nobody })).rejects.toThrow("Say which address: /desde:connect https://desde.example.com")
  })
})

describe("a repo with a new name on GitHub", () => {
  beforeEach(() => saveToken(desde.url, "dsv_secret"))
  const renamed = { ...SHOP, repo: "store", formerNames: ["acme/shop"] }

  it("is found by a computer that still uses the old name, and by one that uses the new one", async () => {
    desde.state.projects = [renamed]
    expect(await connect({ repo, open: nobody })).toEqual({ state: "connected", name: "Shop" })
    await git(repo, ["remote", "set-url", "origin", "git@github.com:acme/Store.git"])
    expect(await connect({ repo, open: nobody })).toEqual({ state: "connected", name: "Shop" })
  })

  it("isn't taken for another repo that has the old name now", async () => {
    desde.state.projects = [renamed, SHOP_TWO]
    expect(await connect({ repo, open: nobody })).toEqual({ state: "connected", name: "Shop two" })
  })
})

describe("connecting by itself", () => {
  it("connects a repo that one project uses, and says so once", async () => {
    await saveToken(desde.url, "dsv_secret")
    await connectByItself(repo)
    expect(await readRepoLink(repo)).toEqual({ server: desde.url, projectId: "p1" })
    expect(await prompt()).toBe("Desde: connected to Shop.")
    expect(await prompt()).toBeNull()
  })

  it("asks once when several projects use the repo", async () => {
    desde.state.projects = [SHOP, SHOP_TWO]
    await saveToken(desde.url, "dsv_secret")
    await connectByItself(repo)
    expect(await readRepoLink(repo)).toBeNull()
    expect(await prompt()).toBe("Desde: several projects use this repo. Run /desde:connect to choose one.")
    await connectByItself(repo)
    expect(await prompt()).toBeNull()
  })

  it("asks when projects in two places use the repo", async () => {
    const second = await startServer([SHOP])
    closers.push(second.close)
    await saveToken(desde.url, "dsv_secret")
    await saveToken(second.url, "dsv_secret")
    await connectByItself(repo)
    expect(await readRepoLink(repo)).toBeNull()
    expect(await prompt()).toContain("several projects")
  })

  it("isn't stopped by another Desde that doesn't answer", async () => {
    await saveToken("http://127.0.0.1:9", "dsv_other")
    await saveToken(desde.url, "dsv_secret")
    await connectByItself(repo)
    expect((await readRepoLink(repo))?.projectId).toBe("p1")
  })

  it.each([
    ["no project uses the repo", () => git(repo, ["remote", "set-url", "origin", "https://github.com/acme/private-thing.git"])],
    ["the local computer is signed out", () => saveToken(desde.url, "dsv_old")],
    ["the repo has no origin", () => git(repo, ["remote", "remove", "origin"])],
  ])("leaves the repo as it is when %s", async (_why, change) => {
    await saveToken(desde.url, "dsv_secret")
    await change()
    const before = await readFile(join(repo, ".git", "config"), "utf8")
    await connectByItself(repo)
    expect(await readFile(join(repo, ".git", "config"), "utf8")).toBe(before)
    expect(existsSync(join(repo, ".git", "desde"))).toBe(false)
    expect(await prompt()).toBeNull()
    expect(existsSync(join(repo, ".git", "desde"))).toBe(false)
    expect(desde.seen.join("")).not.toContain("private-thing")
  })

  it("doesn't change a repo that is connected already", async () => {
    await saveToken(desde.url, "dsv_secret")
    await writeRepoLink(repo, { server: "https://second.test", projectId: "p9" })
    await connectByItself(repo)
    expect(await readRepoLink(repo)).toEqual({ server: "https://second.test", projectId: "p9" })
    expect(desde.seen).toEqual([])
  })
})

describe("/desde:disconnect", () => {
  beforeEach(() => saveToken(desde.url, "dsv_secret"))

  it.each([true, false])("keeps a repo out until /desde:connect, also when it was connected: %s", async (was) => {
    if (was) await connect({ repo, open: nobody })
    await disconnect(repo)
    expect(await readRepoLink(repo)).toBeNull()
    await connectByItself(repo)
    expect(await readRepoLink(repo)).toBeNull()
    expect(await prompt()).toBeNull()
    await connect({ repo, open: nobody })
    expect((await readRepoLink(repo))?.projectId).toBe("p1")
    await git(repo, ["config", "--unset", "desde.server"])
    await connectByItself(repo)
    expect((await readRepoLink(repo))?.projectId).toBe("p1")
  })
})
