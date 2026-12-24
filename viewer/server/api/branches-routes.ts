import { Router } from "express"
import { canReadProject, makeProjectMembership, PROJECT_NOT_FOUND, requireProjectReadWithPolicy } from "../auth/authorize"
import type { AppDeps } from "../create-app"
import { branchAsProject, withBranchAccess } from "../serve/branch-address"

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
    const branches = (await deps.storage.listProjectBranches(project.id)).filter(
      ({ branch }) => branch !== project.repoConfig?.branch,
    )
    const listed = await deps.storage.listDeployments(project.id)
    res.json({
      branches: branches.flatMap((row) => {
        const latest = listed.find((d) => d.branch === row.branch)
        // A branch that was there before the project was connected, and not pushed to since.
        if (!latest) return []
        const { slug, activeDeploymentId } = branchAsProject(project, row)
        const { id, status, createdAt, commitSha, commitMessage } = latest
        return [{ branch: row.branch, slug, activeDeploymentId, latest: { id, status, createdAt, commitSha, commitMessage } }]
      }),
    })
  })

  return router
}
