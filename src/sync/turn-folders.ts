import { readdir, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { alive, clearTurn, ownerOf, readJson, readTurn, setTurn, turnFile, userDir, writeJson, type Owner, type Turn } from "./state"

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
 * The turn that is going on in this conversation, or null. A turn can come to
 * another folder after it began. Its mark there is made now, and goes when it ends.
 */
export async function turnHere(folder: TurnFolder, session: string | undefined): Promise<Turn | null> {
  if (!session) return null
  const known = await readTurn(folder.dir, session)
  if (known?.running) return known
  const saved = await read(session)
  if (!saved || saved.agents > 0 || !(await alive(saved))) return null
  await setTurn(folder.dir, session, saved.pid, true)
  await saveTurnFolders(session, saved.pid, withFolder(saved.folders, folder))
  return readTurn(folder.dir, session)
}

/** True when the last turn of this conversation left agents running. */
export const hasAgents = async (session: string): Promise<boolean> => ((await read(session))?.agents ?? 0) > 0

/**
 * `/clear` and `/resume` end a conversation, and not the agents it left running.
 * Claude Code reports those in the next conversation, so that one takes them over.
 *
 * One Claude Code has one conversation at a time. So this needs no word from the
 * old one, whose `SessionEnd` can be stopped at its time limit.
 */
export async function takeOverAgents(session: string, pid: number): Promise<void> {
  const names = await readdir(join(userDir(), "turns")).catch(() => [])
  if (names.length === 0) return
  const me = await ownerOf(pid)
  for (const name of names) {
    const before = name.replace(/\.json$/, "")
    const saved = await read(before)
    if (!saved || saved.agents === 0 || saved.pid !== me.pid || saved.started !== me.started) continue
    await saveTurnFolders(session, pid, saved.folders, saved.agents)
    for (const { dir } of saved.folders) {
      // The new mark first, so the folder is never free in between. It may be gone by now.
      await setTurn(dir, session, pid, false, saved.agents, await readTurn(dir, before)).catch(() => undefined)
      if (before !== session) await clearTurn(dir, before)
    }
    if (before !== session) await forgetTurnFolders(before)
  }
}
