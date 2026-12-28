import { syncProblemText } from "../lib/sync-problem"
import { hasAgentIn } from "./agents"
import { tryGit } from "./git"
import { readRepoLink } from "./link"
import { messageFor } from "./messages"
import { runSync } from "./run-sync"
import { countCheck, isOtherTurnActive, stateDir, type LastSync } from "./state"
import { problemOfLast, written } from "./status"
import { turnHere } from "./turn-folders"

/** One check, and one more after a fix. */
const CHECKS_PER_TURN = 2

const DONT_LOOK =
  "Finish your turn without looking in Desde. Say in one sentence that you didn't look, and why. Don't run another Desde command, don't change anything to solve this, and don't ask the person to choose."
const notChecked = (why: string): string =>
  `Not checked. ${why}\n\n${DONT_LOOK} The work stays safe on this computer, and the sync at the end of the turn handles it.`
const nothingToOpen = (why: string): string => `Not checked. The work is in Desde, but ${why}\n\n${DONT_LOOK}`

const HALF_DONE = "A check sends the whole folder, so it would show half-finished work."
const OTHER_SESSION = `Another Claude Code session is working in this folder. ${HALF_DONE}`
const OWN_AGENT = `One of your agents may still be working in this folder. ${HALF_DONE}`

/**
 * Sends the work in the middle of a turn, so that Claude can look at it before
 * it finishes. Answers Claude, and not the person. It writes no file of the
 * repo, and leaves every problem to the sync at the end of the turn.
 */
export async function check(cwd: string, session: string | undefined, tries = 30, pause = 500): Promise<string> {
  const top = await tryGit(cwd, ["rev-parse", "--show-toplevel"])
  if (top.code !== 0) return notChecked("This folder isn't in a git repo.")
  const repo = top.stdout.trim()
  const link = await readRepoLink(repo)
  if (!link) return notChecked("This repo isn't connected to Desde.")

  const dir = await stateDir(repo)
  const turn = await turnHere({ repo, dir }, session)
  const done = turn?.checks ?? 0
  if (done >= CHECKS_PER_TURN) {
    return "Not sent. This turn has had its two checks. Finish your turn now, and say what you checked and what is still wrong. The work syncs by itself when the turn ends."
  }
  if (await isOtherTurnActive(dir, session)) return notChecked(OTHER_SESSION)
  if (turn && (await hasAgentIn(repo, turn.pid))) return notChecked(OWN_AGENT)

  let last: LastSync | null = null
  for (let i = 0; last === null && i < tries; i++) {
    if (i > 0) await new Promise((next) => setTimeout(next, pause))
    last = await runSync({ repo, kind: "claude", inTurn: true, session, sendOnly: true })
  }
  if (last === null) return notChecked("Another sync is still running.")
  if (last.outcome.state === "waiting") return notChecked(OTHER_SESSION)
  if (last.outcome.state === "newer") {
    return notChecked("Desde has newer work for this branch, from another computer. A check changes no files here.")
  }
  if (last.outcome.state !== "synced") {
    const { outcome } = last
    const problem =
      outcome.state === "paused"
        ? syncProblemText({ state: "paused", files: [], detail: outcome.reason }, "computer")
        : problemOfLast(last, link.server, new Date())
    return notChecked(problem ? written(problem) : "The work didn't go up.")
  }

  if (turn && session) await countCheck(dir, session)
  const address = last.here?.address
  if (address?.branch !== last.branch || !address.prototype) return nothingToOpen("the server didn't say where it opens.")
  if (!address.prototype.canShow) {
    return nothingToOpen("this server can't show work that isn't pushed: every prototype on it shares one address.")
  }
  const leftOut = messageFor(last)
  return [
    `Sent to Desde.${turn ? ` This is check ${done + 1} of ${CHECKS_PER_TURN} in this turn.` : ""}`,
    `The page in Desde: ${address.url}`,
    ...(address.prototype.address ? [`The prototype's own address: ${address.prototype.address}`] : []),
    ...(leftOut ? [leftOut] : []),
  ].join("\n")
}
