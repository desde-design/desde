import { Router, type Request, type Response } from "express"
import type { AppDeps } from "../create-app"
import { resolveSyncUser } from "../auth/authorize"
import { branchHref } from "../serve/branch-link"
import { createVersionOrigin } from "../serve/version-origin"
import type { Project, User, WorkingVersion, WorkingVersionProblem } from "../storage/types"
import { liveRef } from "../working-versions/version-id"
import { maySync } from "../working-versions/service"

const PROBLEMS: readonly string[] = ["conflict", "paused", "needs-choice", "refused", "busy", "crashed"]
const MAX_FILES = 200
const CLONE = /^[A-Za-z0-9_-]{1,64}$/

function readBranch(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 250 ? value : null
}

function readProblem(value: unknown): WorkingVersionProblem | null | undefined {
  if (value === null) return null
  if (typeof value !== "object" || value === undefined) return undefined
  const { state, files, detail } = value as Record<string, unknown>
  if (typeof state !== "string" || !PROBLEMS.includes(state)) return undefined
  return {
    state: state as WorkingVersionProblem["state"],
    files: Array.isArray(files) ? files.filter((f): f is string => typeof f === "string").slice(0, MAX_FILES) : [],
    detail: typeof detail === "string" ? detail.slice(0, 300) : "",
  }
}

/** The only API a `sync` token can use. Everything here is about the caller's own work. */
export function createSyncRoutes(deps: AppDeps): Router {
  const router = Router()
  const { addressOf } = createVersionOrigin(deps)
  const syncer = async (req: Request, res: Response): Promise<User | null> => {
    const user = await resolveSyncUser(deps, req)
    if (!user) {
      res.status(401).json({ error: "Sign in again with /desde:connect" })
      return null
    }
    if (!maySync(user)) {
      res.status(403).json({ error: "Only editors and admins can sync" })
      return null
    }
    return user
  }
  const owned = async (req: Request, res: Response): Promise<{ user: User; version: WorkingVersion; project: Project } | null> => {
    const user = await syncer(req, res)
    if (!user) return null
    const found = await deps.workingVersions.own(user, String(req.params.id))
    if (!found) res.status(404).json({ error: "Working version not found" })
    return found && { user, ...found }
  }

  /**
   * Every project with a repo that the caller can open. The laptop looks for a
   * match itself, so the addresses of its other repos never leave it.
   */
  router.get("/sync/projects", async (req, res) => {
    const user = await syncer(req, res)
    if (!user) return
    const projects: { id: string; name: string; owner: string; repo: string }[] = []
    for (const { id } of await deps.storage.listProjects()) {
      const project = await deps.workingVersions.readableProject(user, id)
      if (project?.repoConfig) projects.push({ id, name: project.name, owner: project.repoConfig.owner, repo: project.repoConfig.name })
    }
    res.json({ projects })
  })

  router.post("/sync/versions", async (req, res) => {
    const user = await syncer(req, res)
    if (!user) return
    const { projectId, branch: rawBranch } = (req.body ?? {}) as Record<string, unknown>
    const branch = readBranch(rawBranch)
    if (typeof projectId !== "string" || branch === null) {
      res.status(400).json({ error: "projectId and branch are required" })
      return
    }
    const project = await deps.workingVersions.readableProject(user, projectId)
    if (!project?.repoConfig) {
      res.status(404).json({ error: "Project not found" })
      return
    }
    const version = await deps.workingVersions.findOrCreate(user, project, branch)
    res.status(200).json({ id: version.id, ref: liveRef(user.id, version.id) })
  })

  /** After a sync: this is the branch the checkout is on now. Answers who else is working on it, the branch's link, the project's name, and for a check the prototype's address. */
  router.put("/sync/versions/:id/checkout", async (req, res) => {
    const found = await owned(req, res)
    if (!found) return
    const { left = null, prototype } = (req.body ?? {}) as { left?: unknown; prototype?: unknown }
    if (left !== null && typeof left !== "string") {
      res.status(400).json({ error: "left must be null or a version" })
      return
    }
    res.json({
      others: await deps.workingVersions.checkedOut(found.user, found.version, found.project, left),
      link: branchHref(found.project.slug, found.version.branch),
      project: found.project.name,
      // Only when asked, because it can open a port.
      ...(prototype === true ? { prototype: await addressOf(req, found.version) } : {}),
    })
  })

  router.put("/sync/versions/:id/branch", async (req, res) => {
    const found = await owned(req, res)
    if (!found) return
    const branch = readBranch((req.body as { branch?: unknown } | undefined)?.branch)
    if (branch === null) {
      res.status(400).json({ error: "branch is required" })
      return
    }
    await deps.workingVersions.rename(found.version.id, branch)
    res.status(204).end()
  })

  /** After a sync: what is wrong in this clone of the repo, or null when nothing is. */
  router.put("/sync/versions/:id/problem", async (req, res) => {
    const found = await owned(req, res)
    if (!found) return
    const { clone, problem: rawProblem } = (req.body ?? {}) as Record<string, unknown>
    const problem = readProblem(rawProblem)
    if (problem === undefined || typeof clone !== "string" || !CLONE.test(clone)) {
      res.status(400).json({ error: "clone is required, and problem must be null or describe one" })
      return
    }
    await deps.workingVersions.report(found.version.id, clone, problem)
    res.status(204).end()
  })
  return router
}
