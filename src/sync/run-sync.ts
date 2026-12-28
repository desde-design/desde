import { readCheckoutState } from "./checkout-state"
import { matching } from "./connect"
import { git, tryGit } from "./git"
import { cloneId, readBranchLink, readRepoLink, writeBranchLink, type BranchLink } from "./link"
import { takeSnapshot, type EntryKind, type TurnWords } from "./snapshot"
import {
  anyTurnActive,
  clearEnded,
  isOfAnother,
  isOtherTurnActive,
  markShared,
  readEnded,
  readLast,
  stateDir,
  withSyncLock,
  writeLast,
  type Here,
  type LastSync,
  type Turn,
} from "./state"
import { syncOnce, type SyncOptions, type SyncOutcome } from "./sync"
import { turnHere } from "./turn-folders"
import { openVersion, readToken, renameVersion, reportProblem, ServerError, tellCheckout } from "./server-api"

const PACKAGE_FILE = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/

/** A proxy's way to say that the server behind it did not answer, as during a restart. */
const GATEWAY = new Set([502, 503, 504])

export interface RunOptions extends Pick<SyncOptions, "choice" | "keep" | "sendOnly"> {
  repo: string
  kind: EntryKind
  /** `/desde:sync` runs inside a turn, and may write files anyway: the user asked for it. */
  inTurn?: boolean
  /** The conversation that asked, for a sync inside a turn. */
  session?: string
}

/**
 * What the entry of this sync says about its turn. Inside a turn that is the
 * turn itself, which has no sentence yet. After one, the turn that has ended.
 */
export async function wordsInTurn(
  dir: string,
  turn: Turn | null,
  session: string | undefined,
): Promise<{ words: TurnWords | null; onSaved: () => Promise<void> }> {
  // Read for each sync: a turn can end while an older sync is at work, and that one goes round again.
  const ended = await readEnded(dir)
  if (!turn || !session) return { words: ended, onSaved: () => clearEnded(dir, ended) }
  return {
    words: { turn: turn.id, said: null, stopped: false },
    onSaved: async () => {
      if (isOfAnother(ended, session, turn.id)) await markShared(dir, session)
      await clearEnded(dir, ended)
    },
  }
}

async function branchOf(repo: string): Promise<string> {
  return (await tryGit(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim()
}

async function linkFor(repo: string, branch: string, server: string, projectId: string, token: string): Promise<BranchLink> {
  const known = await readBranchLink(repo, branch)
  if (known && known.link.projectId === projectId) {
    if (known.renamed) {
      await renameVersion(server, token, known.link.versionId, branch)
      await writeBranchLink(repo, branch, known.link)
    }
    return known.link
  }
  const link = await openVersion(server, token, projectId, branch)
  await writeBranchLink(repo, branch, link)
  return link
}

interface Attempt {
  branch: string
  outcome: LastSync["outcome"]
  /** Only when the server answered. */
  here?: Omit<Here, "shown">
}

/**
 * A version stays with the repo its project had. When GitHub gave this repo a
 * new name and the project uses that one, the branch goes on in a new version.
 */
async function openAgain(repo: string, branch: string, server: string, projectId: string, token: string): Promise<void> {
  const projects = await matching(repo, server, token)
  if (!projects.some((project) => project.id === projectId)) {
    throw new ServerError("The project in Desde doesn't use this repo any more, or you can't open it.", 404)
  }
  await writeBranchLink(repo, branch, await openVersion(server, token, projectId, branch))
}

async function attempt(opts: RunOptions, dir: string, mayOpenAgain = true): Promise<Attempt> {
  const { repo } = opts
  const checkout = await readCheckoutState(repo)
  const branch = checkout.ready ? checkout.branch : await branchOf(repo)
  const link = await readRepoLink(repo)
  if (!link) return { branch, outcome: { state: "not-connected" } }
  const turnActive = async (): Promise<boolean> =>
    opts.sendOnly ? isOtherTurnActive(dir, opts.session) : opts.inTurn !== true && (await anyTurnActive(dir))
  const token = await readToken(link.server)
  if (!token) {
    // The entry is made now, so that work from after this one is not in it.
    const known = checkout.ready ? await readBranchLink(repo, branch) : null
    const ended = await readEnded(dir)
    if (known && ended && !(await turnActive())) {
      await takeSnapshot(repo, known.link.versionId, "claude", ended)
      await clearEnded(dir, ended)
    }
    return { branch, outcome: { state: "signed-out" } }
  }
  let versionId: string | null = null
  const report = async (id: string, outcome: LastSync["outcome"]): Promise<void> => {
    // The sync at the end of the turn finds the same problem, and reports it then.
    if (opts.sendOnly && outcome.state !== "synced") return
    await reportProblem(link.server, token, id, await cloneId(repo), outcome)
  }
  try {
    if (!checkout.ready) {
      const outcome: SyncOutcome = { state: "paused", reason: checkout.reason }
      const known = branch ? await readBranchLink(repo, branch) : null
      if (known) await report(known.link.versionId, outcome)
      return { branch, outcome }
    }
    if (await turnActive()) return { branch, outcome: { state: "waiting" } }
    versionId = (await readBranchLink(repo, branch))?.link.versionId ?? null
    const version = await linkFor(repo, branch, link.server, link.projectId, token)
    versionId = version.versionId
    const turn = opts.inTurn && opts.kind === "claude" ? await turnHere({ repo, dir }, opts.session) : null
    const { words, onSaved } = await wordsInTurn(dir, turn, opts.session)
    const outcome = await syncOnce({
      repo,
      kind: opts.kind,
      ended: words,
      onSaved,
      choice: opts.choice,
      keep: opts.keep,
      sendOnly: opts.sendOnly,
      turnActive,
      target: {
        versionId: version.versionId,
        ref: version.ref,
        gitUrl: `${link.server}/git/${version.versionId}.git`,
        authHeader: `Bearer ${token}`,
      },
    })
    if (outcome.state === "offline") {
      // The git address says "not found" to anyone who may not sync, whatever the
      // reason. The API says why. Saving the name it already has changes nothing.
      const isGone = await renameVersion(link.server, token, version.versionId, branch).then(
        () => false,
        (error: unknown) => {
          if (mayOpenAgain && error instanceof ServerError && error.status === 404) return true
          throw error
        },
      )
      if (isGone) {
        await openAgain(repo, branch, link.server, link.projectId, token)
        return attempt(opts, dir, false)
      }
    } else if (outcome.state !== "waiting" && (outcome.state === "synced" || !opts.sendOnly)) {
      // The sync itself is done, so what it found counts even if this message is lost.
      await report(version.versionId, outcome).catch(() => undefined)
      const before = (await readLast(dir))?.here?.version ?? null
      const left = before === version.versionId ? null : before
      const answer = await tellCheckout(link.server, token, version.versionId, left, opts.sendOnly).catch(() => null)
      if (answer) {
        const { link: page, prototype } = answer
        const address = page ? { address: { branch, url: `${link.server}${page}`, ...(prototype === undefined ? {} : { prototype }) } } : {}
        return { branch, outcome, here: { version: version.versionId, others: answer.others, project: answer.project, ...address } }
      }
    }
    return { branch, outcome }
  } catch (error) {
    if (!(error instanceof ServerError)) {
      const outcome = { state: "crashed" as const, detail: error instanceof Error ? error.message : String(error) }
      // The server may be out of reach too. Claude Code shows it either way.
      if (versionId) await report(versionId, outcome).catch(() => undefined)
      return { branch, outcome }
    }
    if (error.status === 401) return { branch, outcome: { state: "signed-out" } }
    const unanswered = error.status === null || GATEWAY.has(error.status)
    return { branch, outcome: { state: unanswered ? "offline" : "refused", detail: error.message } }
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
    const { branch, outcome, here: answer } = await attempt({ ...opts, repo }, dir)
    const before = await readLast(dir)
    if (opts.sendOnly && outcome.state !== "synced") return { branch, outcome, packages: [], at: new Date().toISOString() }
    // Waiting says nothing new, so a problem from before stays on record.
    if (before && outcome.state === "waiting") return { ...before, branch, outcome }
    const packages = outcome.state === "synced" ? outcome.written.filter((file) => PACKAGE_FILE.test(file)) : []
    // Somebody who has stopped is named again when they come back.
    const shown = (before?.here?.shown ?? []).filter((version) => answer?.others.some((other) => other.version === version))
    const here = answer ? { ...answer, shown } : before?.here
    const last: LastSync = {
      branch,
      outcome,
      packages,
      at: new Date().toISOString(),
      ...(before?.shown ? { shown: before.shown } : {}),
      ...(here ? { here } : {}),
    }
    await writeLast(dir, last)
    return last
  })
}
