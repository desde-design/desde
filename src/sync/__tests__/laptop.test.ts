import { spawn } from "node:child_process"
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import { git, readRef } from "../git"
import { handleHook, type HookInput } from "../hook"
import { cloneId, readBranchLink, readRepoLink, writeBranchLink, writeRepoLink } from "../link"
import { messageFor } from "../messages"
import { runSync } from "../run-sync"
import { localRef, takeSnapshot } from "../snapshot"
import { anyTurnActive, clearEnded, readEnded, readLast, setTurn, stateDir, withSyncLock, writeLast, type LastSync } from "../state"
import { syncOnce } from "../sync"
import { readToken, saveToken } from "../server-api"
import { disconnect, serverOrigin, tooOld } from "../connect"
import { makeRepo } from "./helpers"

let repo: string
let dir: string
const VERSION = { projectId: "p1", versionId: "abcdefghijklmnop", ref: "refs/desde/live/u1/abcdefghijklmnop" }

beforeEach(async () => {
  repo = await makeRepo()
  dir = await stateDir(repo)
})

describe("the link between a branch and its working version", () => {
  it("follows a rename, and is not shared by a copy", async () => {
    await writeBranchLink(repo, "main", VERSION)
    expect(await readBranchLink(repo, "main")).toEqual({ link: VERSION, renamed: false })
    await git(repo, ["branch", "-c", "main", "copy"])
    expect(await readBranchLink(repo, "copy")).toBeNull()
    await git(repo, ["branch", "-m", "main", "feature/new"])
    expect(await readBranchLink(repo, "feature/new")).toEqual({ link: VERSION, renamed: true })
  })

  // A turn that moves to another worktree starts a sync in both, and they share one settings file.
  it("waits while another sync is saving to the same settings file", async () => {
    const lock = join(repo, ".git", "config.lock")
    await writeFile(lock, "")
    setTimeout(() => void rm(lock), 200)
    await writeBranchLink(repo, "main", VERSION)
    expect(await readBranchLink(repo, "main")).toEqual({ link: VERSION, renamed: false })
  })

  it("names a clone and its worktrees, and gives another clone another name", async () => {
    const name = await cloneId(repo)
    const worktree = join(await mkdtemp(join(tmpdir(), "desde-worktree-")), "w")
    await git(repo, ["worktree", "add", "-q", "-b", "other", worktree])
    expect([await cloneId(repo), await cloneId(worktree)]).toEqual([name, name])
    const clone = await mkdtemp(join(tmpdir(), "desde-clone-"))
    await git(clone, ["clone", "-q", repo, "."])
    expect(await cloneId(clone)).not.toBe(name)
  })

  it("is not brought along by a clone", async () => {
    await writeRepoLink(repo, { server: "https://v.test", projectId: "p1" })
    const clone = await mkdtemp(join(tmpdir(), "desde-clone-"))
    await git(clone, ["clone", "-q", repo, "."])
    expect(await readRepoLink(clone)).toBeNull()
  })
})

describe("turns", () => {
  it("counts every open session and the agents it left running", async () => {
    await setTurn(dir, "one", process.pid, true)
    await setTurn(dir, "two", process.pid, false)
    expect(await anyTurnActive(dir)).toBe(true)
    await setTurn(dir, "one", process.pid, false, 1)
    expect(await anyTurnActive(dir)).toBe(true)
    await setTurn(dir, "one", process.pid, false)
    expect(await anyTurnActive(dir)).toBe(false)
  })

  it("stops counting a session that crashed", async () => {
    const child = spawn("sleep", ["30"])
    await setTurn(dir, "gone", child.pid!, true)
    expect(await anyTurnActive(dir)).toBe(true)
    child.kill("SIGKILL")
    await new Promise((done) => child.once("exit", done))
    expect(await anyTurnActive(dir)).toBe(false)
  })
})

it("runs one sync at a time, and once more when somebody asked meanwhile", async () => {
  let runs = 0
  let open: () => void = () => undefined
  const gate = new Promise<void>((done) => (open = done))
  const first = withSyncLock(dir, async () => {
    runs += 1
    if (runs === 1) await gate
    return runs
  })
  while (runs === 0) await new Promise((done) => setTimeout(done, 5))
  expect(await withSyncLock(dir, async () => 99)).toBeNull()
  open()
  expect(await first).toBe(2)
})

describe("hooks", () => {
  const started: string[] = []
  const send = (event: string, more: Partial<HookInput> = {}) =>
    handleHook(
      { hook_event_name: event, session_id: "s1", cwd: repo, ...more },
      { claudePid: process.pid, startSync: (_repo, kind) => started.push(kind) },
    ).then((answer) => answer.person)
  beforeEach(async () => {
    started.length = 0
    await writeRepoLink(repo, { server: "https://v.test", projectId: "p1" })
    await writeBranchLink(repo, "main", VERSION)
  })

  it("does nothing in a repo that is not connected", async () => {
    await git(repo, ["config", "--unset", "desde.server"])
    expect(await send("Stop")).toBeNull()
    expect(started).toEqual([])
  })

  it("looks for a project when Claude Code opens in a repo that is not connected, once the laptop is signed in", async () => {
    await git(repo, ["config", "--unset", "desde.server"])
    process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
    await send("SessionStart", { source: "startup" })
    await saveToken("https://v.test", "dsv_secret")
    await send("SessionStart", { source: "startup" })
    expect(started).toEqual([])
    await git(repo, ["remote", "add", "origin", "https://github.com/acme/shop.git"])
    for (const event of ["UserPromptSubmit", "Stop", "SessionEnd"]) await send(event)
    expect(started).toEqual([])
    await send("SessionStart", { source: "startup" })
    expect(started).toEqual(["hand"])
    await disconnect(repo)
    await send("SessionStart", { source: "startup" })
    expect(started).toEqual(["hand"])
  })

  it("syncs when Claude Code opens and when a turn ends, however it ends", async () => {
    await send("SessionStart", { source: "startup" })
    for (const event of ["Stop", "StopFailure", "Interrupt"]) {
      await send("UserPromptSubmit")
      expect(await anyTurnActive(dir)).toBe(true)
      await send(event)
      expect(await anyTurnActive(dir)).toBe(false)
    }
    await send("SessionStart", { source: "compact" })
    expect(started).toEqual(["hand", "claude", "claude", "claude"])
  })

  it("counts agents as work, and not a dev server left running", async () => {
    await send("Stop", { background_tasks: [{ type: "shell", status: "running" }] })
    expect(await anyTurnActive(dir)).toBe(false)
    await send("Stop", { background_tasks: [{ type: "subagent", status: "running" }] })
    expect(await anyTurnActive(dir)).toBe(true)
  })

  const lastKind = async (): Promise<string> =>
    (await git(repo, ["log", "-1", "--format=%(trailers:key=Desde-Entry,valueonly)", localRef(VERSION.versionId)])).trim()
  /** Someone or something changes a file between two turns. */
  const changeBetweenTurns = (text: string): Promise<void> => writeFile(join(repo, "a.txt"), text)
  /** The entry that the sync after a turn makes, without a server. */
  const save = async (): Promise<void> => {
    const target = { versionId: VERSION.versionId, gitUrl: "", ref: VERSION.ref, authHeader: null }
    const ended = await readEnded(dir)
    await syncOnce({ repo, target, kind: "hand", ended, onSaved: () => clearEnded(dir, ended), turnActive: () => anyTurnActive(dir) })
  }
  /** Claude Code always says at the end of a turn which agents still work. */
  const NO_AGENTS = { background_tasks: [] }

  it("saves hand edits as their own entry when a turn starts", async () => {
    await takeSnapshot(repo, VERSION.versionId, "claude")
    await changeBetweenTurns("by hand")
    await send("UserPromptSubmit")
    expect(await lastKind()).toBe("hand")
    expect(await git(repo, ["status", "--porcelain"])).toBe(" M a.txt")
  })

  describe("changes that Claude may have made outside a turn are not called hand edits", () => {
    beforeEach(async () => {
      await takeSnapshot(repo, VERSION.versionId, "claude")
      await send("UserPromptSubmit")
    })

    it.each([["Esc", "Interrupt"], ["an API error", "StopFailure"]])("after %s, when agents may still work", async (_name, event) => {
      await send(event)
      await save()
      await changeBetweenTurns("by an agent")
      await send("UserPromptSubmit")
      expect(await lastKind()).toBe("hand-or-claude")
    })

    it("until a turn ends that says which agents still work", async () => {
      await send("Interrupt")
      await send("UserPromptSubmit")
      await send("Stop", NO_AGENTS)
      await save()
      await changeBetweenTurns("by hand")
      await send("UserPromptSubmit")
      expect(await lastKind()).toBe("hand")
    })

    it("also in another session, and after /clear", async () => {
      await send("Interrupt")
      await save()
      await changeBetweenTurns("by an agent")
      await send("UserPromptSubmit", { session_id: "s2" })
      expect(await lastKind()).toBe("hand-or-claude")
      await send("Interrupt", { session_id: "s2" })
      started.length = 0
      await send("SessionStart", { session_id: "s3", source: "clear" })
      expect(started).toEqual(["hand-or-claude"])
      await send("UserPromptSubmit", { session_id: "s3" })
      await send("Stop", { session_id: "s3", ...NO_AGENTS })
      await save()
      await changeBetweenTurns("by hand")
      await send("UserPromptSubmit", { session_id: "s3" })
      expect(await lastKind()).toBe("hand")
    })

    it("once, after Claude Code was killed in the middle of a turn", async () => {
      const child = spawn("sleep", ["30"])
      await setTurn(dir, "s1", child.pid!, true)
      child.kill("SIGKILL")
      await new Promise((done) => child.once("exit", done))
      started.length = 0
      await send("SessionStart", { source: "resume" })
      await send("SessionStart", { source: "startup" })
      expect(started).toEqual(["hand-or-claude", "hand"])
    })
  })

  describe("what a turn's entry says", () => {
    const SAID = { ...NO_AGENTS, last_assistant_message: "The heading is blue now. I also looked at the footer, which is fine." }
    /** The entries this laptop has made, newest first. */
    const entries = async () =>
      (await git(repo, ["log", "--format=%(trailers:key=Desde-Entry,valueonly,separator=)%x09%(trailers:key=Desde-Said,valueonly,separator=)%x09%(trailers:key=Desde-Stopped,valueonly,separator=)", localRef(VERSION.versionId), "--not", "main"]))
        .split("\n")
        .map((line) => {
          const [kind, said = "", stopped] = line.split("\t")
          return { kind, said: decodeURIComponent(said), stopped: stopped === "yes" }
        })
    beforeEach(async () => {
      await takeSnapshot(repo, VERSION.versionId, "claude")
      await send("UserPromptSubmit", { prompt: "A SECRET WISH" } as never)
      await writeFile(join(repo, "a.txt"), "blue")
    })

    it("is the first sentence of the answer, and never the prompt", async () => {
      await send("Stop", SAID)
      const kept = await readFile(join(dir, "ended.json"), "utf8")
      expect(kept).not.toMatch(/SECRET|footer/)
      await save()
      expect((await entries())[0]).toEqual({ kind: "claude", said: "The heading is blue now.", stopped: false })
      expect(await git(repo, ["log", "--format=%B", localRef(VERSION.versionId)])).not.toMatch(/SECRET|footer/)
      expect(await readEnded(dir)).toBeNull()
    })

    it.each(["Interrupt", "StopFailure", "SessionEnd"])("is that it was stopped, after %s", async (event) => {
      // After an API error, this is the error and not Claude's answer.
      await send(event, { last_assistant_message: "API Error: 529 Overloaded" })
      await save()
      expect((await entries())[0]).toEqual({ kind: "claude", said: "", stopped: true })
    })

    it("stays right when the next prompt comes before the sync", async () => {
      await send("Stop", SAID)
      await send("UserPromptSubmit")
      expect((await entries())[0]).toEqual({ kind: "claude", said: "The heading is blue now.", stopped: false })
      await writeFile(join(repo, "a.txt"), "green")
      await send("Stop", { ...NO_AGENTS, last_assistant_message: "Now it is green." })
      await save()
      expect((await entries()).slice(0, 2).map((entry) => entry.said)).toEqual(["Now it is green.", "The heading is blue now."])
    })

    it("is saved while the laptop is signed out too, so later work doesn't get it", async () => {
      process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
      await send("Stop", SAID)
      expect((await runSync({ repo, kind: "claude" }))?.outcome).toEqual({ state: "signed-out" })
      await writeFile(join(repo, "a.txt"), "by hand")
      await send("UserPromptSubmit")
      expect((await entries()).slice(0, 2)).toEqual([
        { kind: "hand", said: "", stopped: false },
        { kind: "claude", said: "The heading is blue now.", stopped: false },
      ])
    })

    it("is not kept for later when the turn changed nothing", async () => {
      await writeFile(join(repo, "a.txt"), "one")
      await send("Stop", SAID)
      await save()
      await writeFile(join(repo, "a.txt"), "by hand")
      await send("UserPromptSubmit")
      expect((await entries())[0]).toEqual({ kind: "hand", said: "", stopped: false })
    })

    it("is each answer in turn while agents work, in one entry", async () => {
      await send("Stop", { last_assistant_message: "The agent is at work.", ...{ background_tasks: [{ type: "subagent", status: "running" }] } })
      await save()
      const id = (): Promise<string> => git(repo, ["log", "-1", "--format=%(trailers:key=Desde-Turn,valueonly,separator=)", localRef(VERSION.versionId)])
      expect((await entries())[0]).toEqual({ kind: "claude", said: "The agent is at work.", stopped: false })
      const first = await id()
      await writeFile(join(repo, "a.txt"), "by the agent")
      await send("UserPromptSubmit")
      await send("Stop", { ...NO_AGENTS, last_assistant_message: "The agent made it blue." })
      await save()
      expect(await id()).toBe(first)
      expect((await entries())[0]).toEqual({ kind: "claude", said: "The agent made it blue.", stopped: false })
    })

    it("keeps the last answer when Claude Code quits while agents work, and none when a turn was running", async () => {
      await send("Stop", { last_assistant_message: "The agent is at work.", background_tasks: [{ type: "subagent", status: "running" }] })
      await send("SessionEnd", { reason: "other" })
      expect(await readEnded(dir)).toMatchObject({ said: "The agent is at work.", stopped: false })
      // The same, when that sentence went up before. The turn itself was not stopped.
      await send("UserPromptSubmit")
      await send("Stop", { last_assistant_message: "The agent is at work.", background_tasks: [{ type: "subagent", status: "running" }] })
      await save()
      await send("SessionEnd", { reason: "other" })
      expect(await readEnded(dir)).toMatchObject({ said: null, stopped: false })
      await save()
      await send("UserPromptSubmit")
      await writeFile(join(repo, "a.txt"), "more")
      await send("SessionEnd", { reason: "other" })
      expect(await readEnded(dir)).toMatchObject({ said: null, stopped: true })
    })

    it("says nothing while another session is at work, because its work goes up too", async () => {
      await send("UserPromptSubmit", { session_id: "s2" })
      await send("Stop", SAID)
      await save()
      // Sent at once, and not when the other one is done.
      expect(await readEnded(dir)).toBeNull()
      expect((await entries())[0]).toEqual({ kind: "claude", said: "", stopped: false })
      await send("Stop", { session_id: "s2", ...NO_AGENTS, last_assistant_message: "2 + 2 = 4." })
      await save()
      expect((await entries())[0]).toEqual({ kind: "claude", said: "", stopped: false })
    })
  })

  it("does not say who made the changes from before the first sync", async () => {
    await changeBetweenTurns("before connecting")
    await takeSnapshot(repo, VERSION.versionId, "hand")
    expect(await lastKind()).toBe("hand-or-claude")
  })

  it("shows a problem at every prompt until sync works again", async () => {
    const last: LastSync = { branch: "main", outcome: { state: "conflict", files: ["a.txt"], theirs: "" }, packages: [], at: "" }
    await writeLast(dir, last)
    for (let prompt = 0; prompt < 3; prompt++) {
      expect(await send("UserPromptSubmit")).toContain("a.txt changed here and in Desde")
    }
    await writeLast(dir, { ...last, outcome: { state: "synced", commit: "", written: [], sent: true, skipped: [] } })
    expect(await send("UserPromptSubmit")).toBeNull()
  })

  it("names the files it left out once, and again when the list changes", async () => {
    const skipped = (path: string): LastSync => ({
      branch: "main",
      outcome: { state: "synced", commit: "", written: [], sent: true, skipped: [{ path, reason: "env" }] },
      packages: [],
      at: "",
    })
    await writeLast(dir, skipped(".env"))
    expect(await send("UserPromptSubmit")).toContain(".env")
    expect(await send("UserPromptSubmit")).toBeNull()
    await writeLast(dir, { ...skipped(".env.test"), shown: (await readLast(dir))?.shown })
    expect(await send("UserPromptSubmit")).toContain(".env.test")
  })

  it("adds no entry of its own after a refusal, so the next sync sends one", async () => {
    await writeLast(dir, { branch: "main", outcome: { state: "refused", detail: "too big" }, packages: [], at: "" })
    await writeFile(join(repo, "a.txt"), "by hand")
    expect(await send("UserPromptSubmit")).toContain("too big")
    expect(await readRef(repo, localRef(VERSION.versionId))).toBeNull()
  })

  describe("when sync crashes", () => {
    beforeEach(async () => {
      process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
      await writeFile(join(repo, "locked.txt"), "x")
      await chmod(join(repo, "locked.txt"), 0)
    })

    it("still starts the turn and shows what the last sync said", async () => {
      await writeLast(dir, { branch: "main", outcome: { state: "crashed", detail: "disk full" }, packages: [], at: "" })
      expect(await send("UserPromptSubmit")).toBe("Desde: sync failed on this computer. disk full")
      expect(await anyTurnActive(dir)).toBe(true)
    })

    it("saves the crash and tells the server, without the details", async () => {
      const seen: unknown[] = []
      const server = createServer((req, res) => {
        let body = ""
        req.on("data", (chunk) => (body += chunk))
        req.on("end", () => {
          seen.push([req.method, req.url, JSON.parse(body)])
          res.writeHead(204).end()
        })
      })
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      try {
        await writeRepoLink(repo, { server: url, projectId: "p1" })
        await saveToken(url, "t")
        const last = await runSync({ repo, kind: "claude" })
        expect(last?.outcome).toMatchObject({ state: "crashed", detail: expect.stringContaining("locked.txt") })
        expect((await readLast(dir))?.outcome.state).toBe("crashed")
        expect(seen).toEqual([
          ["PUT", `/api/v1/sync/versions/${VERSION.versionId}/problem`, { clone: await git(repo, ["config", "desde.clone"]), problem: { state: "crashed", files: [], detail: "" } }],
        ])
      } finally {
        server.close()
      }
    })
  })

  it("keeps a problem on record when the next sync only waited", async () => {
    process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
    await saveToken("https://v.test", "t")
    await writeLast(dir, { branch: "main", outcome: { state: "conflict", files: ["a.txt"], theirs: "" }, packages: [], at: "" })
    await setTurn(dir, "other", process.pid, true)
    expect((await runSync({ repo, kind: "hand" }))?.outcome.state).toBe("waiting")
    expect((await readLast(dir))?.outcome.state).toBe("conflict")
  })
})

it("names the program that is too old, and only that one", () => {
  expect(tooOld("2.38.0", "20.0.0")).toBeNull()
  expect(tooOld("2.50.1 (Apple Git-155)", "v24.1.0")).toBeNull()
  expect(tooOld("2.37.9", "20.0.0")).toBe("Desde needs git 2.38 or newer. This computer has 2.37.9. Update git, then run /desde:connect again.")
  expect(tooOld("2.38.0", "18.20.4")).toBe("Desde needs Node 20 or newer. This computer has 18.20.4. Update Node, then run /desde:connect again.")
})

it("names files that were not sent and packages to install", () => {
  const outcome = { state: "synced", commit: "", written: ["package.json"], sent: true, skipped: [{ path: ".env", reason: "env" }] } as const
  const text = messageFor({ branch: "main", outcome: { ...outcome, written: [], skipped: [...outcome.skipped] }, packages: ["package.json"], at: "" })
  expect(text).toBe("Desde: package.json changed in Desde. Install your packages again. Not sent to Desde: .env (.env files stay on this laptop).")
})

it("keeps a token in a file only this user can read", async () => {
  process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
  await saveToken("https://one.test", "t1")
  await saveToken("https://two.test", "t2")
  expect(await readToken("https://one.test")).toBe("t1")
  const file = join(process.env.XDG_CONFIG_HOME, "desde", "connections.json")
  expect((await stat(file)).mode & 0o777).toBe(0o600)
  expect(await readFile(file, "utf8")).toContain("t2")
})

it("reads an address the way people type it", () => {
  expect(serverOrigin("desde.example.com/projects")).toBe("https://desde.example.com")
  expect(serverOrigin("http://desde.localhost:3100/")).toBe("http://desde.localhost:3100")
})
