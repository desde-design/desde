import { Router, type Request, type Response } from "express"
import type { AppDeps } from "../create-app"
import { resolveSyncUser } from "../auth/authorize"
import type { Project, User, WorkingVersion, WorkingVersionProblem } from "../storage/types"
import { liveRef } from "../working-versions/version-id"
import { BranchTakenError, maySync } from "../working-versions/service"

const PROBLEMS: readonly string[] = ["conflict", "paused", "needs-choice", "refused", "busy", "crashed"]
const MAX_FILES = 200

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
  /** Runs `work`. When somebody else has the branch, answers who, and since when. */
  const unlessTaken = async (res: Response, work: () => Promise<void>): Promise<void> => {
    try {
      await work()
    } catch (error) {
      if (!(error instanceof BranchTakenError)) throw error
      res.status(409).json({ error: error.message, takenBy: error.takenBy })
    }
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
    await unlessTaken(res, async () => {
      const version = await deps.workingVersions.findOrCreate(user, project, branch)
      res.status(200).json({ id: version.id, ref: liveRef(user.id, version.id) })
    })
  })

  /** May the caller sync this version now? The laptop asks before each sync, and does nothing when the answer is no. */
  router.get("/sync/versions/:id", async (req, res) => {
    const found = await owned(req, res)
    if (!found) return
    await unlessTaken(res, async () => {
      await deps.workingVersions.assertFree(found.user, found.version, found.project)
      res.status(204).end()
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
    await unlessTaken(res, async () => {
      await deps.workingVersions.rename(found.user, found.version, found.project, branch)
      res.status(204).end()
    })
  })

  router.put("/sync/versions/:id/problem", async (req, res) => {
    const found = await owned(req, res)
    if (!found) return
    const problem = readProblem((req.body as { problem?: unknown } | undefined)?.problem)
    if (problem === undefined) {
      res.status(400).json({ error: "problem must be null or describe one" })
      return
    }
    await deps.workingVersions.report(found.version.id, problem)
    res.status(204).end()
  })
  return router
}
