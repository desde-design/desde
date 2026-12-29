import type { Request } from "express"
import {
  branchOf,
  PROJECT_NOT_FOUND,
  requireProjectReadWithPolicy,
  resolveReadContext,
} from "../auth/authorize"
import type { AppDeps } from "../create-app"
import type { Follow } from "../drafts/follow"
import { createRequestAddress } from "../serve/shell-origin"
import type { Handler } from "../shared/handler"
import type { Project, User } from "../shared/storage/types"
import { pushedBranches, pushedLines } from "./pushed"
import { createShown, versionsCanRun } from "./shown"

/** How long a link to an unknown branch waits for GitHub. */
const LOOK_MS = 10_000
const notFetched = (error: unknown): void => console.error("[viewer] could not fetch from GitHub:", error)

export function createBranchesHandlers(deps: AppDeps, { stream }: Follow) {
  const { workingVersions: versions } = deps
  const addressFor = createRequestAddress(deps)
  const shown = createShown(deps)

  /**
   * The project's pushed branches, without the main one, which is the project
   * itself. For everyone who can open the project, also with a public link.
   */
  const list: Handler<"id"> = async (req, res) => {
    const access = await requireProjectReadWithPolicy(deps, req, res, String(req.params.id))
    if (!access) return
    res.json({ branches: await pushedBranches(deps.storage, deps.github.buildQueue, access.project) })
  }

  /** Why this person can't have working versions of this project here, or null. Somebody without an account has none anywhere. */
  const reasonAgainst = (req: Request, project: Project, user: User | null): string | null => {
    if (!project.repoConfig) return "This project was uploaded, so it has no branches."
    return user === null || versionsCanRun(addressFor(req))
      ? null
      : "Unpushed work needs an address of its own, and every prototype on this server shares one."
  }

  /** Everything in the branch menu: the pushed branches, and this person's own unpushed work. */
  const liveList: Handler<"id"> = async (req, res) => {
    const ctx = await resolveReadContext(deps, req)
    if ("error" in ctx) {
      res.status(401).json({ error: ctx.error })
      return
    }
    const { user } = ctx
    const projectId = String(req.params.id)
    const project = await versions.readableProject(user, projectId)
    if (!project) {
      res.status(404).json({ error: "Project not found" })
      return
    }
    void versions.refresh(project).catch(notFetched)
    await stream(req, res, projectId, "versions", async () => {
      const found = user && (await deps.storage.getUser(user.id))
      const now = found?.status === "active" ? found : null
      const current = await versions.readableProject(now, projectId)
      return current
        ? {
            versions: now ? await versions.list(projectId, now.id) : [],
            unavailable: reasonAgainst(req, current, now),
            ...(await pushedLines(deps.storage, deps.github.buildQueue, current)),
          }
        : null
    })
  }

  /**
   * What a project's link shows this person, and with `?branch=` a branch's link.
   * A branch they can't know about gets the same answer as one that isn't there.
   */
  const whatIsShown: Handler<"id"> = async (req, res) => {
    const ctx = await resolveReadContext(deps, req)
    if ("error" in ctx) {
      res.status(401).json({ error: ctx.error })
      return
    }
    const projectId = String(req.params.id)
    const ask = () => shown({ ctx, projectId, branch: branchOf(req), canRun: versionsCanRun(addressFor(req)) })
    let what = await ask()
    const project = what === null ? await versions.readableProject(ctx.user, projectId) : null
    if (project) {
      // It may have been pushed a moment ago.
      const waited = new Promise((done) => setTimeout(done, LOOK_MS).unref())
      await Promise.race([versions.refresh(project).catch(notFetched), waited])
      what = await ask()
    }
    if (what === null) res.status(404).json({ ...PROJECT_NOT_FOUND })
    else res.json(what)
  }

  return { list, liveList, whatIsShown }
}
