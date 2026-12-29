import type { Deployment, StorageAdapter } from "../shared/storage/types"

export type RetentionStorage = Pick<StorageAdapter, "listDeployments" | "getProject" | "listProjectBranches">

/**
 * Which of a project's deployments no longer keep what they built.
 *
 * The main branch keeps its newest `keepMain`, counting the one the project
 * opens. Uploads count as the main branch, because the project opens them too.
 * Any other branch keeps only its current build, and nothing once it was
 * deleted. A build somebody can open now is never in the answer.
 *
 * `has` leaves a deployment with nothing to keep out of the count.
 */
export async function supersededDeployments(
  storage: RetentionStorage,
  projectId: string,
  keepMain: number,
  has: (deployment: Deployment) => Promise<boolean> = async () => true,
): Promise<Deployment[]> {
  // Read before what is current. The other way around, a build that goes live
  // in between is listed as live and not yet known to be the current one.
  const listed = await storage.listDeployments(projectId)
  const [project, branches] = await Promise.all([storage.getProject(projectId), storage.listProjectBranches(projectId)])
  const current = new Set([project?.activeDeploymentId, ...branches.map((b) => b.activeDeploymentId)])

  const main: Deployment[] = []
  const superseded: Deployment[] = []
  for (const d of listed) {
    // A build in flight owns what it has made so far (codex round 54), and one
    // marked deployed but not yet activated is the same build one write later
    // (codex rounds 55 and 59). A stop in that gap is settled at the next boot.
    if (d.status === "building" || (d.status === "deployed" && d.activatedAt === null && !current.has(d.id))) continue
    if (!(await has(d))) continue
    if (d.branch === null || d.branch === project?.repoConfig?.branch) main.push(d)
    else if (!current.has(d.id)) superseded.push(d)
  }
  const others = main.filter((d) => !current.has(d.id))
  return [...others.slice(Math.max(0, keepMain - (main.length - others.length))), ...superseded]
}
