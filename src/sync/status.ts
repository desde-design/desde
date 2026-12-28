import { syncProblemText, type SyncProblemText } from "../lib/sync-problem"
import { readCheckoutState } from "./checkout-state"
import { git, readRef, splitNul, tryGit } from "./git"
import { readBranchLink, readRepoLink } from "./link"
import { readToken } from "./server-api"
import { findSkipped, sharedRef, withPrivateIndex } from "./snapshot"
import { countActiveTurns, isSyncing, readLast, stateFolder, type LastSync } from "./state"

/** Files that are different from the last version the server has, or null when it has none. */
async function changedSince(repo: string, versionId: string): Promise<number | null> {
  const shared = await readRef(repo, sharedRef(versionId))
  if (shared === null) return null
  const neverSent = new Set((await findSkipped(repo)).map((file) => file.path))
  return withPrivateIndex(repo, async (env) => {
    await git(repo, ["read-tree", "--reset", shared], { env })
    const changed = await git(repo, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z"], { env })
    const added = await git(repo, ["ls-files", "--others", "--exclude-standard", "-z"], { env })
    return [...splitNul(changed), ...splitNul(added)].filter((file) => !neverSent.has(file)).length
  })
}

/** "at 5:26 PM", with the day in front when that was not today. */
function when(iso: string, now: Date): string {
  const at = new Date(iso)
  const time = `at ${at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`
  if (at.toDateString() === now.toDateString()) return time
  return `on ${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`
}

const SIGNED_OUT: SyncProblemText = {
  heading: "Signed out",
  text: "This computer is signed out of Desde, so nothing syncs. Your changes are safe on this computer.",
  files: [],
  fix: "Run `/desde:connect` to sign in again.",
}

/** What was wrong at the last sync, or null when a new sync is all it takes. */
export function problemOfLast({ outcome, at }: LastSync, server: string, now: Date): SyncProblemText | null {
  switch (outcome.state) {
    case "conflict":
    case "needs-choice":
      return syncProblemText({ state: outcome.state, files: outcome.files, detail: "" }, "computer")
    case "refused":
    case "crashed":
      return syncProblemText({ state: outcome.state, files: [], detail: outcome.detail }, "computer")
    case "busy":
      return syncProblemText({ state: "busy", files: [], detail: "" }, "computer")
    case "signed-out":
      return SIGNED_OUT
    case "offline":
      return {
        heading: "Desde can't be reached",
        text: `The last sync, ${when(at, now)}, got no answer from ${server}. Your changes are safe on this computer.`,
        files: [],
        fix: "It tries again after each turn. Check that the server is running and that this computer is online.",
      }
    default:
      return null
  }
}

export const written = ({ heading, text, files, fix }: SyncProblemText): string =>
  [`**${heading}.** ${text}`, ...files.map((file) => `- \`${file}\``), fix].join("\n")

/**
 * Whether this checkout syncs, for `/desde:status`. It only looks: it reads what
 * the last sync wrote down and asks git, and it never asks the server.
 */
export async function describeStatus(cwd: string, now = new Date()): Promise<string> {
  const top = await tryGit(cwd, ["rev-parse", "--show-toplevel"])
  if (top.code !== 0) return "This folder isn't in a git repo, so there is nothing to sync."
  const repo = top.stdout.trim()
  const link = await readRepoLink(repo)
  if (!link) return "This repo isn't connected to Desde. Run `/desde:connect` to start."

  const dir = await stateFolder(repo)
  const [checkout, last, token] = [await readCheckoutState(repo), await readLast(dir), await readToken(link.server)]
  const connected = `Connected to ${last?.here?.project ?? "Desde"}${checkout.ready ? `, on ${checkout.branch}` : ""}.`
  const address = last?.here?.address
  const url = checkout.ready && address?.branch === checkout.branch ? `\n${address.url}` : ""
  const withProblem = (problem: SyncProblemText): string => `${connected}\n${written(problem)}${url}`

  if (token === null) return withProblem(SIGNED_OUT)
  if (await isSyncing(dir)) return `${connected} Syncing now.`
  if (!checkout.ready) {
    return withProblem(syncProblemText({ state: "paused", files: [], detail: checkout.reason }, "computer"))
  }

  const whenDone = (await countActiveTurns(dir)) > 1 ? "when every Claude Code session in this folder has finished its turn" : "when this turn ends"
  const problem = last?.branch === checkout.branch || last?.outcome.state === "signed-out" ? problemOfLast(last, link.server, now) : null
  if (problem) return withProblem(problem)
  if (last?.branch !== checkout.branch || last.outcome.state !== "synced") {
    return `${connected} This branch syncs by itself ${whenDone}.${url}`
  }

  const version = (await readBranchLink(repo, checkout.branch))?.link.versionId
  const changed = version ? await changedSince(repo, version) : null
  const rest =
    !changed
      ? `${changed === 0 ? "Nothing is waiting to sync. " : ""}New work syncs by itself after each turn.`
      : `${changed === 1 ? "1 file" : `${changed} files`} changed since then. ${changed === 1 ? "It syncs" : "They sync"} ${whenDone}.`
  return `${connected} Last synced ${when(last.at, now)}. ${rest}${url}`
}
