import { Router } from "express"
import { canReadProject, makeProjectMembership, PROJECT_NOT_FOUND, requireProjectReadWithPolicy } from "../auth/authorize"
import type { AppDeps } from "../create-app"
import { pushedBranches, withBranchAccess } from "../serve/branch-address"

export function createBranchesRoutes(deps: AppDeps): Router {
  const router = Router()

  /**
   * The project's pushed branches, without the main one, which is the project
   * itself. For everyone who can open a branch, so not with only a public link.
   */
  router.get("/projects/:id/branches", async (req, res) => {
    const access = await requireProjectReadWithPolicy(deps, req, res, String(req.params.id))
    if (!access) return
    const { project, ctx, policy } = access
    if (!(await canReadProject(ctx, withBranchAccess(project), makeProjectMembership(deps.storage), policy))) {
      res.status(404).json({ ...PROJECT_NOT_FOUND })
      return
    }
    res.json({ branches: await pushedBranches(deps.storage, deps.github.buildQueue, project) })
  })

  return router
}
