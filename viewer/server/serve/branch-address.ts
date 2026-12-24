import type { BuildQueue } from "../build/build-queue"
import type { FirstBuildState } from "./shown-key"
import type { Deployment, Project, ProjectBranch, StorageAdapter } from "../storage/types"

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

export interface PushedBranch {
  branch: string
  slug: string
  activeDeploymentId: string | null
  /** Its newest build. Null while the first one waits for its turn. */
  latest: Pick<Deployment, "id" | "status" | "createdAt" | "commitSha" | "commitMessage"> | null
}

/**
 * The branches that were pushed to since the project was connected, without the
 * main one, which is the project itself. The caller checks who may see them.
 */
export async function pushedBranches(
  storage: StorageAdapter,
  queue: Pick<BuildQueue, "isWaiting"> | undefined,
  project: Project,
): Promise<PushedBranch[]> {
  const rows = (await storage.listProjectBranches(project.id)).filter(({ branch }) => branch !== project.repoConfig?.branch)
  const builds = rows.length > 0 ? await storage.listDeployments(project.id) : []
  return rows.flatMap((row) => {
    const { slug, activeDeploymentId } = branchAsProject(project, row)
    const found = builds.find((d) => d.branch === row.branch)
    if (!found && !queue?.isWaiting(project.id, row.branch)) return []
    const latest = found && {
      id: found.id,
      status: found.status,
      createdAt: found.createdAt,
      commitSha: found.commitSha,
      commitMessage: found.commitMessage,
    }
    return [{ branch: row.branch, slug, activeDeploymentId, latest: latest ?? null }]
  })
}

/** What the newest push of a branch is doing. `none`: nothing was pushed since the project was connected. */
export type PushedState = FirstBuildState | "built"

export function newestBuildState(newest: Pick<Deployment, "status"> | undefined, isWaiting: boolean): PushedState {
  if (newest?.status === "building") return "building"
  if (isWaiting) return "waiting"
  if (newest?.status === "failed") return "failed"
  return newest ? "built" : "none"
}

/** The last push of a branch, as one line in the menu. */
export interface PushedLine {
  /** Null for an uploaded project, which has no branches. */
  branch: string | null
  state: PushedState
  /** When Desde got the push. "Try again" builds the same push once more, so its first build counts. */
  pushedAt: string | null
}

/** The main branch, and the other pushed branches when this person may open them. */
export async function pushedLines(
  storage: StorageAdapter,
  queue: Pick<BuildQueue, "isWaiting"> | undefined,
  project: Project,
  mayOpenBranches: boolean,
): Promise<{ main: PushedLine; branches: (PushedLine & { branch: string })[] }> {
  const builds = await storage.listDeployments(project.id)
  const main = project.repoConfig?.branch ?? null
  const line = <T extends string | null>(branch: T) => {
    const own = builds.filter((d) => d.branch === branch || (branch === main && d.branch === null))
    const [newest] = own
    const samePush = newest?.commitSha ? own.filter((d) => d.commitSha === newest.commitSha) : own.slice(0, 1)
    const isWaiting = branch !== null && queue?.isWaiting(project.id, branch) === true
    return { branch, state: newestBuildState(newest, isWaiting), pushedAt: samePush.at(-1)?.createdAt ?? null }
  }
  const others = mayOpenBranches ? await pushedBranches(storage, queue, project) : []
  return { main: line(main), branches: others.map(({ branch }) => line(branch)) }
}

/** What an address names: a project by its slug, or a branch by `br-<id>`. */
export async function projectAtAddress(storage: StorageAdapter, slug: string): Promise<Project | null> {
  const id = LABEL.exec(slug)?.[1]
  const branch = id === undefined ? null : await storage.getProjectBranch(id)
  if (!branch) return storage.getProjectBySlug(slug)
  const project = await storage.getProject(branch.projectId)
  return project && branchAsProject(project, branch)
}
