import { git, splitNul, tryGit } from "./git"
import { withPrivateIndex } from "./snapshot"

export type CombineResult = { ok: true; tree: string } | { ok: false; files: string[] }

const IDENTITY = {
  GIT_AUTHOR_NAME: "Desde",
  GIT_AUTHOR_EMAIL: "sync@desde.invalid",
  GIT_COMMITTER_NAME: "Desde",
  GIT_COMMITTER_EMAIL: "sync@desde.invalid",
}

/**
 * Combines two sets of files, comparing both with `base`.
 *
 * The three trees are wrapped in fresh commits, so git compares with exactly
 * the version both sides last had, and not with whatever their histories share.
 * It also works with git 2.38, which has no `--merge-base` option.
 */
export async function combineTrees(
  repo: string,
  base: string,
  ours: string,
  theirs: string,
  /** Where both changed the same place, use the whole file of this side. Everything else is still combined. */
  inConflicts?: "ours" | "theirs",
): Promise<CombineResult> {
  const wrap = (tree: string, parent?: string): Promise<string> =>
    git(repo, ["commit-tree", tree, ...(parent ? ["-p", parent] : [])], { env: IDENTITY, input: "combine\n" })
  const root = await wrap(base)
  const result = await tryGit(repo, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    "-z",
    await wrap(ours, root),
    await wrap(theirs, root),
  ])
  const [tree = "", ...files] = splitNul(result.stdout)
  if (result.code === 0) return { ok: true, tree }
  if (result.code === 1) {
    const conflicts = [...new Set(files)]
    if (!inConflicts) return { ok: false, files: conflicts }
    return { ok: true, tree: await withFilesFrom(repo, tree, inConflicts === "ours" ? ours : theirs, conflicts) }
  }
  throw new Error(`git merge-tree failed: ${result.stderr.trim()}`)
}

/** `tree`, with these files as they are in `source`, or gone when `source` does not have them. */
async function withFilesFrom(repo: string, tree: string, source: string, files: string[]): Promise<string> {
  const kept = new Map(
    splitNul(await git(repo, ["ls-tree", "-r", "-z", source])).map((line) => {
      const [info = "", path = ""] = line.split("\t")
      const [mode, , object] = info.split(" ")
      return [path, `${mode} ${object}`]
    }),
  )
  return withPrivateIndex(repo, async (env) => {
    await git(repo, ["read-tree", tree], { env })
    const input = files.map((file) => `${kept.get(file) ?? `0 ${"0".repeat(40)}`}\t${file}\0`).join("")
    await git(repo, ["update-index", "-z", "--index-info"], { env, input })
    return git(repo, ["write-tree"], { env })
  })
}
