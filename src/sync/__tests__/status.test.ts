// @vitest-environment node
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import { git } from "../git"
import { writeBranchLink, writeRepoLink } from "../link"
import { saveToken } from "../server-api"
import { sharedRef, takeSnapshot } from "../snapshot"
import { ownerOf, setTurn, stateDir, writeLast, type LastSync } from "../state"
import { describeStatus } from "../status"
import { makeRepo } from "./helpers"

// Nobody answers there. The command never asks.
const SERVER = "https://desde.test"
const VERSION = { projectId: "p1", versionId: "abcdefghijklmnop", ref: "refs/desde/live/u1/abcdefghijklmnop" }
const NOW = new Date(2026, 11, 27, 18, 0)
const AT = new Date(2026, 11, 27, 17, 26).toISOString()
const URL = `${SERVER}/project/by-hand/main`
const synced = { state: "synced", commit: "", written: [], sent: true, skipped: [] } as LastSync["outcome"]

let repo: string
let dir: string
const say = (): Promise<string> => describeStatus(repo, NOW)
const last = (outcome: LastSync["outcome"], more: Partial<LastSync> = {}): Promise<void> =>
  writeLast(dir, {
    branch: "main",
    outcome,
    packages: [],
    at: AT,
    here: { version: VERSION.versionId, others: [], shown: [], project: "By hand", address: { branch: "main", url: URL } },
    ...more,
  })

beforeEach(async () => {
  process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
  repo = await makeRepo()
  dir = await stateDir(repo)
  await writeRepoLink(repo, { server: SERVER, projectId: "p1" })
  await writeBranchLink(repo, "main", VERSION)
  await saveToken(SERVER, "secret-token")
  await git(repo, ["update-ref", sharedRef(VERSION.versionId), (await takeSnapshot(repo, VERSION.versionId, "claude")).commit])
})

const FINE = "Connected to By hand, on main. Last synced at 5:26 PM."

it("says that all is well, with the link", async () => {
  await last(synced)
  expect(await say()).toBe(`${FINE} Nothing is waiting to sync. New work syncs by itself after each turn.\n${URL}`)
})

it("gives the day too when that wasn't today", async () => {
  await last(synced, { at: new Date(2026, 11, 24, 9, 5).toISOString() })
  expect(await say()).toContain("Last synced on Dec 24 at 9:05 AM.")
})

it("counts what changed since: changed, new and deleted files, and not what never syncs", async () => {
  await last(synced)
  await writeFile(join(repo, ".env"), "KEY=1")
  expect(await say()).toBe(`${FINE} Nothing is waiting to sync. New work syncs by itself after each turn.\n${URL}`)
  await writeFile(join(repo, "a.txt"), "two")
  expect(await say()).toBe(`${FINE} 1 file changed since then. It syncs when this turn ends.\n${URL}`)
  await rm(join(repo, "a.txt"))
  await writeFile(join(repo, "b.txt"), "new")
  await git(repo, ["add", "b.txt"])
  expect(await say()).toBe(`${FINE} 2 files changed since then. They sync when this turn ends.\n${URL}`)
})

it("says when another session here is still at work, because a sync waits for it", async () => {
  await last(synced)
  await writeFile(join(repo, "a.txt"), "two")
  await setTurn(dir, "mine", process.pid, true)
  expect(await say()).toContain("It syncs when this turn ends.")
  await setTurn(dir, "other", process.pid, true)
  expect(await say()).toContain("It syncs when every Claude Code session in this folder has finished its turn.")
})

it("says that a sync is running, and doesn't believe a sync that crashed", async () => {
  await last(synced)
  await writeFile(join(dir, "lock.json"), JSON.stringify(await ownerOf(process.pid)))
  expect(await say()).toBe("Connected to By hand, on main. Syncing now.")
  await writeFile(join(dir, "lock.json"), JSON.stringify({ pid: process.pid, started: "long ago" }))
  expect(await say()).toContain(FINE)
})

describe("a branch without a sync yet", () => {
  it("syncs by itself: a new branch", async () => {
    await last(synced)
    await git(repo, ["switch", "-qc", "idea-2"])
    expect(await say()).toBe("Connected to By hand, on idea-2. This branch syncs by itself when this turn ends.")
  })

  it("syncs by itself: a repo that was connected just now", async () => {
    expect(await say()).toBe("Connected to Desde, on main. This branch syncs by itself when this turn ends.")
  })
})

describe("a problem, in the words of the note in Desde", () => {
  it("a conflict", async () => {
    await last({ state: "conflict", files: ["a.txt", "b.txt"], theirs: "" })
    expect(await say()).toBe(
      [
        "Connected to By hand, on main.",
        "**Sync conflict.** The same parts of 2 files were changed on two of your computers. Desde shows the changes that arrived first. This computer has the other changes, and has stopped syncing.",
        "- `a.txt`\n- `b.txt`",
        "To fix it, run `/desde:sync` in Claude Code here, and choose what to keep.",
        URL,
      ].join("\n"),
    )
  })

  it("with the reason, when sync crashed", async () => {
    await last({ state: "crashed", detail: "disk full" })
    expect(await say()).toContain("**Sync failed.** Something went wrong while this computer was syncing. Desde may not show your latest work. The reason: disk full.")
  })

  it("a merge that isn't finished now, whatever the last sync said", async () => {
    await last(synced)
    await writeFile(join(repo, ".git/MERGE_HEAD"), `${await git(repo, ["rev-parse", "HEAD"])}\n`)
    expect(await say()).toContain("**Sync is paused.** A merge on this computer isn't finished.\nFinish it here.")
    await rm(join(repo, ".git/MERGE_HEAD"))
    await last({ state: "paused", reason: "merge" })
    expect(await say()).toContain("Connected to By hand, on main. This branch syncs by itself when this turn ends.")
  })

  it("no branch, which has no name to say", async () => {
    await last(synced)
    await git(repo, ["switch", "-q", "--detach"])
    expect(await say()).toBe("Connected to By hand.\n**Sync is paused.** No branch is checked out.\nSwitch to a branch. Your work syncs again after Claude's next turn.")
  })

  it("a server that doesn't answer", async () => {
    await last({ state: "offline", detail: "fetch failed" })
    expect(await say()).toContain(
      "**Desde can't be reached.** The last sync, at 5:26 PM, got no answer from https://desde.test. Your changes are safe on this computer.\nIt tries again after each turn. Check that the server is running and that this computer is online.",
    )
  })

  it("a computer that is signed out: without a token, or with one that no longer works", async () => {
    const text = "**Signed out.** This computer is signed out of Desde, so nothing syncs. Your changes are safe on this computer.\nRun `/desde:connect` to sign in again."
    await last({ state: "signed-out" })
    expect(await say()).toContain(text)
    await last(synced)
    process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), "desde-config-"))
    expect(await say()).toContain(text)
  })
})

it("says how to start when the repo isn't connected, and outside a repo", async () => {
  await git(repo, ["config", "--unset", "desde.server"])
  expect(await say()).toBe("This repo isn't connected to Desde. Run `/desde:connect` to start.")
  const folder = await mkdtemp(join(tmpdir(), "desde-plain-"))
  expect(await describeStatus(folder)).toBe("This folder isn't in a git repo, so there is nothing to sync.")
})

it("only looks: it leaves the repo, its git folder and the user's own folder exactly as they were", async () => {
  await last(synced)
  await writeFile(join(repo, "a.txt"), "two")
  await writeFile(join(repo, "new.txt"), "new")
  await setTurn(dir, "gone", 1, true)
  await writeFile(join(dir, "turns/gone.json"), JSON.stringify({ pid: 1, started: "never", running: true, agents: 0 }))
  const all = async (): Promise<string[]> => {
    const files: string[] = []
    for (const root of [repo, process.env.XDG_CONFIG_HOME!]) {
      for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
        const path = join(entry.parentPath, entry.name)
        files.push(entry.isFile() ? `${path} ${(await readFile(path)).toString("base64")}` : path)
      }
    }
    return files.sort()
  }
  const before = await all()
  expect(await say()).toContain("2 files changed since then.")
  expect(await all()).toEqual(before)

  // A repo that was never connected doesn't get the folder for sync either.
  const other = await makeRepo()
  await mkdir(join(other, "sub"))
  await describeStatus(join(other, "sub"))
  expect(existsSync(join(other, ".git/desde"))).toBe(false)
})
