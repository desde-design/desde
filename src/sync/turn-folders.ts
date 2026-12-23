import { readdir, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { alive, clearTurn, ownerOf, readJson, setTurn, turnFile, userDir, writeJson, type Owner } from "./state"

/**
 * The folders a session's turn works in. Claude can begin a turn in one repo
 * and end it in another, so this is in the user's own folder and not in a repo.
 *
 * There is a file only while something is still to be synced: a turn that is
 * running, or agents the last turn left running.
 */
export interface TurnFolder {
  repo: string
  /** Its `stateDir`, saved because git can't name it once the folder is gone. */
  dir: string
}

interface Saved extends Owner {
  folders: TurnFolder[]
  /** Agents the last turn left running. 0 while a turn is running. */
  agents: number
  /** The person left this conversation, and its agents go on in the next one. */
  left?: boolean
}

const read = (session: string): Promise<Saved | null> => readJson(turnFile(userDir(), session))

export async function readTurnFolders(session: string): Promise<TurnFolder[]> {
  return (await read(session))?.folders ?? []
}

export async function saveTurnFolders(session: string, pid: number, folders: TurnFolder[], agents = 0): Promise<void> {
  const dir = join(userDir(), "turns")
  await mkdir(dir, { recursive: true, mode: 0o700 })
  for (const name of await readdir(dir)) {
    const file = join(dir, name)
    // A session that crashed never comes back for its file.
    if (name.endsWith(".json") && !(await alive(await readJson<Saved>(file)))) await rm(file, { force: true })
  }
  await writeJson(turnFile(userDir(), session), { ...(await ownerOf(pid)), folders, agents } satisfies Saved)
}

export const forgetTurnFolders = (session: string): Promise<void> => rm(turnFile(userDir(), session), { force: true })

export function withFolder(folders: TurnFolder[], folder: TurnFolder | null): TurnFolder[] {
  return folder && !folders.some((known) => known.repo === folder.repo) ? [...folders, folder] : folders
}

/**
 * `/clear` and `/resume` end a conversation, and not the agents it left running.
 * Claude Code reports those in the next conversation. True when there are any.
 */
export async function leaveAgents(session: string): Promise<boolean> {
  const saved = await read(session)
  if (!saved || saved.agents === 0) return false
  await writeJson(turnFile(userDir(), session), { ...saved, left: true } satisfies Saved)
  return true
}

/** The new conversation waits for the agents that the last one, in the same Claude Code, left running. */
export async function takeOverAgents(session: string, pid: number): Promise<void> {
  const names = await readdir(join(userDir(), "turns")).catch(() => [])
  if (names.length === 0) return
  const me = await ownerOf(pid)
  for (const name of names) {
    const before = name.replace(/\.json$/, "")
    const saved = await read(before)
    if (!saved?.left || saved.pid !== me.pid || saved.started !== me.started) continue
    await saveTurnFolders(session, pid, saved.folders, saved.agents)
    for (const { dir } of saved.folders) {
      // The new mark first, so the folder is never free in between. It may be gone by now.
      await setTurn(dir, session, pid, false, saved.agents).catch(() => undefined)
      if (before !== session) await clearTurn(dir, before)
    }
    if (before !== session) await forgetTurnFolders(before)
  }
}
