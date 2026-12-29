import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { check } from "../check"
import { git, readRef, tryGit } from "../git"
import { handleHook, type HookAnswer, type HookInput } from "../hook"
import { writeBranchLink, writeRepoLink } from "../link"
import { CHECK_RULE } from "../messages"
import { runSync } from "../run-sync"
import { saveToken } from "../server-api"
import { localRef } from "../snapshot"
import { ownerOf, readEnded, readLast, stateDir, writeJson, writeNotice, type PrototypeAddress } from "../state"
import { makeRepo, makeWorld, sync, type World } from "./helpers"

/** `/desde:check` sends the work in the middle of a turn, so that Claude can look at it. Rules R3, R5 and R6. */

const VERSION = { projectId: "p1", draftId: "abcdefghijklmnop", ref: "refs/desde/live/u1/abcdefghijklmnop" }
const PAGE = "/projects/shop/main"
const PROTOTYPE = "http://wv-abc.apps.desde.localhost:3100"
const NO_AGENTS = { background_tasks: [] }

let world: World
let repo: string
let dir: string
let url: string
let server: Server
/** What the server was asked, without the body. */
let asked: string[]
let prototype: PrototypeAddress | undefined

const hook = (event: string, more: Partial<HookInput> = {}, claudePid = process.pid): Promise<HookAnswer> =>
  handleHook({ hook_event_name: event, session_id: "s1", cwd: repo, ...more }, { claudePid, startSync: () => undefined })
const write = (text: string, name = "page.txt") => writeFile(join(repo, name), text)
const run = (session: string | undefined = "s1") => check(repo, session, 2, 20)
const inDesde = async (name = "page.txt") => (await tryGit(world.store, ["show", `${VERSION.ref}:${name}`])).stdout
/** The other computer sends its own work to the same version. */
const fromTheOther = async (name: string, text: string) => {
  await writeFile(join(world.b, name), text)
  await sync(world, world.b, { target: { draftId: VERSION.draftId, gitUrl: world.store, ref: VERSION.ref, authHeader: null }, choice: "bring-in" })
}

beforeEach(async () => {
  process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
  world = await makeWorld()
  repo = await git(world.a, ["rev-parse", "--show-toplevel"])
  dir = await stateDir(repo)
  asked = []
  prototype = { canShow: true, address: PROTOTYPE }
  server = createServer((req, res) => {
    let text = ""
    req.on("data", (chunk) => (text += chunk))
    req.on("end", () => {
      asked.push(`${req.method} ${req.url?.replace(/^.*\//, "")}`)
      if (!req.url?.endsWith("/checkout")) return void res.writeHead(204).end()
      const wantsPrototype = (JSON.parse(text) as { prototype?: boolean }).prototype === true
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ others: [], link: PAGE, project: "Shop", ...(wantsPrototype ? { prototype } : {}) }))
    })
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  await writeRepoLink(repo, { server: url, projectId: "p1" })
  await writeBranchLink(repo, "main", VERSION)
  await saveToken(url, "secret-token")
  await git(repo, ["config", "--add", `url.${world.store}.insteadOf`, `${url}/git/${VERSION.draftId}.git`])
  await runSync({ repo, kind: "hand" })
  await hook("UserPromptSubmit")
  asked = []
})
afterEach(() => new Promise((done) => server.close(done)))

describe("a check", () => {
  it("sends the work, and says where to look without giving a key away", async () => {
    await write("mine")
    const said = await run()
    expect(await inDesde()).toBe("mine")
    expect(said).toBe(
      ["Sent to Desde. This is check 1 of 2 in this turn.", `The page in Desde: ${url}${PAGE}`, `The prototype's own address: ${PROTOTYPE}`].join("\n"),
    )
    expect(said).not.toMatch(/secret|token|key|~c/)
  })

  it("prints one address when the other one would work like a key", async () => {
    prototype = { canShow: true, address: null }
    expect(await run()).toBe(`Sent to Desde. This is check 1 of 2 in this turn.\nThe page in Desde: ${url}${PAGE}`)
  })

  it("names the files that never go up, because they can be why something is missing", async () => {
    await write("KEY=1", ".env")
    expect(await run()).toContain("Not sent to Desde: .env")
  })

  it("happens at most twice in a turn, and then sends nothing more", async () => {
    await write("one")
    expect(await run()).toContain("check 1 of 2")
    // A message in the middle of a turn doesn't start another one.
    await hook("UserPromptSubmit")
    await write("two")
    expect(await run()).toContain("check 2 of 2")
    await write("three")
    expect(await run()).toBe(
      "Not sent. This turn has had its two checks. Finish your turn now, and say what you checked and what is still wrong. The work syncs by itself when the turn ends.",
    )
    expect(await inDesde()).toBe("two")
    await hook("Stop", NO_AGENTS)
    await hook("UserPromptSubmit")
    expect(await run()).toContain("check 1 of 2")
  })

  it("waits for another sync to end", async () => {
    await writeJson(join(dir, "lock.json"), await ownerOf(process.pid))
    setTimeout(() => void rm(join(dir, "lock.json")), 60)
    await write("mine")
    expect(await check(repo, "s1", 40, 20)).toContain("check 1 of 2")
  })

  const RUNNING = { background_tasks: [{ id: "a1", type: "subagent", status: "running" }] }
  const OTHERS = "Another Claude Code session is working in this folder too, so the page can show its unfinished work. Leave that work alone, and say so."

  it("goes on while another session is at work here, or its agents are, and says so", async () => {
    await write("mine")
    await hook("UserPromptSubmit", { session_id: "s2" })
    const said = await run()
    expect(said).toContain("check 1 of 2")
    expect(said).toContain(OTHERS)
    expect(await inDesde()).toBe("mine")
    await hook("Stop", { session_id: "s2", ...RUNNING })
    expect(await run()).toContain(OTHERS)
    await hook("Stop", { session_id: "s2", ...NO_AGENTS })
    await hook("Stop", NO_AGENTS)
    await hook("UserPromptSubmit")
    expect(await run()).not.toContain("Another Claude Code session")
  })

  it("goes on while an agent from the turn before is at work, with two new checks for each turn", async () => {
    for (const text of ["one", "two", "three"]) {
      await write(text)
      expect(await run()).toContain("check 1 of 2")
      expect(await inDesde()).toBe(text)
      await write(`${text} again`)
      expect(await run()).toContain("check 2 of 2")
      await hook("Stop", RUNNING)
      await hook("UserPromptSubmit")
    }
  })

  it("can run outside a turn, without a limit", async () => {
    await hook("Stop", NO_AGENTS)
    for (const session of ["s1", undefined, undefined]) expect(await check(repo, session, 2, 20)).toMatch(/^Sent to Desde\.\n/)
  })
})

describe("no check", () => {
  const FINISH =
    "Finish your turn without looking in Desde. Say in one sentence that you didn't look, and why. Don't run another Desde command, don't change anything to solve this, and don't ask the person to choose. The work stays safe on this computer, and the sync at the end of the turn handles it."

  /** Nothing changed on the local computer, in Desde, or in what Claude Code shows the person. */
  async function expectNoCheck(because: string | RegExp, session = "s1"): Promise<string> {
    const files = async () => [await readFile(join(repo, "page.txt"), "utf8"), await git(repo, ["status", "--porcelain"])]
    const before = [...(await files()), await readRef(world.store, VERSION.ref), await readLast(dir)]
    asked = []
    const said = await run(session)
    expect([...(await files()), await readRef(world.store, VERSION.ref), await readLast(dir)]).toEqual(before)
    expect(asked.filter((line) => line.endsWith("problem"))).toEqual([])
    expect(said.startsWith("Not checked. ")).toBe(true)
    expect(said.endsWith(FINISH)).toBe(true)
    if (typeof because === "string") expect(said).toContain(because)
    else expect(said).toMatch(because)
    expect(said).not.toContain(PROTOTYPE)
    return said
  }

  it("when the server can't be reached", async () => {
    await write("mine")
    await git(repo, ["config", "--unset-all", `url.${world.store}.insteadOf`])
    await new Promise((done) => server.close(done))
    await expectNoCheck("Desde can't be reached")
  })

  it("when the local computer is signed out", async () => {
    await write("mine")
    process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
    await expectNoCheck("Signed out")
  })

  it("while a git step isn't finished", async () => {
    await git(repo, ["switch", "-q", "--detach"])
    await expectNoCheck("No branch is checked out.")
  })

  it("when Desde refuses the work", async () => {
    await writeFile(join(world.store, "hooks", "pre-receive"), "#!/bin/sh\necho 'No room left' >&2\nexit 1\n", { mode: 0o755 })
    await write("mine")
    await expectNoCheck("No room left")
  })

  it("when the same place changed on two computers", async () => {
    await fromTheOther("page.txt", "theirs")
    await write("mine")
    await expectNoCheck("Sync conflict")
    // The sync after the turn says so, as always.
    await hook("Stop", NO_AGENTS)
    expect((await runSync({ repo, kind: "claude" }))?.outcome.state).toBe("conflict")
  })

  it("when Desde has newer work, which comes at the end of the turn", async () => {
    await fromTheOther("theirs.txt", "theirs")
    await write("mine")
    await expectNoCheck("Desde has newer work for this branch")
    expect(await tryGit(repo, ["cat-file", "-e", ":theirs.txt"])).not.toMatchObject({ code: 0 })
    await hook("Stop", NO_AGENTS)
    expect((await runSync({ repo, kind: "claude" }))?.outcome.state).toBe("synced")
    expect(await readFile(join(repo, "theirs.txt"), "utf8")).toBe("theirs")
    expect(await inDesde()).toBe("mine")
  })

  it("when Desde has older work for a branch that never synced here", async () => {
    await fromTheOther("page.txt", "theirs")
    await git(repo, ["update-ref", "-d", `refs/desde/shared/${VERSION.draftId}`])
    await write("mine")
    await expectNoCheck("Choose what to keep")
  })

  it("when this server has no address to look at", async () => {
    await write("mine")
    prototype = { canShow: false, address: null }
    expect(await run()).toMatch(/^Not checked\. The work is in Desde, but this server can't show work that isn't pushed: every prototype on it shares one address\./)
    prototype = undefined
    expect(await run()).toMatch(/^Not checked\. The work is in Desde, but the server didn't say where it opens\./)
  })

  it("in a repo that isn't connected, which stays as it is", async () => {
    const plain = await makeRepo()
    expect(await check(plain, "s1", 2, 20)).toMatch(/^Not checked\. This repo isn't connected to Desde\./)
    expect((await tryGit(plain, ["for-each-ref", "refs/desde"])).stdout).toBe("")
    expect(await check(tmpdir(), "s1", 2, 20)).toMatch(/^Not checked\. This folder isn't in a git repo\./)
  })
})

describe("the rule Claude gets", () => {
  it.each(["startup", "resume", "clear", "compact"])("comes at the start of a conversation, after %s", async (source) => {
    expect(await hook("SessionStart", { source })).toEqual({ person: null, claude: CHECK_RULE })
  })

  it("doesn't come in a repo that isn't connected", async () => {
    const plain = await makeRepo()
    for (const event of ["SessionStart", "UserPromptSubmit"]) expect(await hook(event, { cwd: plain })).toEqual({ person: null, claude: null })
  })

  it("comes with the first prompt after the repo connected by itself", async () => {
    await writeNotice(repo, "Desde: connected to Shop.")
    expect(await hook("UserPromptSubmit")).toMatchObject({ person: expect.stringContaining("Desde: connected to Shop."), claude: CHECK_RULE })
    expect(await hook("UserPromptSubmit")).toMatchObject({ claude: null })
  })
})

it("sends a turn at its end, also when it left an agent running or another session is at work", async () => {
  await hook("UserPromptSubmit", { session_id: "s2" })
  await write("one")
  await hook("Stop", { background_tasks: [{ id: "a1", type: "subagent", status: "running" }] })
  expect((await runSync({ repo, kind: "claude" }))?.outcome.state).toBe("synced")
  expect(await inDesde()).toBe("one")
  // Nobody's turn has ended since, so this is half of somebody's work.
  await write("half")
  expect((await runSync({ repo, kind: "claude" }))?.outcome.state).toBe("waiting")
  expect(await inDesde()).toBe("one")
})

it("puts no sentence on an entry that also has another session's work", async () => {
  await hook("UserPromptSubmit", { session_id: "s2" })
  await write("half of the other's")
  await run()
  await hook("Stop", { session_id: "s2", ...NO_AGENTS })
  await runSync({ repo, kind: "claude" })
  await hook("Stop", { ...NO_AGENTS, last_assistant_message: "2 + 2 = 4." })
  expect(await readEnded(dir)).toMatchObject({ said: null, stopped: false })
})

it("belongs to the turn's one entry", async () => {
  await write("wrong")
  await run()
  await write("right")
  await run()
  await hook("Stop", { ...NO_AGENTS, last_assistant_message: "It is right." })
  await runSync({ repo, kind: "claude" })
  const log = await git(repo, ["log", "-3", "--format=%(trailers:key=Desde-Turn,valueonly,separator=) %(trailers:key=Desde-Said,valueonly,separator=)", localRef(VERSION.draftId)])
  const [end, second, first] = log.split("\n").map((line) => line.split(" "))
  expect(end![0]).toMatch(/^[0-9a-f-]{36}$/)
  expect([second![0], first![0]]).toEqual([end![0], end![0]])
  expect(decodeURIComponent(end![1]!)).toBe("It is right.")
})
