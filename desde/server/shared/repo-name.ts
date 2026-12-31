import type { ProjectRepoConfig } from "./storage/types"

export interface RepoName {
  owner: string
  name: string
  /** GitHub's number for the repo. It stays the same when the repo gets a new name. */
  repoId?: number
}

/** GitHub's names ignore case. */
export const fullName = ({ owner, name }: RepoName): string => `${owner}/${name}`.toLowerCase()

/** What a draft keeps to say which repo it was made from: the number, or the name while the number isn't known. */
export const repoKey = (repo: RepoName): string => (repo.repoId === undefined ? fullName(repo) : String(repo.repoId))

/** Compares the numbers when both are known: a name can move to another repo. */
export function isSameRepo(a: RepoName | null | undefined, b: RepoName | null | undefined): boolean {
  if (!a || !b) return false
  return a.repoId !== undefined && b.repoId !== undefined ? a.repoId === b.repoId : fullName(a) === fullName(b)
}

/** Whether the repo has this name now, or had it once. A clone keeps the old one until somebody changes it. */
export const hasOrHadName = (repo: ProjectRepoConfig, name: RepoName): boolean =>
  fullName(repo) === fullName(name) || (repo.formerNames ?? []).includes(fullName(name))

/** `next` as it is saved. `before` is the same repo as it was saved until now, or null. */
export function withFormerNames(before: ProjectRepoConfig | null, next: ProjectRepoConfig): ProjectRepoConfig {
  const { formerNames: _, ...config } = next
  const known = before ? [...(before.formerNames ?? []), fullName(before)] : []
  const formerNames = [...new Set(known)].filter((name) => name !== fullName(next))
  return formerNames.length > 0 ? { ...config, formerNames } : config
}
