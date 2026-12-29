import type { AlsoWorking, LastSync } from "./state"

const list = (files: string[]): string =>
  files.length <= 5 ? files.join(", ") : `${files.slice(0, 5).join(", ")} and ${files.length - 5} more`

const PAUSED: Record<string, string> = {
  "no-branch": "no branch is checked out",
  "no-commits": "this repo has no commits yet",
  rebase: "a rebase is half done",
  merge: "a merge is half done",
  "cherry-pick": "a cherry-pick is half done",
  revert: "a revert is half done",
  bisect: "a bisect is running",
}
/**
 * What Claude is told about Desde in every conversation. The steps are in the
 * command, `claude-plugin/commands/check.md`, so they cost nothing until then.
 */
export const CHECK_RULE = [
  "This repo is connected to Desde, which runs the work as a page people can open. Work syncs there by itself after each turn. Nobody has to run a command for that.",
  "When you or one of your agents changed something that shows on a page, and you have a browser, look at it in Desde before you finish: run /desde:check and do what it says. Look once, and once more if you fixed something. Then finish, and say in one or two sentences what you checked and what is still wrong.",
  "When nothing that changed shows on a page, don't check, and don't mention it. Without a browser, don't check, and say in one sentence that you didn't look at the page.",
  "An agent can still be working in this folder. Look anyway. If the page shows its unfinished work, leave that alone, and say so.",
  "If the browser isn't signed in to Desde, ask the person to sign in there, and finish. Never sign in for them.",
].join("\n")

const SKIPPED = { env: ".env files stay on this computer", "too-large": "over 50 MB", submodule: "a submodule" }

/** Also used by a hook that failed before it could start a sync. */
export function crashMessage(detail: string): string {
  return `Desde: sync failed on this computer. ${detail.trim()}`
}

/** Not a problem: nobody is stopped. It names the person and the branch, and shows none of their work. */
export function alsoWorkingMessage(others: AlsoWorking[], branch: string): string {
  const names = new Intl.ListFormat("en-US").format(others.map((other) => other.name))
  const newest = Math.max(...others.map((other) => Date.parse(other.changedAt)))
  const day = new Date(newest).toLocaleDateString("en-US", { month: "short", day: "numeric" })
  const working = `${names} ${others.length === 1 ? "is" : "are"} also working on ${branch} (last change ${day}).`
  return `Desde: ${working} You can go on, or make your own branch to keep the work apart.`
}

export const addressMessage = ({ branch, url }: { branch: string; url: string }): string => `Desde: ${branch} is at ${url}`

/** One line for the user, or null when everything is fine. */
export function messageFor(last: LastSync): string | null {
  const { outcome } = last
  switch (outcome.state) {
    case "synced": {
      const parts: string[] = []
      if (last.packages.length > 0) parts.push(`${list(last.packages)} changed in Desde. Install your packages again.`)
      if (outcome.skipped.length > 0) {
        parts.push(`Not sent to Desde: ${list(outcome.skipped.map((s) => `${s.path} (${SKIPPED[s.reason]})`))}.`)
      }
      return parts.length > 0 ? `Desde: ${parts.join(" ")}` : null
    }
    case "waiting":
    case "newer":
      return null
    case "conflict":
      return `Desde: sync is paused. ${list(outcome.files)} changed here and in Desde in the same place. Run /desde:sync to choose what to keep.`
    case "needs-choice":
      return "Desde: there is older work for this branch, and nothing was changed. Run /desde:sync to choose what to keep."
    case "paused":
      return `Desde: sync is paused because ${PAUSED[outcome.reason]}.`
    case "offline":
      return "Desde: couldn't connect. Your changes will sync later."
    case "refused":
      return `Desde: the changes were not accepted. ${outcome.detail}`
    case "busy":
      return "Desde: this version kept changing. The next sync tries again."
    case "crashed":
      return crashMessage(outcome.detail)
    case "not-connected":
      return "Desde: this repo isn't connected. Run /desde:connect."
    case "signed-out":
      return "Desde: this computer is signed out. Run /desde:connect."
  }
}
