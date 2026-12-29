import { randomUUID } from "node:crypto"
import type { Request, Response } from "express"
import type { Handler } from "../shared/handler"
import type { AppDeps } from "../create-app"
import { resolveReadContext } from "../auth/authorize"
import { createShown } from "../branches/shown"
import { shownKey } from "../branches/shown-key"
import { createVersionOrigin } from "../serve/version-origin"
import type { User } from "../shared/storage/types"
import { mintVersionKey } from "./version-key"
import type { Follow } from "./follow"

export function createDraftHandlers(deps: AppDeps, { stream }: Follow) {
  const { workingVersions: versions, runnerLauncher: launcher, config } = deps
  const { originOf } = createVersionOrigin(deps)
  const shown = createShown(deps)

  /**
   * Goes with every message to a version's open page. The browser sends the last
   * one back when it connects again, also to a server that has restarted.
   */
  const run = randomUUID()
  const markOf = (versionId: string): string => {
    const paused = launcher.status(versionId).state === "stopped" && !launcher.waitingForMemory(versionId)
    return `${run} ${paused ? "paused" : "open"}`
  }
  /**
   * The page was open before this server started, and its version wasn't paused
   * then. A version that this server paused itself stays paused.
   */
  const lostItsServer = (req: Request): boolean => {
    const [before, state] = (req.get("last-event-id") ?? "").split(" ")
    return state === "open" && before !== run
  }

  const person = async (req: Request, res: Response): Promise<User | null> => {
    const ctx = await resolveReadContext(deps, req)
    if (!("error" in ctx) && ctx.user) return ctx.user
    res.status(404).json({ error: "Working version not found" })
    return null
  }
  const opened = async (req: Request, res: Response) => {
    const user = await person(req, res)
    if (!user) return null
    const found = await versions.readable(user, String(req.params.versionId))
    if (!found) res.status(404).json({ error: "Working version not found" })
    return found ? { ...found, user } : null
  }

  const open: Handler<"versionId"> = async (req, res) => {
    const found = await opened(req, res)
    if (!found) return
    const secret = config.sessionSecret
    res.json({
      version: await versions.view(found.version),
      projectId: found.project.id,
      origin: await originOf(req, found.version),
      key: secret ? mintVersionKey({ secret, versionId: found.version.id, userId: found.user.id }) : null,
    })
  }

  /** The lines one entry of the history changed. `opened` lets only the owner in, also not an admin. */
  const changedLines: Handler<"versionId" | "entryId"> = async (req, res) => {
    const found = await opened(req, res)
    if (!found) return
    const lines = await versions.changedLines(found.version, String(req.params.entryId))
    if (lines) res.json(lines)
    else res.status(404).json({ error: "This change is not in the history" })
  }

  const live: Handler<"versionId"> = async (req, res) => {
    const found = await opened(req, res)
    if (!found) return
    const body = async () => {
      const now = await versions.readable(await deps.storage.getUser(found.user.id), found.version.id)
      if (!now) return null
      // The page goes to the last build by itself once this says so.
      const ctx = { user: await deps.storage.getUser(found.user.id), isAdmin: false }
      const what = await shown({ ctx, projectId: now.project.id, branch: now.version.branch, canRun: true })
      return {
        ...(await originOf(req, now.version)),
        version: await versions.view(now.version),
        shown: shownKey(what),
        laptop: await versions.laptop(ctx.user, now.project.id, now.version.branch),
        history: await versions.historyMark(ctx.user, now.project.id, now.version.branch),
      }
    }
    const { version, project } = found
    const connected = () => versions.pageOpened(version, project, lostItsServer(req))
    await stream(req, res, project.id, "origin", body, connected, () => markOf(version.id))
  }

  const log: Handler<"versionId"> = async (req, res) => {
    const found = await opened(req, res)
    if (!found) return
    res.json({ log: launcher.log(found.version.id) })
  }

  return { open, live, log, changedLines }
}
