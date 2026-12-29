import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import { git } from "../git"
import { handleHook, startDetachedSync, type HookInput } from "../hook"
import { writeRepoLink } from "../link"
import { anyTurnActive, stateDir, userDir } from "../state"
import { makeRepo } from "./helpers"

/** Which folders a turn syncs, and when: X20 and X21 in the plan. */

let repo: string
let started: string[]
const AGENT = { background_tasks: [{ type: "subagent", status: "running" }] }

const connectRepo = (folder: string): Promise<void> => writeRepoLink(folder, { server: "https://v.test", projectId: "p1" })
const send = (event: string, cwd: string, more: Partial<HookInput> = {}, claudePid = process.pid) =>
  handleHook(
    { hook_event_name: event, session_id: "s1", cwd, ...more },
    { claudePid, startSync: (folder, kind) => started.push(`${kind} ${folder}`) },
  ).then((answer) => answer.person)
/** Read from the marks themselves, so a folder that is gone still counts. */
const marksIn = async (dir: string): Promise<string[]> =>
  existsSync(join(dir, "turns")) ? (await readdir(join(dir, "turns"))).filter((name) => name.endsWith(".json")) : []
const savedTurns = async (): Promise<string[]> =>
  existsSync(join(userDir(), "turns")) ? readdir(join(userDir(), "turns")) : []

beforeEach(async () => {
  process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
  started = []
  repo = await makeRepo()
  await connectRepo(repo)
})

describe("quitting Claude Code", () => {
  it("in the middle of a turn sends the work", async () => {
    await send("UserPromptSubmit", repo)
    await send("SessionEnd", repo, { reason: "prompt_input_exit" })
    expect(started).toEqual([`claude ${repo}`])
    expect(await anyTurnActive(await stateDir(repo))).toBe(false)
    expect(await savedTurns()).toEqual([])
  })

  it("while the last turn's agents still run sends the work, and counts no agents", async () => {
    await send("UserPromptSubmit", repo)
    await send("Stop", repo, AGENT)
    expect(await anyTurnActive(await stateDir(repo))).toBe(true)
    started = []
    await send("SessionEnd", repo, { reason: "other" })
    expect(started).toEqual([`claude ${repo}`])
    expect(await anyTurnActive(await stateDir(repo))).toBe(false)
    expect(await savedTurns()).toEqual([])
  })

  it("does nothing when no turn is running", async () => {
    await send("SessionEnd", repo, { reason: "other" })
    await send("UserPromptSubmit", repo)
    await send("Stop", repo)
    started = []
    await send("SessionEnd", repo, { reason: "clear" })
    expect(started).toEqual([])
  })

  it("leaves another session's turn alone", async () => {
    await send("UserPromptSubmit", repo, { session_id: "other" })
    await send("SessionEnd", repo, { reason: "other" })
    expect(started).toEqual([])
    expect(await anyTurnActive(await stateDir(repo))).toBe(true)
  })
})

describe.each(["clear", "resume"])("leaving a conversation with /%s while its agents still run", (how) => {
  const leave = async (): Promise<void> => {
    await send("UserPromptSubmit", repo)
    await send("Stop", repo, AGENT)
    started = []
    await send("SessionEnd", repo, { reason: how })
    expect(started).toEqual([])
    await send("SessionStart", repo, { session_id: "s2", source: how })
    // The usual sync at a start. It finds the folder in use, and waits.
    expect(started).toEqual([`hand ${repo}`])
    expect(await anyTurnActive(await stateDir(repo))).toBe(true)
    started = []
  }

  it("sends their work once, when they end", async () => {
    await leave()
    await send("UserPromptSubmit", repo, { session_id: "s2" })
    await send("Stop", repo, { session_id: "s2", ...AGENT })
    expect(await anyTurnActive(await stateDir(repo))).toBe(true)
    started = []
    await send("UserPromptSubmit", repo, { session_id: "s2" })
    await send("Stop", repo, { session_id: "s2", background_tasks: [] })
    expect(started).toEqual([`claude ${repo}`])
    expect(await anyTurnActive(await stateDir(repo))).toBe(false)
    expect(await savedTurns()).toEqual([])
  })

  it("still sends their work when Claude Code quits first", async () => {
    await leave()
    await send("SessionEnd", repo, { session_id: "s2", reason: "other" })
    expect(started).toEqual([`claude ${repo}`])
    expect(await anyTurnActive(await stateDir(repo))).toBe(false)
    expect(await savedTurns()).toEqual([])
  })

  it("keeps waiting when it happens twice", async () => {
    await leave()
    await send("SessionEnd", repo, { session_id: "s2", reason: how })
    await send("SessionStart", repo, { session_id: "s3", source: how })
    expect(started).toEqual([`hand ${repo}`])
    started = []
    await send("Stop", repo, { session_id: "s3" })
    expect(started).toEqual([`claude ${repo}`])
    expect(await anyTurnActive(await stateDir(repo))).toBe(false)
  })

  it("keeps every folder waiting, also when the next conversation starts elsewhere", async () => {
    const second = await makeRepo()
    await connectRepo(second)
    const stranger = await makeRepo()
    await send("UserPromptSubmit", repo)
    await send("Stop", second, AGENT)
    await send("SessionEnd", second, { reason: how })
    await send("SessionStart", stranger, { session_id: "s2", source: how })
    expect(await anyTurnActive(await stateDir(repo))).toBe(true)
    expect(await anyTurnActive(await stateDir(second))).toBe(true)
    started = []
    await send("Stop", stranger, { session_id: "s2" })
    expect(started).toEqual([`claude ${repo}`, `claude ${second}`])
    expect(await anyTurnActive(await stateDir(repo))).toBe(false)
    expect(await anyTurnActive(await stateDir(second))).toBe(false)
  })

  // `SessionEnd` can come late, or be stopped at its time limit and never come at all.
  it.each([true, false])("waits for them when the next conversation starts first (and SessionEnd comes later: %s)", async (later) => {
    await send("UserPromptSubmit", repo)
    await send("Stop", repo, AGENT)
    await send("SessionStart", repo, { session_id: "s2", source: how })
    started = []
    if (later) await send("SessionEnd", repo, { reason: how })
    expect(started).toEqual([])
    expect(await anyTurnActive(await stateDir(repo))).toBe(true)
    await send("UserPromptSubmit", repo, { session_id: "s2" })
    await send("Stop", repo, { session_id: "s2", background_tasks: [] })
    expect(started).toEqual([`claude ${repo}`])
    expect(await anyTurnActive(await stateDir(repo))).toBe(false)
    expect(await savedTurns()).toEqual([])
  })

  it("sends the work at once when the turn itself was still running", async () => {
    await send("UserPromptSubmit", repo)
    await send("SessionEnd", repo, { reason: how })
    expect(started).toEqual([`claude ${repo}`])
    expect(await anyTurnActive(await stateDir(repo))).toBe(false)
  })

  it("leaves the agents of another Claude Code alone", async () => {
    const other = spawn("sleep", ["30"])
    try {
      await send("UserPromptSubmit", repo, { session_id: "theirs" }, other.pid!)
      await send("Stop", repo, { session_id: "theirs", ...AGENT }, other.pid!)
      await send("SessionEnd", repo, { session_id: "theirs", reason: how }, other.pid!)
      await send("SessionStart", repo, { session_id: "s2", source: how })
      await send("Stop", repo, { session_id: "s2" })
      expect(await anyTurnActive(await stateDir(repo))).toBe(true)
      expect(await savedTurns()).toEqual(["theirs.json"])
    } finally {
      other.kill("SIGKILL")
    }
  })
})

describe("a turn that changes folders", () => {
  it("syncs the worktree it began in and the one it ended in", async () => {
    const other = join(await realpath(await mkdtemp(join(tmpdir(), "desde-worktree-"))), "w")
    await git(repo, ["worktree", "add", "-q", "-b", "side", other])
    for (const event of ["Stop", "StopFailure", "Interrupt", "SessionEnd"]) {
      started = []
      await send("UserPromptSubmit", repo)
      await send(event, other)
      expect(started).toEqual([`claude ${repo}`, `claude ${other}`])
      expect(await anyTurnActive(await stateDir(repo))).toBe(false)
      expect(await anyTurnActive(await stateDir(other))).toBe(false)
      expect(await savedTurns()).toEqual([])
    }
  })

  it("syncs once when it only moved to a folder inside the repo", async () => {
    await mkdir(join(repo, "src"))
    await send("UserPromptSubmit", repo)
    await send("Stop", join(repo, "src"))
    expect(started).toEqual([`claude ${repo}`])
  })

  it("syncs the first folder when it ends in a repo that isn't connected, and leaves that one alone", async () => {
    const stranger = await makeRepo()
    await send("UserPromptSubmit", repo)
    expect(await send("Stop", stranger)).toBeNull()
    expect(started).toEqual([`claude ${repo}`])
    expect(await anyTurnActive(await stateDir(repo))).toBe(false)
    expect(existsSync(join(stranger, ".git", "desde"))).toBe(false)
  })

  it("syncs only the last folder when it began in one that isn't connected", async () => {
    const stranger = await makeRepo()
    await send("UserPromptSubmit", stranger)
    expect(existsSync(join(stranger, ".git", "desde"))).toBe(false)
    expect(await savedTurns()).toEqual([])
    await send("Stop", repo)
    expect(started).toEqual([`claude ${repo}`])
  })

  it("syncs the first folder when the one it moved to is deleted before the end", async () => {
    const gone = await makeRepo()
    await connectRepo(gone)
    await rm(gone, { recursive: true })
    await send("UserPromptSubmit", repo)
    expect(await send("Stop", gone)).toBeNull()
    expect(started).toEqual([`claude ${repo}`])
    expect(await anyTurnActive(await stateDir(repo))).toBe(false)
  })

  it("skips the first folder when that one is deleted, and leaves no mark behind", async () => {
    const worktree = join(await realpath(await mkdtemp(join(tmpdir(), "desde-worktree-"))), "w")
    await git(repo, ["worktree", "add", "-q", "-b", "side", worktree])
    const marks = await stateDir(worktree)
    await send("UserPromptSubmit", worktree)
    expect(await marksIn(marks)).toHaveLength(1)
    // Deleted by hand, so git still keeps the worktree's own folder, with the mark in it.
    await rm(worktree, { recursive: true })
    await send("Stop", repo)
    expect(started).toEqual([`claude ${repo}`])
    expect(await marksIn(marks)).toEqual([])
    expect(await savedTurns()).toEqual([])
  })

  it("does not take a parent repo for a deleted worktree inside it", async () => {
    const inside = join(repo, "trees", "w")
    await git(repo, ["worktree", "add", "-q", "-b", "side", inside])
    await send("UserPromptSubmit", inside)
    // An empty folder in its place belongs to the repo around it.
    await rm(inside, { recursive: true })
    await mkdir(inside)
    const stranger = await makeRepo()
    await send("Stop", stranger)
    expect(started).toEqual([])
  })

  it("keeps both folders waiting while agents run, and syncs both when they end", async () => {
    const second = await makeRepo()
    await connectRepo(second)
    await send("UserPromptSubmit", repo)
    await send("Stop", second, AGENT)
    expect(await anyTurnActive(await stateDir(repo))).toBe(true)
    expect(await anyTurnActive(await stateDir(second))).toBe(true)
    // When an agent ends, Claude Code runs a short turn by itself, in the folder it is in now.
    started = []
    await send("UserPromptSubmit", second)
    await send("Stop", second, { background_tasks: [] })
    expect(started.sort()).toEqual([`claude ${repo}`, `claude ${second}`].sort())
    expect(await anyTurnActive(await stateDir(repo))).toBe(false)
    expect(await anyTurnActive(await stateDir(second))).toBe(false)
    expect(await savedTurns()).toEqual([])
  })
})

it("forgets the folders of a session that crashed", async () => {
  const child = spawn("sleep", ["30"])
  await send("UserPromptSubmit", repo, { session_id: "gone" }, child.pid!)
  child.kill("SIGKILL")
  await new Promise((done) => child.once("exit", done))
  await send("UserPromptSubmit", repo)
  expect(await savedTurns()).toEqual(["s1.json"])
})

it("a sync that can't start does not stop the hook", async () => {
  const gone = await mkdtemp(join(tmpdir(), "desde-gone-"))
  await rm(gone, { recursive: true })
  startDetachedSync("/nowhere.mjs")(gone, "claude")
  // An unhandled error would fail this test.
  await new Promise((done) => setTimeout(done, 100))
})
