import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { git } from "./git"
import type { EntryKind } from "./snapshot"
import type { SyncOutcome } from "./sync"

/** Where `stateDir` is, without making it. */
export const stateFolder = async (repo: string): Promise<string> =>
  resolve(repo, await git(repo, ["rev-parse", "--git-dir"]), "desde")

/** This checkout's own folder for sync, inside its git folder. */
export async function stateDir(repo: string): Promise<string> {
  const dir = await stateFolder(repo)
  await mkdir(join(dir, "turns"), { recursive: true })
  return dir
}

/** This user's own folder, for what belongs to no single repo. */
export const userDir = (): string => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "desde")

export async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T
  } catch {
    return null
  }
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  const next = `${file}.${process.pid}`
  await writeFile(next, JSON.stringify(value))
  await rename(next, file)
}

/** A process id can be used again by another program. Its start time tells them apart. */
export function startedAt(pid: number): Promise<string | null> {
  return new Promise((done) => {
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" } }, (error, out) =>
      done(error ? null : out.trim() || null),
    )
  })
}

const exists = (file: string): Promise<boolean> => readFile(file).then(() => true, () => false)

export interface Owner {
  pid: number
  started: string | null
}
export const ownerOf = async (pid: number): Promise<Owner> => ({ pid, started: await startedAt(pid) })
export const alive = async (owner: Owner | null): Promise<boolean> =>
  owner !== null && owner.started !== null && (await startedAt(owner.pid)) === owner.started

export interface Turn extends Owner {
  /** Goes into every entry of the turn, so that Desde shows them as one. */
  id: string
  running: boolean
  /** Agents the last turn left running. */
  agents: number
  /** How often Claude has looked at its work in Desde. */
  checks?: number
  /** A sync of the turn also sent another session's work. */
  isShared?: boolean
}

export const turnFile = (dir: string, session: string): string =>
  join(dir, "turns", `${session.replace(/[^A-Za-z0-9-]/g, "")}.json`)

export const readTurn = (dir: string, session: string): Promise<Turn | null> => readJson(turnFile(dir, session))

/**
 * A mark that is still there means that the turn goes on: a message came while
 * Claude worked, or the turn left agents running. So it keeps its id. Claude
 * can look at its work again in each part of it.
 */
export async function setTurn(dir: string, session: string, pid: number, running: boolean, agents = 0, from?: Turn | null): Promise<void> {
  const before = from ?? (await readTurn(dir, session))
  const checks = running && before?.running === false ? 0 : before?.checks
  await writeJson(turnFile(dir, session), { ...before, checks, ...(await ownerOf(pid)), id: before?.id ?? randomUUID(), running, agents } satisfies Turn)
}

/** From now on, what this turn's Claude says is about a part of its entry only. */
export async function markShared(dir: string, session: string): Promise<void> {
  const turn = await readTurn(dir, session)
  if (turn) await writeJson(turnFile(dir, session), { ...turn, isShared: true } satisfies Turn)
}

export async function countCheck(dir: string, session: string): Promise<void> {
  const turn = await readTurn(dir, session)
  if (turn) await writeJson(turnFile(dir, session), { ...turn, checks: (turn.checks ?? 0) + 1 } satisfies Turn)
}

/** True while this session's turn is going on. */
export const isInTurn = async (dir: string, session: string): Promise<boolean> => (await readTurn(dir, session))?.running === true

/** Also works when the checkout is gone: then there is nothing left to remove. */
export const clearTurn = (dir: string, session: string): Promise<void> => rm(turnFile(dir, session), { force: true })

/** True while any open session on this checkout is in a turn, or has agents still working. */
export async function anyTurnActive(dir: string): Promise<boolean> {
  for (const name of await readdir(join(dir, "turns"))) {
    if (!name.endsWith(".json")) continue
    const file = join(dir, "turns", name)
    const turn = await readJson<Turn>(file)
    if (!(await alive(turn))) await rm(file, { force: true })
    else if (turn && (turn.running || turn.agents > 0)) return true
  }
  return false
}

/** How many open sessions on this checkout are at work. Unlike `anyTurnActive`, it removes nothing. */
async function countActiveTurns(dir: string): Promise<number> {
  let count = 0
  for (const name of await readdir(join(dir, "turns")).catch(() => [])) {
    const turn = await readJson<Turn>(join(dir, "turns", name))
    if (turn && (turn.running || turn.agents > 0) && (await alive(turn))) count++
  }
  return count
}

/** True while a session other than this one is at work on this checkout, or has agents that are. */
export async function isOtherTurnActive(dir: string, session: string | undefined): Promise<boolean> {
  const own = session === undefined ? null : await readTurn(dir, session)
  // Who asks is at work too. When nobody knows which one that is, one is no reason.
  const isOwnCounted = session === undefined || (own !== null && (own.running || own.agents > 0))
  return (await countActiveTurns(dir)) > (isOwnCounted ? 1 : 0)
}

/** A Claude turn that has ended, until its work is saved as an entry. */
export interface EndedTurn {
  /** Tells it apart from the next one. A turn that left agents running ends twice. */
  id: string
  /** The turn's own id. */
  turn: string
  session: string
  /** The first sentence of Claude's answer. Null when there is none, or when it is about a part of the work only. */
  said: string | null
  /** It ended before Claude was done. */
  stopped: boolean
}

const endedFile = (dir: string): string => join(dir, "ended.json")
export const readEnded = (dir: string): Promise<EndedTurn | null> => readJson(endedFile(dir))

/** `/clear` changes the conversation while a turn's agents work, and that is still the same turn. */
export const isOfAnother = (ended: EndedTurn | null, session: string, turn: string | undefined): boolean =>
  ended !== null && ended.session !== session && ended.turn !== turn

/** While the server can't be reached, this can come in the place of a turn that wasn't saved yet. */
export async function writeEnded(dir: string, turn: Omit<EndedTurn, "id" | "turn">): Promise<void> {
  const [before, mark] = [await readEnded(dir), await readTurn(dir, turn.session)]
  // The entry gets all work in the folder. With two sessions, what one of them says is only half of it.
  const isShared = isOfAnother(before, turn.session, mark?.id) || mark?.isShared === true || (await isOtherTurnActive(dir, turn.session))
  await writeJson(endedFile(dir), { ...turn, id: randomUUID(), turn: mark?.id ?? randomUUID(), ...(isShared ? { said: null, stopped: false } : {}) } satisfies EndedTurn)
}

/** Its work is saved. A turn that ended meanwhile stays. */
export async function clearEnded(dir: string, turn: EndedTurn | null): Promise<void> {
  if (turn !== null && (await readEnded(dir))?.id === turn.id) await rm(endedFile(dir), { force: true })
}

const unsureFile = (dir: string, pid: number): string => join(dir, "unsure", `${pid}.json`)

/**
 * After Esc or an API error, Claude Code doesn't say whether its agents still
 * work. Until it does, a change between two turns can be theirs. There is one
 * mark per Claude Code, because `/clear` goes on with the same agents.
 */
export async function markUnsure(dir: string, pid: number): Promise<void> {
  await mkdir(join(dir, "unsure"), { recursive: true })
  await writeJson(unsureFile(dir, pid), await ownerOf(pid))
}

/** Claude Code has said which agents still work. */
export const clearUnsure = (dir: string, pid: number): Promise<void> => rm(unsureFile(dir, pid), { force: true })

/**
 * Whose changes a sync outside a turn finds. Ask once per sync: the marks of a
 * Claude Code that has ended count one last time, for what it left behind.
 */
export async function whoEdited(dir: string): Promise<Extract<EntryKind, "hand" | "hand-or-claude">> {
  let isUnsure = false
  for (const folder of ["turns", "unsure"]) {
    for (const name of await readdir(join(dir, folder)).catch(() => [])) {
      if (!name.endsWith(".json")) continue
      const file = join(dir, folder, name)
      const mark = await readJson<Partial<Turn> & Owner>(file)
      const isAlive = await alive(mark)
      if (!isAlive) await rm(file, { force: true })
      // A turn that is still going on sends its own work when it ends.
      if (folder === "unsure" || (!isAlive && (mark?.running || (mark?.agents ?? 0) > 0))) isUnsure = true
    }
  }
  return isUnsure ? "hand-or-claude" : "hand"
}

/** True while a process holds the lock of `withSyncLock`. */
export const isSyncing = async (dir: string): Promise<boolean> => alive(await readJson<Owner>(join(dir, "lock.json")))

/**
 * Runs `work` for one process at a time. When another one is at work it is
 * told to go round again, and this call returns null at once.
 */
export async function withSyncLock<T>(dir: string, work: () => Promise<T>): Promise<T | null> {
  const lock = join(dir, "lock.json")
  const again = join(dir, "again")
  for (let attempt = 0; attempt < 20; attempt++) {
    await writeFile(again, "")
    try {
      await writeFile(lock, JSON.stringify(await ownerOf(process.pid)), { flag: "wx" })
    } catch {
      const owner = await readJson<Owner>(lock)
      if (await alive(owner)) return null
      // Unreadable can also mean "being written right now", so look twice.
      await new Promise((done) => setTimeout(done, 100))
      const second = await readJson<Owner>(lock)
      if (!(await alive(second)) && second?.pid === owner?.pid) await rm(lock, { force: true })
      continue
    }
    let result: T
    try {
      do {
        await rm(again, { force: true })
        result = await work()
      } while (await exists(again))
    } finally {
      await rm(lock, { force: true })
    }
    // Somebody can knock between the last look and the unlock. Then do it once more.
    if (!(await exists(again))) return result
  }
  return null
}

/** Somebody else who is working on the same branch. */
export interface AlsoWorking {
  /** Their version of the branch. */
  version: string
  name: string
  changedAt: string
}

/** Where the prototype itself opens, without a key in the address. */
export interface PrototypeAddress {
  /** False when the server has no way to show unpushed work. */
  canShow: boolean
  /** Null when the server doesn't give it away. */
  address: string | null
}

/** What the server last heard about this checkout, and what it answered. */
export interface Here {
  /** The working version this checkout is on. */
  version: string
  others: AlsoWorking[]
  /** The versions in `others` that Claude Code has already named. */
  shown: string[]
  /** The project's name in Desde. */
  project?: string
  /** Where that branch opens in Desde. */
  address?: {
    branch: string
    url: string
    /** Only after a check. */
    prototype?: PrototypeAddress
  }
}

export interface LastSync {
  branch: string
  outcome: SyncOutcome | { state: "not-connected" } | { state: "signed-out" } | { state: "crashed"; detail: string }
  /** Package files the last sync wrote to the local computer. */
  packages: string[]
  at: string
  /** The list of left-out files that was already shown. */
  shown?: string
  here?: Here
}

const NOTICE = "notice.json"

/** A line that Claude Code shows once, at the next prompt. */
export const writeNotice = async (repo: string, line: string): Promise<void> => writeJson(join(await stateDir(repo), NOTICE), line)

/** Makes no folder, so asking changes nothing in a repo that has no line waiting. */
export async function takeNotice(repo: string): Promise<string | null> {
  const file = join(await stateFolder(repo), NOTICE)
  const line = await readJson<string>(file)
  if (line !== null) await rm(file, { force: true })
  return line
}

export const readLast = (dir: string): Promise<LastSync | null> => readJson(join(dir, "last.json"))
export const writeLast = (dir: string, last: LastSync): Promise<void> => writeJson(join(dir, "last.json"), last)
