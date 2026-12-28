import { mkdir, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { alive, ownerOf, readJson, userDir, writeJson, type Owner } from "./state"

/**
 * Claude's agents that are at work now. A sync sends the whole folder, so a
 * check has to know whose half-finished work is in it.
 *
 * One file each, because several can start at the same moment. They belong to
 * a Claude Code and not to a conversation: `/clear` goes on with the same agents.
 */
interface Agent extends Owner {
  /** The checkout it started in. Null when nobody said, and then it counts for each one. */
  repo: string | null
}

const folder = (): string => join(userDir(), "agents")
const nameOf = (pid: number, id: string): string => `${pid}-${id.replace(/[^A-Za-z0-9-]/g, "")}.json`
const namesOf = async (pid: number): Promise<string[]> =>
  (await readdir(folder()).catch(() => [])).filter((name) => name.startsWith(`${pid}-`) && name.endsWith(".json"))

export async function markAgent(pid: number, id: string, repo: string | null): Promise<void> {
  await mkdir(folder(), { recursive: true, mode: 0o700 })
  await writeJson(join(folder(), nameOf(pid, id)), { ...(await ownerOf(pid)), repo } satisfies Agent)
}

export const clearAgent = (pid: number, id: string): Promise<void> => rm(join(folder(), nameOf(pid, id)), { force: true })

/** Claude Code has said which ones still work. After Esc it says nothing, so their marks stay until now. */
export async function keepAgents(pid: number, ids: string[]): Promise<void> {
  const known = new Set(await namesOf(pid))
  for (const id of ids) if (!known.delete(nameOf(pid, id))) await markAgent(pid, id, null)
  for (const name of known) await rm(join(folder(), name), { force: true })
}

/** True while an agent of this Claude Code may be at work in this checkout. */
export async function hasAgentIn(repo: string, pid: number): Promise<boolean> {
  for (const name of await namesOf(pid)) {
    const file = join(folder(), name)
    const agent = await readJson<Agent>(file)
    // The process id can belong to another Claude Code by now.
    if (!agent || !(await alive(agent))) await rm(file, { force: true })
    else if (agent.repo === null || agent.repo === repo) return true
  }
  return false
}
