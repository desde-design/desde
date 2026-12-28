import { mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import { git } from "../git"
import { handleHook, type HookInput } from "../hook"
import { writeBranchLink, writeRepoLink } from "../link"
import { localRef, takeSnapshot } from "../snapshot"
import { anyTurnActive, clearEnded, readEnded, stateDir } from "../state"
import { syncOnce } from "../sync"
import { turnHere } from "../turn-folders"
import { wordsInTurn } from "../run-sync"
import { makeRepo } from "./helpers"

/** Every sync of a turn carries the turn's id, so that History shows one entry for it. */

const VERSION = { projectId: "p1", versionId: "abcdefghijklmnop", ref: "refs/desde/live/u1/abcdefghijklmnop" }
const NO_AGENTS = { background_tasks: [] }
const AGENT = { background_tasks: [{ type: "subagent", status: "running" }] }

let repo: string
let dir: string

const send = (event: string, more: Partial<HookInput> = {}) =>
  handleHook({ hook_event_name: event, session_id: "s1", cwd: repo, ...more }, { claudePid: process.pid, startSync: () => undefined })
const write = (text: string): Promise<void> => writeFile(join(repo, "a.txt"), text)
const target = { versionId: VERSION.versionId, gitUrl: "", ref: VERSION.ref, authHeader: null }

/** What a sync inside a turn saves, as for a check. The server is out of reach here. */
async function syncInTurn(session = "s1"): Promise<void> {
  const turn = await turnHere({ repo, dir }, session)
  const { words, onSaved } = await wordsInTurn(dir, turn, session)
  await syncOnce({ repo, target, kind: "claude", ended: words, onSaved, turnActive: async () => false })
}
/** The sync after a turn. */
async function syncAfter(): Promise<void> {
  const ended = await readEnded(dir)
  await syncOnce({ repo, target, kind: "hand", ended, onSaved: () => clearEnded(dir, ended), turnActive: () => anyTurnActive(dir) })
}
interface Saved { kind: string; turn: string; said: string; stopped: boolean }
/** The entries this laptop has made, newest first. */
async function saved(): Promise<Saved[]> {
  const format = ["Entry", "Turn", "Said", "Stopped"].map((key) => `%(trailers:key=Desde-${key},valueonly,separator=)`).join("%x09")
  const log = await git(repo, ["log", `--format=${format}`, localRef(VERSION.versionId), "--not", "main"])
  return log.split("\n").map((line) => {
    const [kind = "", turn = "", said = "", stopped] = line.split("\t")
    return { kind, turn, said: decodeURIComponent(said), stopped: stopped === "yes" }
  })
}

beforeEach(async () => {
  process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
  repo = await makeRepo()
  dir = await stateDir(repo)
  await writeRepoLink(repo, { server: "https://v.test", projectId: "p1" })
  await writeBranchLink(repo, "main", VERSION)
  await takeSnapshot(repo, VERSION.versionId, "claude")
})

it("gives two syncs in a turn the same id, and the next turn a new one", async () => {
  await send("UserPromptSubmit")
  await write("two")
  await syncInTurn()
  await write("three")
  await send("Stop", { ...NO_AGENTS, last_assistant_message: "It is three." })
  await syncAfter()
  await send("UserPromptSubmit")
  await write("four")
  await send("Stop", { ...NO_AGENTS, last_assistant_message: "It is four." })
  await syncAfter()
  const [four, three, two, first] = await saved()
  expect(two!.turn).toMatch(/^[0-9a-f-]{36}$/)
  expect(three).toEqual({ kind: "claude", turn: two!.turn, said: "It is three.", stopped: false })
  expect(two!.said).toBe("")
  expect(four!.turn).not.toBe(two!.turn)
  expect(first!.turn).toBe("")
})

it("keeps the id when a message comes during the turn", async () => {
  await send("UserPromptSubmit")
  await write("two")
  await syncInTurn()
  await send("UserPromptSubmit")
  await write("three")
  await syncInTurn()
  const [three, two] = await saved()
  expect(three!.turn).toBe(two!.turn)
})

it("keeps the id while agents of the turn work, also after /clear", async () => {
  await send("UserPromptSubmit")
  await write("two")
  await syncInTurn()
  await send("Stop", { ...AGENT, last_assistant_message: "The agent is at work." })
  await send("SessionStart", { session_id: "s2", source: "clear" })
  await write("three")
  await send("UserPromptSubmit", { session_id: "s2" })
  await send("Stop", { session_id: "s2", ...NO_AGENTS, last_assistant_message: "The agent made it three." })
  await syncAfter()
  const [three, two] = await saved()
  expect(three).toEqual({ kind: "claude", turn: two!.turn, said: "The agent made it three.", stopped: false })
})

it("gives two sessions in one folder two ids", async () => {
  await send("UserPromptSubmit")
  await send("UserPromptSubmit", { session_id: "s2" })
  const [one, two] = [await turnHere({ repo, dir }, "s1"), await turnHere({ repo, dir }, "s2")]
  expect(one!.id).not.toBe(two!.id)
})

it("gives a sync outside a turn no id", async () => {
  expect(await turnHere({ repo, dir }, "s1")).toBeNull()
  expect(await turnHere({ repo, dir }, undefined)).toBeNull()
  await write("two")
  await syncAfter()
  expect((await saved())[0]).toMatchObject({ kind: "hand", turn: "" })
})

describe("when the last sync of a turn has nothing new", () => {
  beforeEach(async () => {
    await send("UserPromptSubmit")
    await write("two")
    await syncInTurn()
  })

  it.each([
    ["Stop", { said: "It is two.", stopped: false }],
    ["Interrupt", { said: "", stopped: true }],
  ])("still sends what the turn says, after %s", async (event, words) => {
    await send(event, event === "Stop" ? { ...NO_AGENTS, last_assistant_message: "It is two." } : {})
    await syncAfter()
    const [last, check] = await saved()
    expect(last).toEqual({ kind: "claude", turn: check!.turn, ...words })
    const tree = (at: string) => git(repo, ["rev-parse", `${localRef(VERSION.versionId)}${at}^{tree}`])
    expect(await tree("")).toBe(await tree("~1"))
    // Once is enough.
    await syncAfter()
    expect(await saved()).toHaveLength(3)
  })

  it("adds nothing for a later turn that changes nothing", async () => {
    await send("Stop", { ...NO_AGENTS, last_assistant_message: "It is two." })
    await syncAfter()
    const before = await saved()
    await send("UserPromptSubmit")
    await send("Stop", { ...NO_AGENTS, last_assistant_message: "Nothing to do." })
    await syncAfter()
    expect(await saved()).toEqual(before)
  })
})

it("keeps no sentence when another session's work went up with a sync of the turn", async () => {
  await send("UserPromptSubmit")
  await send("UserPromptSubmit", { session_id: "s2" })
  await write("two")
  await send("Stop", { ...NO_AGENTS, last_assistant_message: "The first session's work." })
  // The first session's turn has ended, and its work waited for the second one.
  await syncInTurn("s2")
  expect(await readEnded(dir)).toBeNull()
  await write("three")
  await send("Stop", { session_id: "s2", ...NO_AGENTS, last_assistant_message: "Half of the work." })
  await syncAfter()
  const [three, two] = await saved()
  expect(three).toEqual({ kind: "claude", turn: two!.turn, said: "", stopped: false })
})

it("finds the turn in a folder that it came to later, and ends it there too", async () => {
  await send("UserPromptSubmit")
  const other = join(await realpath(await mkdtemp(join(tmpdir(), "desde-worktree-"))), "w")
  await git(repo, ["worktree", "add", "-q", "-b", "side", other])
  const there = { repo: other, dir: await stateDir(other) }
  const turn = await turnHere(there, "s1")
  expect(turn).toMatchObject({ running: true, pid: process.pid })
  expect((await turnHere(there, "s1"))!.id).toBe(turn!.id)
  await send("Stop", { ...NO_AGENTS, last_assistant_message: "Done there." })
  expect(await anyTurnActive(there.dir)).toBe(false)
  expect(await readEnded(there.dir)).toMatchObject({ turn: turn!.id, said: "Done there." })
})
