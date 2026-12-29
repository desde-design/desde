/**
 * The link of a branch. It never changes, and it says nothing about people:
 * what it shows depends on who opens it (see `shown.ts`).
 */
export function branchHref(slug: string, branch: string): string {
  return [`/project/${encodeURIComponent(slug)}`, ...branch.split("/").map(encodeURIComponent)].join("/")
}

/** The branch that the end of such a link names, or null when it can't be read. */
export function branchFromLink(parts: string[]): string | null {
  try {
    return parts.map(decodeURIComponent).join("/")
  } catch {
    return null
  }
}
