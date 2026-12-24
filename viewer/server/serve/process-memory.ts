import { execFile } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { totalmem } from "node:os"
import { promisify } from "node:util"

const MB = 1024 * 1024
/** Counted for a prototype that has not been measured yet. Set from M6. */
export const EXPECTED_BYTES = 700 * MB

/** The machine's memory, or the container's limit when there is one. */
export function serverMemory(): number {
  const limit = process.constrainedMemory?.() ?? 0
  const machine = totalmem()
  return limit > 0 && limit < machine ? limit : machine
}

/** Running prototypes share half of the server's memory. */
export function defaultMemoryBudget(): number {
  return Math.floor(serverMemory() / 2)
}

export function parseMemoryBudget(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return defaultMemoryBudget()
  const mb = Number(raw)
  if (!Number.isInteger(mb) || mb < 256) {
    throw new Error(`Invalid VIEWER_PROTOTYPE_MEMORY_MB "${raw}". Expected a whole number of megabytes, 256 or more`)
  }
  return mb * MB
}

/** `/proc/<pid>/stat`: the process group is field 5 and the pages in memory are field 24. */
export function groupAndPages(stat: string): { group: number; pages: number } | null {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
  const group = Number(fields[2])
  const pages = Number(fields[21])
  return Number.isInteger(group) && Number.isInteger(pages) ? { group, pages } : null
}

/**
 * Memory in use, per process group. Each prototype runs in a group of its own,
 * so this counts everything it started. Memory that processes share is counted
 * once for each, which makes the numbers a little high.
 */
export async function memoryByGroup(): Promise<Map<number, number>> {
  const totals = new Map<number, number>()
  const add = (group: number, bytes: number): void => void totals.set(group, (totals.get(group) ?? 0) + bytes)
  if (process.platform === "linux") {
    const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name))
    await Promise.all(
      pids.map(async (pid) => {
        const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => null)
        const found = stat === null ? null : groupAndPages(stat)
        if (found) add(found.group, found.pages * 4096)
      }),
    )
    return totals
  }
  const { stdout } = await promisify(execFile)("ps", ["-axo", "pgid=,rss="], { maxBuffer: 16 * MB })
  for (const line of stdout.split("\n")) {
    const [group, kilobytes] = line.trim().split(/\s+/).map(Number)
    if (group && kilobytes) add(group, kilobytes * 1024)
  }
  return totals
}
