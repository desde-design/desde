import type { Project, ProjectBranch, StorageAdapter } from "../storage/types"

const LABEL = /^br-([a-z0-9]{16})$/

/**
 * The project's public link opens the main branch and nothing else (X40), so
 * for a branch the project counts as one that takes a signed-in person.
 */
export function withBranchAccess(project: Project): Project {
  return { ...project, access: project.access === "public-link" ? "all-members" : project.access }
}

/**
 * A pushed branch as if it were a project of its own: served under
 * `br-<id>` where the project has its slug, and showing the branch's build.
 * Everything that serves a project then serves a branch by the same rules.
 */
export function branchAsProject(project: Project, branch: ProjectBranch): Project {
  return { ...withBranchAccess(project), slug: `br-${branch.id}`, activeDeploymentId: branch.activeDeploymentId }
}

/** A project's branch by name. The main branch is the project itself, and `null` is no such branch. */
export async function projectAtBranch(storage: StorageAdapter, project: Project, branch: string): Promise<Project | null> {
  if (branch === project.repoConfig?.branch) return project
  const found = (await storage.listProjectBranches(project.id)).find((b) => b.branch === branch)
  return found ? branchAsProject(project, found) : null
}

/** What an address names: a project by its slug, or a branch by `br-<id>`. */
export async function projectAtAddress(storage: StorageAdapter, slug: string): Promise<Project | null> {
  const id = LABEL.exec(slug)?.[1]
  const branch = id === undefined ? null : await storage.getProjectBranch(id)
  if (!branch) return storage.getProjectBySlug(slug)
  const project = await storage.getProject(branch.projectId)
  return project && branchAsProject(project, branch)
}
