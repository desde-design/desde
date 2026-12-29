/**
 * The link of a branch. It never changes, and it says nothing about people:
 * what it shows depends on who opens it (see `shown.ts`).
 */
export function branchHref(slug: string, branch: string): string {
  return [`/projects/${encodeURIComponent(slug)}`, ...branch.split("/").map(encodeURIComponent)].join("/")
}

/** The branch that the end of such a link names, or null when it can't be read. */
export function branchFromLink(parts: string[]): string | null {
  try {
    return parts.map(decodeURIComponent).join("/")
  } catch {
    return null
  }
}

/** Where the page asks what such a link shows, after `/api/v1`. Without a branch, it is the project's own link. */
export function linkAddress(projectId: string, branch?: string): string {
  const link = branch === undefined ? "latest" : `branches/${encodeURIComponent(branch)}`
  return `/projects/${encodeURIComponent(projectId)}/${link}`
}
