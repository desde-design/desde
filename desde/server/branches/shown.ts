import { canReadProject, loadProjectReadPolicy, makeProjectMembership } from "../auth"
import type { AppDeps } from "../create-app"
import { builtBy } from "./first-build"
import { newestBuildState, projectAtBranch } from "./pushed"
import type { resolveOrigins } from "../serve"
import type { FirstBuildState, Shown } from "./shown-key"

/** Drafts need an address of their own, because they answer from `/`. */
export const draftsCanRun = ({ mode }: Pick<ReturnType<typeof resolveOrigins>, "mode">): boolean =>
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
  deps: Pick<AppDeps, "storage" | "github" | "drafts">,
): (question: ShownQuestion) => Promise<Shown | null> {
  const { storage } = deps

  return async ({ ctx, projectId, branch, canRun }) => {
    const project = await storage.getProject(projectId)
    if (!project) return null
    const main = project.repoConfig?.branch
    if (branch !== undefined && main === undefined) return null
    const own = branch === undefined || branch === main
    if (!(await canReadProject(ctx, project, makeProjectMembership(storage), await loadProjectReadPolicy(storage)))) return null

    const pushed = own ? project : await projectAtBranch(storage, project, branch)
    const builds = await storage.listBuilds(project.id)
    const newest = newestBuildState(
      builds.find((d) => (own ? d.branch === null || d.branch === main : d.branch === branch)),
      main !== undefined && deps.github.buildQueue?.isWaiting(project.id, branch ?? main) === true,
    )
    const state: FirstBuildState = newest === "built" ? "none" : newest
    const last = pushed?.activeBuildId ?? null

    if (branch !== undefined && ctx.user) {
      const version = await deps.drafts.toShow(ctx.user, project, branch, {
        built: last === null ? null : { commit: builds.find((d) => d.id === last)?.commitSha ?? null },
        state,
      })
      if (version && canRun) return { kind: "draft", id: version.id }
      if (version && !pushed) return { kind: "no-address" }
    }
    if (!pushed) return null
    if (last !== null) return { kind: "build", slug: pushed.slug, buildId: last }
    if (state !== "none") return { kind: "first-build", state }
    return { kind: "first-build", state, builtBy: builtBy(ctx, deps, project, branch) }
  }
}
