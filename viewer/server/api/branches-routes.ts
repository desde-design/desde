import { Router } from "express"
import { requireProjectReadWithPolicy } from "../auth/authorize"
import type { AppDeps } from "../create-app"
import { pushedBranches } from "../serve/branch-address"

export function createBranchesRoutes(deps: AppDeps): Router {
  const router = Router()

  /**
   * The project's pushed branches, without the main one, which is the project
   * itself. For everyone who can open the project, also with a public link.
   */
  router.get("/projects/:id/branches", async (req, res) => {
    const access = await requireProjectReadWithPolicy(deps, req, res, String(req.params.id))
    if (!access) return
    res.json({ branches: await pushedBranches(deps.storage, deps.github.buildQueue, access.project) })
  })

  return router
}
