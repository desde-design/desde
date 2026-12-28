/**
 * What Desde says when a session's sync has a problem. The page in Desde and
 * the plugin in Claude Code both use these words, so this file imports nothing.
 *
 * Text between backticks is code: a command to type, or a file.
 */
export interface SyncProblem {
  state: string
  /** The files that both sides changed. */
  files: string[]
  /** A short reason, for some states. */
  detail: string
}

export interface SyncProblemText {
  heading: string
  /** What happened, and what it means. */
  text: string
  /** Names to list under the text, when there are too many for a sentence. */
  files: string[]
  /** What to do. */
  fix: string
}

/** Where it is read: on the page in Desde, or in the Claude Code session that has the problem. */
export type SyncProblemPlace = "page" | "session"

const GIT_STEPS: Record<string, string> = {
  rebase: "A rebase",
  merge: "A merge",
  "cherry-pick": "A cherry-pick",
  revert: "A revert",
  bisect: "A bisect",
}

/** Git's words for a push over the server's limit, and for one over the limit of a proxy in front of it. */
const TOO_LARGE = /exceeds maximum allowed size|HTTP 413/

export function syncProblemText({ state, files, detail }: SyncProblem, place: SyncProblemPlace): SyncProblemText {
  const onPage = place === "page"
  const shows = onPage ? "This page" : "Desde"
  const inClaude = onPage ? "in that session" : "in Claude Code here"
  const reason = detail.trim() === "" ? "" : ` The reason: ${detail.trim().replace(/\.$/, "")}.`
  const mayMiss = `${shows} may not show your latest work.`

  switch (state) {
    case "conflict": {
      const [file] = files
      const isOne = files.length === 1
      const change = isOne ? "change" : "changes"
      const what = isOne ? `The same part of \`${file}\` was` : `The same parts of ${files.length} files were`
      const other = onPage
        ? `The session with the other ${change} has stopped syncing.`
        : `This session has the other ${change}, and has stopped syncing.`
      return {
        heading: "Sync conflict",
        text: `${what} changed in two of your Claude Code sessions. ${shows} shows the ${change} that arrived first. ${other}`,
        files: isOne ? [] : files,
        fix: `To fix it, run \`/desde:sync\` ${inClaude}, and choose what to keep.`,
      }
    }
    case "needs-choice":
      return {
        heading: "Choose what to keep",
        text: `${onPage ? "One of your Claude Code sessions" : "This session"} has other files than Desde for this branch. Nothing was changed.`,
        files: [],
        fix: `Run \`/desde:sync\` ${inClaude} to choose.`,
      }
    case "paused": {
      const heading = "Sync is paused"
      if (detail === "no-branch") {
        return { heading, text: "No branch is checked out.", files: [], fix: "Switch to a branch. Your work syncs again after Claude's next turn." }
      }
      if (detail === "no-commits") {
        return { heading, text: "This repo has no commits yet.", files: [], fix: "Make the first commit. Your work syncs after Claude's next turn." }
      }
      return {
        heading,
        text: onPage
          ? "A git step on your computer isn't finished, such as a merge or a rebase."
          : `${GIT_STEPS[detail] ?? "A git step"} on this computer isn't finished.`,
        files: [],
        fix: `Finish it ${onPage ? "there" : "here"}. Your work syncs again after Claude's next turn.`,
      }
    }
    case "refused": {
      const text = onPage
        ? "Desde didn't accept the last changes from one of your Claude Code sessions, so this page doesn't show them."
        : "Desde didn't accept the last changes from this session, so it doesn't show them."
      if (TOO_LARGE.test(detail)) {
        return {
          heading: "Changes too large to sync",
          text: `${text} One sync can send up to 200 MB, and some servers allow less.`,
          files: [],
          fix: `Remove large new files from ${onPage ? "that session's folder" : "the repo's folder"}. The rest syncs after Claude's next turn.`,
        }
      }
      return {
        heading: "Changes not accepted",
        text: onPage ? text : `${text}${reason}`,
        files: [],
        fix: onPage
          ? `Run \`/desde:sync\` ${inClaude}. It tries again, and says why if it fails.`
          : "Once that is solved, your work syncs after Claude's next turn.",
      }
    }
    case "busy":
      return {
        heading: "Sync didn't finish",
        text: `Files kept changing while ${onPage ? "one of your Claude Code sessions" : "this session"} was syncing. ${mayMiss}`,
        files: [],
        fix: `It tries again after Claude's next turn. To try now, run \`/desde:sync\` ${inClaude}.`,
      }
    default:
      return {
        heading: "Sync failed",
        text: `Something went wrong while ${onPage ? "one of your Claude Code sessions" : "this session"} was syncing. ${mayMiss}${onPage ? "" : reason}`,
        files: [],
        fix: onPage ? `Run \`/desde:sync\` ${inClaude}. It tries again, and says why if it fails.` : `Run \`/desde:sync\` ${inClaude} to try again.`,
      }
  }
}
