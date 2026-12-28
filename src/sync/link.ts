import { randomBytes } from "node:crypto"
import { GitError, tryGit } from "./git"

/**
 * Which project a repo belongs to, and which working version a branch belongs
 * to. Both are in this copy's own git settings, which a clone never brings
 * along, so a downloaded repo can't connect itself.
 */
export interface RepoLink {
  server: string
  projectId: string
}

async function setting(repo: string, name: string): Promise<string | null> {
  const got = await tryGit(repo, ["config", "--local", "--get", name])
  return got.code === 0 ? got.stdout.trim() : null
}

/**
 * Worktrees of one repo share its settings, and git refuses a second writer
 * instead of waiting for the first. Each write takes a few milliseconds.
 */
async function saveSetting(repo: string, name: string, value: string | null): Promise<void> {
  const args = value === null ? ["config", "--local", "--unset-all", name] : ["config", "--local", name, value]
  const until = Date.now() + 5_000
  for (;;) {
    const saved = await tryGit(repo, args)
    // 5: there was nothing to remove.
    if (saved.code === 0 || (value === null && saved.code === 5)) return
    if (!saved.stderr.includes("could not lock config file") || Date.now() > until) throw new GitError(args, saved)
    await new Promise((done) => setTimeout(done, 10 + Math.random() * 40))
  }
}

export async function readRepoLink(repo: string): Promise<RepoLink | null> {
  const [server, projectId] = await Promise.all([setting(repo, "desde.server"), setting(repo, "desde.project")])
  return server && projectId ? { server, projectId } : null
}

export async function writeRepoLink(repo: string, link: RepoLink): Promise<void> {
  await saveSetting(repo, "desde.server", link.server)
  await saveSetting(repo, "desde.project", link.projectId)
  await saveSetting(repo, "desde.by-itself", null)
}

/**
 * A name for this clone and its worktrees, made the first time. The server uses
 * it to tell a person's clones apart, and it says nothing about the computer.
 */
export async function cloneId(repo: string): Promise<string> {
  const known = await setting(repo, "desde.clone")
  if (known) return known
  const made = randomBytes(12).toString("base64url")
  await saveSetting(repo, "desde.clone", made)
  return made
}

/**
 * What keeps a repo from connecting by itself. "off": the person disconnected
 * it. "asked": several projects use it, and the person was told to choose.
 */
export async function readByItself(repo: string): Promise<"off" | "asked" | null> {
  const saved = await setting(repo, "desde.by-itself")
  return saved === "off" || saved === "asked" ? saved : null
}

export const writeAsked = (repo: string): Promise<void> => saveSetting(repo, "desde.by-itself", "asked")

/** Each branch keeps its working version, so connecting again goes on where it stopped. */
export async function removeRepoLink(repo: string): Promise<void> {
  await saveSetting(repo, "desde.by-itself", "off")
  await saveSetting(repo, "desde.server", null)
  await saveSetting(repo, "desde.project", null)
}

export interface BranchLink {
  /** The project it was made for: connecting to another one starts again. */
  projectId: string
  versionId: string
  ref: string
}

/**
 * Git moves a branch's settings when it is renamed, and copies them with
 * `git branch -c`. The saved name tells the two apart: after a rename the old
 * branch is gone, after a copy it still has the same version.
 */
export async function readBranchLink(
  repo: string,
  branch: string,
): Promise<{ link: BranchLink; renamed: boolean } | null> {
  const [projectId, versionId, ref, name] = await Promise.all(
    ["project", "version", "ref", "name"].map((key) => setting(repo, `branch.${branch}.desde-${key}`)),
  )
  if (!projectId || !versionId || !ref) return null
  const link = { projectId, versionId, ref }
  if (!name || name === branch) return { link, renamed: false }
  return (await setting(repo, `branch.${name}.desde-version`)) === versionId ? null : { link, renamed: true }
}

/** True the first time a branch has this address. It is kept with the branch, so a renamed branch gets its new one. */
export async function isNewAddress(repo: string, branch: string, url: string): Promise<boolean> {
  // Renamed or deleted since the last sync, so nothing opens there any more.
  if ((await setting(repo, `branch.${branch}.desde-version`)) === null) return false
  const name = `branch.${branch}.desde-told`
  if ((await setting(repo, name)) === url) return false
  await saveSetting(repo, name, url)
  return true
}

export async function writeBranchLink(repo: string, branch: string, link: BranchLink): Promise<void> {
  const values = { project: link.projectId, version: link.versionId, ref: link.ref, name: branch }
  for (const [key, value] of Object.entries(values)) {
    await saveSetting(repo, `branch.${branch}.desde-${key}`, value)
  }
}
