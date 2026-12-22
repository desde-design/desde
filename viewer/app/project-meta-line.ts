import { formatRelativeTimeShort } from "@/lib/relative-time"

/** What the project list says about a project's deployments. */
export interface ProjectDeploymentState {
  /**
   * Absent on an older server that predates the field; `null` when there is
   * genuinely no active deployment. Both render as "never deployed", so the
   * distinction does not reach the screen — but keep them distinct in the
   * type, because "the server didn't say" and "there isn't one" are not the
   * same claim and a future card may want to tell them apart.
   */
  activeDeployment?: {
    status: "building" | "deployed" | "failed"
    /** When the build STARTED. No completion time is stored. */
    createdAt: string
  } | null
  /** Set only for a caller who can manage the project. Absent for everyone else. */
  latestFailure?: { deploymentId: string; liveVersionCreatedAt: string | null } | null
}

/**
 * The uppercase meta strip under each card — the Viewer's answer to the
 * Editor launcher's "Opened 3 days ago".
 *
 * It says ONE thing: what happened to the last build, and when. It used to
 * lead with the project's visibility ("MEMBERS · DEPLOYED 3H AGO") and the
 * card body carried two more status lines above it — a public-link warning
 * and "Last build failed". Mo cut all of it on 2026-08-19: the failure was
 * being said twice on the same card, and visibility is not what someone
 * scanning a grid of projects is looking for.
 *
 * "Deployed" reports the build's START time, because that is the only
 * timestamp `Deployment` stores. For a finished build the difference is the
 * build duration and nobody will notice; for a `building` row it would be
 * actively misleading, which is why that case says "Building now" and gives
 * no time at all.
 *
 * `formatRelativeTimeShort` rather than the long form, measured: at four
 * columns this strip is 215px, and `Build failed 40 minutes ago` rendered
 * 237px there.
 *
 * A failed latest deployment comes first (MOD-122). The version that is live
 * did deploy, but its date reads as "all is well" to the one person who can
 * do something about the newer one. Only managers are sent `latestFailure`,
 * so everyone else still reads the live version's date.
 */
export function projectMetaLine(project: ProjectDeploymentState): string {
  if (project.latestFailure) {
    return project.latestFailure.liveVersionCreatedAt ? "Latest deployment failed" : "First deployment failed"
  }
  const deployment = project.activeDeployment
  if (!deployment) return "Never deployed"
  if (deployment.status === "building") return "Building now"
  const when = formatRelativeTimeShort(deployment.createdAt)
  const verb = deployment.status === "failed" ? "Failed" : "Deployed"
  return when ? `${verb} ${when}` : verb
}
