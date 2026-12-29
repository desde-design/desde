import { combineTrees } from "./combine"
import { readCheckoutState, type PauseReason } from "./checkout-state"
import { git, readRef, splitNul, treeOf, tryGit } from "./git"
import {
  commitTree,
  localRef,
  minimalParents,
  sharedRef,
  stageAll,
  takeSnapshot,
  withPrivateIndex,
  type EntryKind,
  type SkippedFile,
  type TurnWords,
} from "./snapshot"

export interface SyncTarget {
  draftId: string
  /** The server's git address for this working version. */
  gitUrl: string
  /** The one ref this person may write there. */
  ref: string
  /** Sent as an HTTP header, through the environment. Null in tests that use a folder. */
  authHeader: string | null
}

export type FirstSyncChoice = "bring-in" | "keep-local"
/** Whose version of the files in conflict to keep. */
export type ConflictChoice = "local" | "desde"

export interface SyncOptions {
  repo: string
  target: SyncTarget
  kind: EntryKind
  /** The Claude turn whose work this sync finds. Without one, it is `kind`. */
  ended?: TurnWords | null
  /** The local computer's work is saved as an entry, and goes up with this sync or a later one. */
  onSaved?: () => Promise<void>
  /** Answers the question a first sync asks when the server already has older work. */
  choice?: FirstSyncChoice
  /** Ends a conflict: files both sides changed in the same place become this side's version. */
  keep?: ConflictChoice
  /** For a check: stops where a usual sync would write files here. */
  sendOnly?: boolean
  /**
   * True while Claude or one of its agents may be changing files here. Work that
   * nobody finished is only sent with a turn that ended, and files are never
   * written here meanwhile.
   */
  turnActive: () => Promise<boolean>
}

export type SyncOutcome =
  | { state: "synced"; commit: string; written: string[]; sent: boolean; skipped: SkippedFile[] }
  | { state: "waiting" }
  | { state: "paused"; reason: PauseReason }
  | { state: "conflict"; files: string[]; theirs: string }
  | { state: "needs-choice"; files: string[] }
  | { state: "offline"; detail: string }
  | { state: "refused"; detail: string }
  | { state: "busy" }
  /** Only with `sendOnly`: the server has work that this checkout doesn't have. */
  | { state: "newer" }

const MAX_TRIES = 3

function remoteEnv(target: SyncTarget): Record<string, string> {
  if (target.authHeader === null) return {}
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: ${target.authHeader}`,
  }
}

type Fetched = { ok: true; commit: string | null } | { ok: false; detail: string }

async function fetchServer(repo: string, target: SyncTarget): Promise<Fetched> {
  const env = remoteEnv(target)
  const list = await tryGit(repo, ["ls-remote", target.gitUrl, target.ref], { env })
  if (list.code !== 0) return { ok: false, detail: list.stderr.trim() }
  const commit = list.stdout.split("\t")[0]?.trim() ?? ""
  if (commit === "") return { ok: true, commit: null }
  if ((await tryGit(repo, ["cat-file", "-e", `${commit}^{commit}`])).code !== 0) {
    const got = await tryGit(repo, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", target.gitUrl, target.ref], { env })
    if (got.code !== 0) return { ok: false, detail: got.stderr.trim() }
  }
  return { ok: true, commit }
}

async function changedFiles(repo: string, from: string, to: string): Promise<string[]> {
  return splitNul(await git(repo, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", from, to]))
}

/**
 * Turns the local computer's files from `from` into `to`, uncommitted.
 *
 * Git does the safety check: `read-tree -m -u` refuses when a file no longer
 * matches the snapshot, or when it would overwrite a file git does not track,
 * and then it writes nothing at all.
 */
async function writeFiles(repo: string, from: string, to: string, skipped: SkippedFile[]): Promise<boolean> {
  return withPrivateIndex(repo, async (env) => {
    if ((await stageAll(repo, env, skipped)) !== from) return false
    return (await tryGit(repo, ["read-tree", "-m", "-u", from, to], { env })).code === 0
  })
}

export async function syncOnce(opts: SyncOptions): Promise<SyncOutcome> {
  const { repo, target } = opts
  const checkout = await readCheckoutState(repo)
  if (!checkout.ready) return { state: "paused", reason: checkout.reason }
  if (!opts.ended && (await opts.turnActive())) return { state: "waiting" }

  let { keep } = opts
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const mine = await takeSnapshot(repo, target.draftId, opts.ended ? "claude" : opts.kind, opts.ended)
    await opts.onSaved?.()
    const fetched = await fetchServer(repo, target)
    if (!fetched.ok) return { state: "offline", detail: fetched.detail }
    const theirs = fetched.commit
    const shared = await readRef(repo, sharedRef(target.draftId))

    let result = mine.commit
    let written: string[] = []
    if (theirs !== null && theirs !== shared) {
      const theirTree = await treeOf(repo, theirs)
      const differs = theirTree !== mine.tree
      // A conflict comes after the older work was brought in, so who settles one has answered this.
      if (shared === null && differs && opts.choice === undefined && opts.keep === undefined) {
        return { state: "needs-choice", files: await changedFiles(repo, mine.tree, theirTree) }
      }
      let tree = mine.tree
      if (differs && opts.choice !== "keep-local") {
        const base = shared ?? (await git(repo, ["merge-base", mine.commit, theirs]))
        const combined = await combineTrees(repo, await treeOf(repo, base), mine.tree, theirTree, keep && (keep === "local" ? "ours" : "theirs"))
        if (!combined.ok) return { state: "conflict", files: combined.files, theirs }
        tree = combined.tree
      }
      if (tree !== mine.tree) {
        if (opts.sendOnly) return { state: "newer" }
        if (await opts.turnActive()) return { state: "waiting" }
        written = await changedFiles(repo, mine.tree, tree)
        if (!(await writeFiles(repo, mine.tree, tree, mine.skipped))) {
          // Somebody saved a file just now. Giving up the local computer's version was about the older one, so ask again.
          if (keep === "desde") keep = undefined
          continue
        }
      }
      const parents = await minimalParents(repo, [mine.commit, theirs])
      result =
        parents.length === 1 && tree === (await treeOf(repo, parents[0]!))
          ? parents[0]!
          : await commitTree(repo, tree, parents, "combined", checkout.head)
    }

    if (result !== theirs) {
      const push = await tryGit(repo, ["push", "--quiet", "--porcelain", target.gitUrl, `${result}:${target.ref}`], {
        env: remoteEnv(target),
      })
      if (push.code !== 0) {
        const now = await fetchServer(repo, target)
        if (!now.ok) return { state: "offline", detail: now.detail }
        if (now.commit !== theirs) continue
        // The next sync starts again from the last version the server took. Built on
        // this one, it would send the refused files again, even after they are gone.
        const back = shared === null ? ["-d", localRef(target.draftId)] : [localRef(target.draftId), shared]
        await tryGit(repo, ["update-ref", ...back, mine.commit])
        return { state: "refused", detail: push.stderr.trim() || push.stdout.trim() }
      }
    }
    await git(repo, ["update-ref", sharedRef(target.draftId), result])
    // Only when nobody saved a newer entry meanwhile. If somebody did, it stays the newest.
    await tryGit(repo, ["update-ref", localRef(target.draftId), result, mine.commit])
    return { state: "synced", commit: result, written, sent: result !== theirs, skipped: mine.skipped }
  }
  return { state: "busy" }
}
