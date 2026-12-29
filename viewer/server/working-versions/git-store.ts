import { chmod, mkdir, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { splitNul } from "../../../src/sync/git"
import { tidySentence } from "../../../src/sync/said"
import type { EntryKind } from "../../../src/sync/snapshot"
import { UPDATE_HOOK } from "../git-store/update-hook"
import { createRepo, git, readRef, tryGit } from "./bare-git"
import { changedLines, type ChangedLines } from "./changed-lines"

export interface StoredEntry {
  commit: string
  kind: EntryKind
  at: string
  files: string[]
  /** The commit its changes are counted from. */
  base: string | null
  /** What Claude said first about the turn. */
  said: string | null
  /** The turn ended before Claude was done. */
  isStopped: boolean
  /** The Claude turn it belongs to. Null for other changes, and from an older plugin. */
  turn: string | null
}

export interface VersionFacts {
  commit: string
  head: string
  /** Changed files that are not in a commit, and not on GitHub's branch either. */
  uncommittedFiles: number
  unpushedCommits: number
}

export interface GitStore {
  dirFor(projectId: string): string
  /** Creates the project's repo when it isn't there yet. */
  ensure(projectId: string): Promise<string>
  /** Fetches the project's branches from GitHub. */
  refresh(projectId: string, remote: { url: string; authHeader: string }): Promise<void>
  /** GitHub's branches as of the last fetch. */
  branches(projectId: string): Promise<{ branch: string; sha: string }[]>
  facts(projectId: string, ref: string, branch: string): Promise<VersionFacts | null>
  /** Whether everything a version has is in `commit` too. True for a commit the server doesn't have. */
  isIn(projectId: string, ref: string, commit: string): Promise<boolean>
  /** How many commits GitHub's branch has that this version does not. */
  behind(projectId: string, ref: string, branch: string): Promise<number>
  /**
   * The entries after `since`, oldest first. Those without a file are left out,
   * except in a turn: one of them can bring what Claude said at its end.
   */
  entries(projectId: string, ref: string, since: string | null): Promise<StoredEntry[]>
  /** The files that differ between two commits. */
  changedFiles(projectId: string, from: string, to: string): Promise<string[]>
  /** The lines of `files` that differ between two commits. Without `base`, since the commit before `commit`. */
  lines(projectId: string, entry: { base: string | null; commit: string; files: string[] }): Promise<ChangedLines>
  remove(projectId: string): Promise<void>
}

const MAX_ENTRIES_PER_PUSH = 200
const changedBetween = async (dir: string, from: string, to: string): Promise<string[]> =>
  splitNul(await git(dir, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", from, to]))
/** The sentence as the laptop wrote it into the entry. It is checked again, because any program can write one. */
function readSaid(encoded: string): string | null {
  try {
    return tidySentence(decodeURIComponent(encoded))
  } catch {
    return null
  }
}
/** The only form the plugin writes. A commit's name can't pass for one. */
const TURN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const KINDS: readonly string[] = ["claude", "hand", "hand-or-claude", "combined"] satisfies EntryKind[]

export function createGitStore(root: string): GitStore {
  const dirFor = (projectId: string): string => {
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new Error(`Refusing a git folder for project id "${projectId}"`)
    return join(root, `${projectId}.git`)
  }
  const headOf = async (dir: string, commit: string): Promise<string> =>
    (await git(dir, ["log", "-1", "--format=%(trailers:key=Desde-Head,valueonly)", commit])).trim() || commit

  return {
    dirFor,
    async ensure(projectId) {
      const dir = dirFor(projectId)
      const hook = join(dir, "hooks", "update")
      if (!existsSync(join(dir, "HEAD"))) {
        await mkdir(dir, { recursive: true })
        await createRepo(dir)
      }
      await mkdir(join(dir, "hooks"), { recursive: true })
      await writeFile(hook, UPDATE_HOOK)
      await chmod(hook, 0o755)
      return dir
    },
    async refresh(projectId, remote) {
      const dir = dirFor(projectId)
      const before = (await git(dir, ["for-each-ref", "--format=%(objectname)", "refs/heads"])).split("\n").filter(Boolean)
      await git(dir, ["fetch", "--quiet", "--prune", "--no-tags", remote.url, "+refs/heads/*:refs/heads/*"], {
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.extraHeader",
          GIT_CONFIG_VALUE_0: remote.authHeader,
        },
      })
      // A branch GitHub deleted or rewrote keeps its old tip here. Otherwise the
      // commits of a squash-merged branch would count as "not pushed" again.
      for (const tip of new Set(before)) {
        const still = await git(dir, ["for-each-ref", "--count=1", "--contains", tip, "--format=x", "refs/heads"])
        if (still === "") await git(dir, ["update-ref", `refs/desde/seen/${tip}`, tip])
      }
    },
    async branches(projectId) {
      const list = await git(dirFor(projectId), ["for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"])
      return list
        .split("\n")
        .filter(Boolean)
        .map((line) => ({ sha: line.slice(0, line.indexOf(" ")), branch: line.slice(line.indexOf(" ") + 1) }))
    },
    async facts(projectId, ref, branch) {
      const dir = dirFor(projectId)
      const commit = await readRef(dir, ref)
      if (commit === null) return null
      const head = await headOf(dir, commit)
      const changedSince = (from: string): Promise<string[]> => changedBetween(dir, from, commit)
      let changed = await changedSince(head)
      // Committed and pushed after the last sync: the version still has it as a change, but it is on GitHub.
      const theirs = changed.length > 0 ? await readRef(dir, `refs/heads/${branch}`) : null
      if (theirs !== null) {
        const missing = new Set(await changedSince(theirs))
        changed = changed.filter((file) => missing.has(file))
      }
      const count = await git(dir, ["rev-list", "--count", head, "--not", "--glob=refs/heads/*", "--glob=refs/desde/seen/*"])
      return { commit, head, uncommittedFiles: changed.length, unpushedCommits: Number(count) }
    },
    async isIn(projectId, ref, commit) {
      const dir = dirFor(projectId)
      const tip = await readRef(dir, ref)
      if (tip === null || (await tryGit(dir, ["cat-file", "-e", `${commit}^{commit}`])).code !== 0) return true
      const head = await headOf(dir, tip)
      if ((await tryGit(dir, ["merge-base", "--is-ancestor", head, commit])).code !== 0) return false
      const changed = await changedBetween(dir, head, tip)
      if (changed.length === 0) return true
      const missing = new Set(await changedBetween(dir, commit, tip))
      return !changed.some((file) => missing.has(file))
    },
    async behind(projectId, ref, branch) {
      const dir = dirFor(projectId)
      const commit = await readRef(dir, ref)
      const theirs = await readRef(dir, `refs/heads/${branch}`)
      if (commit === null || theirs === null) return 0
      return Number(await git(dir, ["rev-list", "--count", theirs, `^${await headOf(dir, commit)}`]))
    },
    async entries(projectId, ref, since) {
      const dir = dirFor(projectId)
      const range = since !== null && (await tryGit(dir, ["cat-file", "-e", since])).code === 0 ? [`^${since}`] : []
      const log = await git(dir, [
        "log",
        // A turn's entries build on each other, so none may come before the one it follows.
        "--date-order",
        `--max-count=${MAX_ENTRIES_PER_PUSH}`,
        `--format=${["%H", "%cI", ...["Entry", "Said", "Stopped", "Turn"].map((key) => `%(trailers:key=Desde-${key},valueonly,separator=%x2C)`)].join("%x09")}`,
        ref,
        ...range,
      ])
      const found: StoredEntry[] = []
      for (const line of log.split("\n").reverse()) {
        const [commit = "", at = "", kind = "", said = "", stopped = "", id = ""] = line.split("\t")
        if (!KINDS.includes(kind)) continue
        const base = await readRef(dir, `${commit}^1`)
        const files = base === null ? [] : await changedBetween(dir, base, commit)
        // Connecting a repo without changes makes one of these, and so does a commit.
        const turn = kind === "claude" && TURN.test(id) ? id : null
        if (files.length === 0 && turn === null) continue
        found.push({ commit, kind: kind as EntryKind, at, files, base, said: readSaid(said), isStopped: stopped === "yes", turn })
      }
      return found
    },
    changedFiles: (projectId, from, to) => changedBetween(dirFor(projectId), from, to),
    async lines(projectId, { base, commit, files }) {
      const dir = dirFor(projectId)
      const from = base ?? (await readRef(dir, `${commit}^1`))
      return from === null ? { files: [], moreFiles: 0 } : changedLines(dir, from, commit, files)
    },
    async remove(projectId) {
      await rm(dirFor(projectId), { recursive: true, force: true })
    },
  }
}
