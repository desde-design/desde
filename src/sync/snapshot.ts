import { copyFile, mkdtemp, rm, stat, utimes } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { git, readRef, splitNul, treeOf, tryGit } from "./git"
import type { EndedTurn } from "./state"

/** `hand-or-claude` is a change outside a turn, when Claude or one of its agents may have made it. */
export type EntryKind = "claude" | "hand" | "hand-or-claude" | "combined"
export type SkipReason = "env" | "too-large" | "submodule"

export interface SkippedFile {
  path: string
  reason: SkipReason
}

export interface Snapshot {
  commit: string
  tree: string
  skipped: SkippedFile[]
}

export const MAX_FILE_BYTES = 50 * 1024 * 1024
export const localRef = (versionId: string): string => `refs/desde/local/${versionId}`
export const sharedRef = (versionId: string): string => `refs/desde/shared/${versionId}`

const IDENTITY = {
  GIT_AUTHOR_NAME: "Desde",
  GIT_AUTHOR_EMAIL: "sync@desde.invalid",
  GIT_COMMITTER_NAME: "Desde",
  GIT_COMMITTER_EMAIL: "sync@desde.invalid",
}

export function isEnvFile(path: string): boolean {
  return /^\.env(\..+)?$/.test(basename(path))
}

/** Files that differ from HEAD and are not sent: uncommitted `.env` files, big files, repos inside the repo. */
export async function findSkipped(repo: string): Promise<SkippedFile[]> {
  const status = splitNul(
    await git(repo, ["status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--ignored=matching"]),
  )
  const committed = new Set(splitNul(await git(repo, ["ls-tree", "-r", "-z", "--name-only", "HEAD"])))
  const skipped: SkippedFile[] = []
  for (const line of status) {
    const code = line.slice(0, 2)
    const path = line.slice(3)
    if (isEnvFile(path)) {
      if (!committed.has(path)) skipped.push({ path, reason: "env" })
      continue
    }
    if (code === "!!") continue
    if (path.endsWith("/")) {
      skipped.push({ path, reason: "submodule" })
      continue
    }
    const info = await stat(join(repo, path)).catch(() => null)
    if (info?.isFile() && info.size > MAX_FILE_BYTES) skipped.push({ path, reason: "too-large" })
  }
  const staged = splitNul(await git(repo, ["ls-files", "-s", "-z"]))
  for (const entry of staged) {
    if (entry.startsWith("160000 ")) {
      skipped.push({ path: entry.slice(entry.indexOf("\t") + 1), reason: "submodule" })
    }
  }
  return skipped
}

/**
 * Runs `fn` with a private copy of the index. The user's own index, staged
 * changes and commit hooks are never involved.
 */
export async function withPrivateIndex<T>(
  repo: string,
  fn: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  const gitDir = resolve(repo, await git(repo, ["rev-parse", "--git-dir"]))
  const dir = await mkdtemp(join(gitDir, "desde-index-"))
  const index = join(dir, "index")
  try {
    const original = await stat(join(gitDir, "index")).catch(() => null)
    if (original) {
      await copyFile(join(gitDir, "index"), index)
      // Git treats a file changed in the same instant as the index as "maybe
      // changed" and reads it. A copy with a newer time would lose that, and an
      // edit of the same size would be missed. Rounded down, to be on the safe side.
      const second = Math.floor(original.mtimeMs / 1000)
      await utimes(index, second, second)
    }
    return await fn({ GIT_INDEX_FILE: index })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Loads the current files into a private index. Returns its tree. */
export async function stageAll(
  repo: string,
  env: Record<string, string>,
  skipped: SkippedFile[],
): Promise<string> {
  const leaveOut = skipped.filter((file) => file.reason !== "env").map((file) => `:(exclude,literal)${file.path}`)
  await git(repo, ["add", "-A", "--", ".", ...leaveOut], { env })
  for (const file of skipped) {
    if (file.reason === "env") await tryGit(repo, ["update-index", "--force-remove", "--", file.path], { env })
  }
  return git(repo, ["write-tree"], { env })
}

/** Leaves out any commit another one in the list already contains. */
export async function minimalParents(repo: string, candidates: (string | null)[]): Promise<string[]> {
  const unique = [...new Set(candidates.filter((c): c is string => c !== null))]
  const kept: string[] = []
  for (const commit of unique) {
    let contained = false
    for (const other of unique) {
      if (other === commit) continue
      if ((await tryGit(repo, ["merge-base", "--is-ancestor", commit, other])).code === 0) contained = true
    }
    if (!contained) kept.push(commit)
  }
  return kept
}

/** What an entry says about the turn that made it. */
export type TurnWords = Pick<EndedTurn, "said" | "stopped"> & { turn?: string | null }

export async function commitTree(
  repo: string,
  tree: string,
  parents: string[],
  kind: EntryKind,
  head: string,
  turn: TurnWords | null = null,
): Promise<string> {
  const id = turn?.turn ? `Desde-Turn: ${turn.turn}\n` : ""
  // Encoded, so that the sentence stays one line of plain letters in every repo's settings.
  const said = turn?.said ? `Desde-Said: ${encodeURIComponent(turn.said)}\n` : ""
  const stopped = turn?.stopped ? "Desde-Stopped: yes\n" : ""
  const message = `Desde ${kind}\n\nDesde-Entry: ${kind}\nDesde-Head: ${head}\n${id}${said}${stopped}`
  return git(repo, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p])], {
    env: IDENTITY,
    input: message,
  })
}

/** How far back to look for a turn's own entries. */
const ENTRIES_OF_A_TURN = 50

/**
 * True when this turn sent work before it had these words. Claude's sentence
 * comes at the end, and by then a check may have sent everything.
 */
async function hasNewWords(repo: string, last: string, turn: TurnWords | null): Promise<boolean> {
  if (!turn?.turn || (!turn.said && !turn.stopped)) return false
  const format = ["Turn", "Said", "Stopped"].map((key) => `%(trailers:key=Desde-${key},valueonly,separator=)`).join("%x09")
  const log = await git(repo, ["log", "--first-parent", `--max-count=${ENTRIES_OF_A_TURN}`, `--format=${format}`, last])
  const newest = log.split("\n").map((line) => line.split("\t")).find(([id]) => id === turn.turn)
  return newest !== undefined && (newest[1] !== encodeURIComponent(turn.said ?? "") || newest[2] !== (turn.stopped ? "yes" : ""))
}

/**
 * Saves the current files as an entry. When nothing changed since the last
 * entry and HEAD has not moved, it returns that entry instead of a new one.
 */
export async function takeSnapshot(
  repo: string,
  versionId: string,
  kind: EntryKind,
  turn: TurnWords | null = null,
): Promise<Snapshot> {
  for (;;) {
    const skipped = await findSkipped(repo)
    const tree = await withPrivateIndex(repo, (env) => stageAll(repo, env, skipped))
    const head = await git(repo, ["rev-parse", "HEAD"])
    const last = await readRef(repo, localRef(versionId))
    if (last !== null && (await treeOf(repo, last)) === tree) {
      if ((await tryGit(repo, ["merge-base", "--is-ancestor", head, last])).code === 0) {
        const recorded = await git(repo, ["log", "-1", "--format=%(trailers:key=Desde-Head,valueonly)", last])
        if (recorded.trim() === head && !(await hasNewWords(repo, last, turn))) return { commit: last, tree, skipped }
      }
    }
    const parents = await minimalParents(repo, [last, await readRef(repo, sharedRef(versionId)), head])
    // Nobody was looking before the first one, so it can hold anybody's work.
    const commit = await commitTree(repo, tree, parents, last === null && kind === "hand" ? "hand-or-claude" : kind, head, turn)
    const moved = await tryGit(repo, ["update-ref", localRef(versionId), commit, last ?? ""])
    if (moved.code === 0) return { commit, tree, skipped }
  }
}
