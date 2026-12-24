import { canReadProject, loadProjectReadPolicy, makeProjectMembership } from "../auth/authorize"
import type { AppDeps } from "../create-app"
import { projectAtBranch, withBranchAccess } from "./branch-address"
import type { resolveOrigins } from "./prototype-origin-resolve"

/** Why there is no build to show yet. `none`: nothing was pushed since the project was connected. */
export type FirstBuildState = "waiting" | "building" | "failed" | "none"

/** What a project's or a branch's link shows one person. */
export type Shown =
  /** Their own unpushed work. */
  | { kind: "version"; id: string }
  /** The last build, served under `slug`. */
  | { kind: "build"; slug: string; deploymentId: string }
  | { kind: "first-build"; state: FirstBuildState }
  /** Only their own unpushed work, on a server that serves every prototype from one address. */
  | { kind: "no-address" }

/** `Shown` as one word. An open page whose word changes asks for its new content. */
export function shownKey(shown: Shown | null): string {
  if (shown === null) return "none"
  return shown.kind === "first-build" ? `first-build:${shown.state}` : shown.kind
}

/** Working versions need an address of their own, because they answer from `/`. */
export const versionsCanRun = ({ mode }: Pick<ReturnType<typeof resolveOrigins>, "mode">): boolean =>
  mode === "subdomain" || mode === "loopback"

export interface ShownQuestion {
  ctx: Parameters<typeof canReadProject>[0]
  projectId: string
  /** Left out for the project's own link, which always shows the last push of the main branch. */
  branch?: string
  canRun: boolean
}

/**
 * Answers `null` for "not found": the project or the branch isn't there, or
 * this person can't know about it. Nothing here says which, also not for an admin.
 */
export function createShown(
  deps: Pick<AppDeps, "storage" | "github" | "workingVersions">,
): (question: ShownQuestion) => Promise<Shown | null> {
  const { storage } = deps

  return async ({ ctx, projectId, branch, canRun }) => {
    const project = await storage.getProject(projectId)
    if (!project) return null
    const main = project.repoConfig?.branch
    if (branch !== undefined && main === undefined) return null
    const own = branch === undefined || branch === main
    const readable = await canReadProject(
      ctx,
      own ? project : withBranchAccess(project),
      makeProjectMembership(storage),
      await loadProjectReadPolicy(storage),
    )
    if (!readable) return null

    const pushed = own ? project : await projectAtBranch(storage, project, branch)
    const builds = await storage.listDeployments(project.id)
    const state = ((): FirstBuildState => {
      const latest = builds.find((d) => (own ? d.branch === null || d.branch === main : d.branch === branch))
      if (latest?.status === "building") return "building"
      if (main !== undefined && deps.github.buildQueue?.isWaiting(project.id, branch ?? main)) return "waiting"
      return latest?.status === "failed" ? "failed" : "none"
    })()
    const last = pushed?.activeDeploymentId ?? null

    if (branch !== undefined && ctx.user) {
      const version = await deps.workingVersions.toShow(ctx.user, project, branch, {
        built: last === null ? null : { commit: builds.find((d) => d.id === last)?.commitSha ?? null },
        state,
      })
      if (version && canRun) return { kind: "version", id: version.id }
      if (version && !pushed) return { kind: "no-address" }
    }
    if (!pushed) return null
    return last === null ? { kind: "first-build", state } : { kind: "build", slug: pushed.slug, deploymentId: last }
  }
}
