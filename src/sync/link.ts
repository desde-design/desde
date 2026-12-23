import { git, tryGit } from "./git"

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

export async function readRepoLink(repo: string): Promise<RepoLink | null> {
  const [server, projectId] = await Promise.all([setting(repo, "desde.server"), setting(repo, "desde.project")])
  return server && projectId ? { server, projectId } : null
}

export async function writeRepoLink(repo: string, link: RepoLink): Promise<void> {
  await git(repo, ["config", "--local", "desde.server", link.server])
  await git(repo, ["config", "--local", "desde.project", link.projectId])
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

export async function writeBranchLink(repo: string, branch: string, link: BranchLink): Promise<void> {
  const values = { project: link.projectId, version: link.versionId, ref: link.ref, name: branch }
  for (const [key, value] of Object.entries(values)) {
    await git(repo, ["config", "--local", `branch.${branch}.desde-${key}`, value])
  }
}
