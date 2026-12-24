import { readCheckoutState } from "./checkout-state"
import { git, tryGit } from "./git"
import { readBranchLink, readRepoLink, writeBranchLink, type BranchLink } from "./link"
import type { EntryKind } from "./snapshot"
import { anyTurnActive, readLast, stateDir, withSyncLock, writeLast, type LastSync } from "./state"
import { syncOnce, type SyncOptions, type SyncOutcome } from "./sync"
import { askToSync, openVersion, readToken, renameVersion, reportProblem, ServerError } from "./server-api"

const PACKAGE_FILE = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/

/** A proxy's way to say that the server behind it did not answer, as during a restart. */
const GATEWAY = new Set([502, 503, 504])

export interface RunOptions extends Pick<SyncOptions, "choice" | "keepLaptop"> {
  repo: string
  kind: EntryKind
  /** `/desde:sync` runs inside a turn, and may write files anyway: the user asked for it. */
  inTurn?: boolean
}

async function branchOf(repo: string): Promise<string> {
  return (await tryGit(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim()
}

const unanswered = (error: unknown): boolean =>
  error instanceof ServerError && (error.status === null || GATEWAY.has(error.status))

/** The branch's working version, once the server says that nobody else has the branch. */
async function linkFor(repo: string, branch: string, server: string, projectId: string, token: string): Promise<BranchLink> {
  const known = await readBranchLink(repo, branch)
  if (known && known.link.projectId === projectId) {
    if (known.renamed) {
      await renameVersion(server, token, known.link.versionId, branch)
      await writeBranchLink(repo, branch, known.link)
    } else {
      await askToSync(server, token, known.link.versionId).catch((error: unknown) => {
        // The sync goes on without an answer: it saves this turn as an entry, and finds out itself that it can't connect.
        if (!unanswered(error)) throw error
      })
    }
    return known.link
  }
  const link = await openVersion(server, token, projectId, branch)
  await writeBranchLink(repo, branch, link)
  return link
}

async function attempt(opts: RunOptions, dir: string): Promise<{ branch: string; outcome: LastSync["outcome"] }> {
  const { repo } = opts
  const checkout = await readCheckoutState(repo)
  const branch = checkout.ready ? checkout.branch : await branchOf(repo)
  const link = await readRepoLink(repo)
  if (!link) return { branch, outcome: { state: "not-connected" } }
  const token = await readToken(link.server)
  if (!token) return { branch, outcome: { state: "signed-out" } }
  let versionId: string | null = null
  const turnActive = async (): Promise<boolean> => opts.inTurn !== true && (await anyTurnActive(dir))
  try {
    if (!checkout.ready) {
      const outcome: SyncOutcome = { state: "paused", reason: checkout.reason }
      const known = branch ? await readBranchLink(repo, branch) : null
      if (known) await reportProblem(link.server, token, known.link.versionId, outcome)
      return { branch, outcome }
    }
    if (await turnActive()) return { branch, outcome: { state: "waiting" } }
    versionId = (await readBranchLink(repo, branch))?.link.versionId ?? null
    const version = await linkFor(repo, branch, link.server, link.projectId, token)
    versionId = version.versionId
    const outcome = await syncOnce({
      repo,
      kind: opts.kind,
      choice: opts.choice,
      keepLaptop: opts.keepLaptop,
      turnActive,
      target: {
        versionId: version.versionId,
        ref: version.ref,
        gitUrl: `${link.server}/git/${version.versionId}.git`,
        authHeader: `Bearer ${token}`,
      },
    })
    if (outcome.state === "offline" || outcome.state === "refused") {
      // The git address says "not found" to anyone who may not sync, whatever the
      // reason. The API says why, also when somebody took the branch a moment ago.
      await askToSync(link.server, token, version.versionId)
    }
    if (outcome.state !== "waiting" && outcome.state !== "offline") {
      // The sync itself is done, so what it found counts even if this message is lost.
      await reportProblem(link.server, token, version.versionId, outcome).catch(() => undefined)
    }
    return { branch, outcome }
  } catch (error) {
    if (!(error instanceof ServerError)) {
      const outcome = { state: "crashed" as const, detail: error instanceof Error ? error.message : String(error) }
      // The server may be out of reach too. Claude Code shows it either way.
      if (versionId) await reportProblem(link.server, token, versionId, outcome).catch(() => undefined)
      return { branch, outcome }
    }
    if (error.status === 401) return { branch, outcome: { state: "signed-out" } }
    if (error.takenBy) return { branch, outcome: { state: "taken", by: error.takenBy } }
    return { branch, outcome: { state: unanswered(error) ? "offline" : "refused", detail: error.message } }
  }
}

/** One sync of this checkout. Null means another process is at it, and will go round again. */
export async function runSync(opts: RunOptions): Promise<LastSync | null> {
  const repo = await git(opts.repo, ["rev-parse", "--show-toplevel"])
  // Before anything is written: a repo that isn't connected is left as it is.
  if (!(await readRepoLink(repo))) {
    return { branch: await branchOf(repo), outcome: { state: "not-connected" }, packages: [], at: new Date().toISOString() }
  }
  const dir = await stateDir(repo)
  return withSyncLock(dir, async () => {
    const { branch, outcome } = await attempt({ ...opts, repo }, dir)
    const before = await readLast(dir)
    // Waiting says nothing new, so a problem from before stays on record.
    if (before && outcome.state === "waiting") return { ...before, branch, outcome }
    const packages = outcome.state === "synced" ? outcome.written.filter((file) => PACKAGE_FILE.test(file)) : []
    const last: LastSync = { branch, outcome, packages, at: new Date().toISOString(), ...(before?.shown ? { shown: before.shown } : {}) }
    await writeLast(dir, last)
    return last
  })
}
