import { tryGit } from "./git"

/**
 * Normalise a git remote to `owner/name`, or null when it isn't recognisable.
 *
 * Handles the three forms a real checkout produces: HTTPS, SSH scp-style, and
 * `ssh://`, with or without a trailing `.git`. Anything else returns null and
 * the caller finds no project: failing to RECOGNISE a remote must degrade to
 * "no match found", never to an error, because a project with an exotic remote
 * is still a perfectly valid project.
 */
export function parseRepoRemote(remoteUrl: string): { owner: string; name: string } | null {
  const trimmed = remoteUrl.trim()
  if (trimmed === "") return null
  // git@host:owner/name(.git) | ssh://…/owner/name(.git) | https://…/owner/name(.git)
  const match = trimmed.match(/[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/)
  if (!match) return null
  const [, owner, name] = match
  if (!owner || !name) return null
  return { owner, name }
}

/** Whose repo this is a copy of, or null when it has no `origin` that says so. */
export async function repoAddress(repo: string): Promise<{ owner: string; name: string } | null> {
  const origin = await tryGit(repo, ["remote", "get-url", "origin"])
  return origin.code === 0 ? parseRepoRemote(origin.stdout) : null
}
