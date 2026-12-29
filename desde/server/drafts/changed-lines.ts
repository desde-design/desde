import { splitNul } from "../../../src/sync/git"
import { git } from "./bare-git"

export interface ChangedLine {
  kind: "same" | "added" | "removed"
  text: string
}

export interface ChangedFile {
  path: string
  change: "added" | "changed" | "deleted"
  /** The changed places, with a few lines around each. Empty when only the file's rights changed. */
  places: { line: number; lines: ChangedLine[] }[]
  /** Why there are no lines, or not all of them. */
  hidden: "binary" | "too-large" | "cut" | null
}

export interface ChangedLines {
  files: ChangedFile[]
  /** Changed files that are not in `files`. */
  moreFiles: number
}

const MAX_FILES = 50
const MAX_FILE_BYTES = 256 * 1024
const MAX_BYTES = 4 * 1024 * 1024
const MAX_LINES_PER_FILE = 400
const MAX_LINES = 2000
const MAX_LINE = 500

interface Change {
  path: string
  status: string
  before: string
  after: string
}

/** Blobs are named by their content, so a pair of them has one difference, whatever the file is called. */
const pairOf = ({ before, after }: Pick<Change, "before" | "after">): string => `${before}..${after}`

async function changesBetween(dir: string, from: string, to: string): Promise<Change[]> {
  const parts = splitNul(await git(dir, ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", from, to]))
  const changes: Change[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [, , before = "", after = "", status = ""] = parts[i]!.split(" ")
    changes.push({ path: parts[i + 1]!, status, before, after })
  }
  return changes
}

/** Bytes per blob. One that isn't a file's content, such as a repo in the repo, is left out. */
async function sizesOf(dir: string, blobs: string[]): Promise<Map<string, number>> {
  const answer = await git(dir, ["cat-file", "--batch-check"], { input: `${blobs.join("\n")}\n` })
  return new Map(
    answer
      .split("\n")
      .map((line) => line.split(" "))
      .filter(([, type]) => type === "blob")
      .map(([blob = "", , size]) => [blob, Number(size)]),
  )
}

type Places = Pick<ChangedFile, "places" | "hidden">

/** Reads git's patch text. Lines are counted off each place's header, so nothing in a file can pass for a header. */
export function readPatch(patch: string): Map<string, Places> {
  const found = new Map<string, Places>()
  let file: Places | null = null
  let shown = 0
  let shownInAll = 0
  const text = patch.split("\n")
  for (let i = 0; i < text.length; i++) {
    const line = text[i]!
    const index = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line)
    if (index) {
      file = { places: [], hidden: null }
      shown = 0
      found.set(pairOf({ before: index[1]!, after: index[2]! }), file)
      continue
    }
    if (!file) continue
    if (line.startsWith("Binary files ")) file.hidden = "binary"
    const place = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (!place) continue
    let before = Number(place[1] ?? 1)
    let after = Number(place[3] ?? 1)
    const lines: ChangedLine[] = []
    while ((before > 0 || after > 0) && i + 1 < text.length) {
      const next = text[++i]!
      // "\ No newline at end of file" belongs to the line before it.
      if (next.startsWith("\\")) continue
      const kind = next.startsWith("+") ? "added" : next.startsWith("-") ? "removed" : "same"
      if (kind !== "added") before -= 1
      if (kind !== "removed") after -= 1
      if (shown < MAX_LINES_PER_FILE && shownInAll < MAX_LINES) {
        shown += 1
        shownInAll += 1
        lines.push({ kind, text: next.slice(1, MAX_LINE + 1) })
      } else file.hidden = "cut"
    }
    if (lines.length > 0) file.places.push({ line: Number(place[2]), lines })
  }
  return found
}

const CHANGES: Record<string, ChangedFile["change"]> = { A: "added", D: "deleted" }

/**
 * The lines of `files` that differ between two commits. There is a limit on
 * everything, because a page shows them and a repo can hold anything.
 */
export async function changedLines(dir: string, from: string, to: string, files: string[]): Promise<ChangedLines> {
  const wanted = new Set(files)
  const all = (await changesBetween(dir, from, to)).filter((change) => wanted.has(change.path))
  const first = all.slice(0, MAX_FILES)
  if (first.length === 0) return { files: [], moreFiles: 0 }
  const isNone = (blob: string): boolean => /^0+$/.test(blob)
  const sizes = await sizesOf(dir, first.flatMap((c) => [c.before, c.after]).filter((blob) => !isNone(blob)))
  const readable: string[] = []
  let bytes = 0
  for (const change of first) {
    const both = [change.before, change.after].map((blob) => (isNone(blob) ? 0 : (sizes.get(blob) ?? Infinity)))
    if (both.some((size) => size > MAX_FILE_BYTES) || bytes + both[0]! + both[1]! > MAX_BYTES) continue
    bytes += both[0]! + both[1]!
    readable.push(change.path)
  }
  const patch =
    readable.length === 0
      ? ""
      : await git(dir, [
          ...["--literal-pathspecs", "diff-tree", "-r", "-p", "-U2", "--full-index", "--no-renames", "--no-color"],
          ...["--no-ext-diff", "--no-textconv", from, to, "--", ...readable],
        ])
  const places = readPatch(patch)
  return {
    files: first.map((change) => ({
      path: change.path,
      change: CHANGES[change.status] ?? "changed",
      ...(readable.includes(change.path) ? (places.get(pairOf(change)) ?? { places: [], hidden: null }) : { places: [], hidden: "too-large" as const }),
    })),
    moreFiles: all.length - first.length,
  }
}
