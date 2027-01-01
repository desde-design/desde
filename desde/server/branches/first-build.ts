import {
  type AuthorityContext,
  lacksWriteScope,
  requireReadableProject,
  resolveReadContext,
  WRITE_SCOPE_REQUIRED,
} from "../auth"
import { sameRepo } from "../builds"
import type { AppDeps } from "../create-app"
import { createRequestAddress, writeOriginAllowed } from "../serve"
import type { Handler } from "../shared/handler"
import type { Project } from "../shared/storage/types"
import { newestBuildState } from "./pushed"
import type { BuiltBy } from "./shown-key"

/**
 * The one rule about who starts a branch's first build: everybody who is signed
 * in and can open the project, whatever their role, by opening the branch.
 *
 * The main branch is built as soon as the repo is connected, so opening it never
 * has to. The caller has checked that this person can open the project.
 */
export function builtBy(
  { user, isAdmin }: Pick<AuthorityContext, "user" | "isAdmin">,
  { github }: Pick<AppDeps, "github">,
  project: Project,
  branch: string | undefined,
): BuiltBy {
  const main = project.repoConfig?.branch
  if (!github.buildQueue || main === undefined || branch === undefined || branch === main) return "push"
  return user === null && !isAdmin ? "sign-in" : "opening"
}

export function createFirstBuildHandlers(deps: AppDeps) {
  const addressFor = createRequestAddress(deps)

  /**
   * The page of a branch without a build asks for this when somebody opens it.
   * Reading never builds, so a preload or a crawler doesn't.
   */
  const start: Handler<"id" | "branch"> = async (req, res) => {
    // A prototype can be on the same site as Desde. Then the browser sends its requests with the reader's cookie.
    const from = { secFetchSite: req.get("sec-fetch-site"), origin: req.get("origin") }
    if (!writeOriginAllowed(from, addressFor(req).shellOrigin)) {
      res.status(403).json({ error: "Only a page of this server may do this" })
      return
    }
    const ctx = await resolveReadContext(deps, req)
    if ("error" in ctx) {
      res.status(401).json({ error: ctx.error })
      return
    }
    if (lacksWriteScope(ctx)) {
      res.status(403).json({ error: WRITE_SCOPE_REQUIRED })
      return
    }
    const { id: projectId, branch } = req.params
    const project = await requireReadableProject(deps, res, ctx, projectId, branch)
    if (!project) return
    const by = builtBy(ctx, deps, project, branch)
    if (by === "sign-in") {
      res.status(403).json({ error: "Sign in to build this branch" })
      return
    }
    // Before the next await: connecting GitHub replaces the queue.
    const queue = deps.github.buildQueue
    if (by === "push" || !queue) {
      res.status(409).json({ error: "The next push builds this branch" })
      return
    }
    await queue.startFirst(projectId, {
      branch,
      commitSha: null,
      startedByUserId: ctx.user?.id ?? null,
      stillWanted: (now) => sameRepo(now, project.repoConfig),
    })
    const newest = (await deps.storage.listBuilds(projectId)).find((build) => build.branch === branch)
    const state = newestBuildState(newest, queue.isWaiting(projectId, branch))
    if (state === "none") {
      res.status(500).json({ error: "Could not start the build" })
      return
    }
    res.status(202).json({ state })
  }

  return { start }
}
