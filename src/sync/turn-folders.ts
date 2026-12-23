import { readdir, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { alive, ownerOf, readJson, turnFile, userDir, writeJson, type Owner } from "./state"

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
}

export async function readTurnFolders(session: string): Promise<TurnFolder[]> {
  return (await readJson<Saved>(turnFile(userDir(), session)))?.folders ?? []
}

export async function saveTurnFolders(session: string, pid: number, folders: TurnFolder[]): Promise<void> {
  const dir = join(userDir(), "turns")
  await mkdir(dir, { recursive: true, mode: 0o700 })
  for (const name of await readdir(dir)) {
    const file = join(dir, name)
    // A session that crashed never comes back for its file.
    if (name.endsWith(".json") && !(await alive(await readJson<Saved>(file)))) await rm(file, { force: true })
  }
  await writeJson(turnFile(userDir(), session), { ...(await ownerOf(pid)), folders } satisfies Saved)
}

export const forgetTurnFolders = (session: string): Promise<void> => rm(turnFile(userDir(), session), { force: true })

export function withFolder(folders: TurnFolder[], folder: TurnFolder | null): TurnFolder[] {
  return folder && !folders.some((known) => known.repo === folder.repo) ? [...folders, folder] : folders
}
