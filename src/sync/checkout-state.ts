import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { git, readRef, tryGit } from "./git"

export type PauseReason = "no-branch" | "no-commits" | "rebase" | "merge" | "cherry-pick" | "revert" | "bisect"

export type CheckoutState =
  | { ready: true; branch: string; head: string }
  | { ready: false; reason: PauseReason }

const HALF_DONE: [string, PauseReason][] = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["BISECT_LOG", "bisect"],
]

export async function readCheckoutState(repo: string): Promise<CheckoutState> {
  const gitDir = resolve(repo, await git(repo, ["rev-parse", "--git-dir"]))
  for (const [file, reason] of HALF_DONE) {
    if (existsSync(resolve(gitDir, file))) return { ready: false, reason }
  }
  const branch = await tryGit(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"])
  if (branch.code !== 0) return { ready: false, reason: "no-branch" }
  const head = await readRef(repo, "HEAD")
  if (head === null) return { ready: false, reason: "no-commits" }
  return { ready: true, branch: branch.stdout.trim(), head }
}
