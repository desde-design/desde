import { randomUUID } from "node:crypto"
import { Router, type Request, type Response } from "express"
import type { AppDeps } from "../create-app"
import {
  branchOf,
  canReadProject,
  loadProjectReadPolicy,
  makeProjectMembership,
  PROJECT_NOT_FOUND,
  resolveReadContext,
} from "../auth/authorize"
import { clientKeyFor, createConcurrencyLimiter, MAX_CONCURRENT_STREAMS_PER_CLIENT } from "../rate-limit"
import { pushedLines, withBranchAccess } from "../serve/branch-address"
import { loopbackBindHostFor, type PrototypeOriginResponse } from "../serve/prototype-origin-resolve"
import { bridgeAssetRelPath } from "../serve/serve-router"
import { createRequestAddress } from "../serve/shell-origin"
import { createShown, versionsCanRun } from "../serve/shown"
import { shownKey } from "../serve/shown-key"
import { prototypeOriginFor } from "../serve/subdomain"
import type { Project, User, WorkingVersion } from "../storage/types"
import { versionLabel } from "../working-versions/version-id"
import { mintVersionKey } from "../working-versions/version-key"
import { webhooksReachable } from "../webhook-reachability"

const PING_MS = 25_000
const HISTORY = 100
/** How long a link to an unknown branch waits for GitHub. */
const LOOK_MS = 10_000
const notFetched = (error: unknown): void => console.error("[viewer] could not fetch from GitHub:", error)

export function createWorkingVersionRoutes(deps: AppDeps): Router {
  const router = Router()
  const { workingVersions: versions, runnerLauncher: launcher, config } = deps
  const addressFor = createRequestAddress(deps)
  const shown = createShown(deps)
  const slots = createConcurrencyLimiter({ max: MAX_CONCURRENT_STREAMS_PER_CLIENT })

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

  /** Why this project can't have working versions here, or null. */
  const reasonAgainst = (req: Request, project: Project): string | null => {
    if (!project.repoConfig) return "This project was uploaded, so it has no branches."
    return versionsCanRun(addressFor(req))
      ? null
      : "Unpushed work needs an address of its own, and every prototype on this server shares one."
  }

  /** The main branch, and the others this person can open. None with only a public link (X40). */
  const pushed = async (user: User | null, project: Project) => {
    const mayOpenBranches = await canReadProject(
      { user, isAdmin: false },
      withBranchAccess(project),
      makeProjectMembership(deps.storage),
      await loadProjectReadPolicy(deps.storage),
    )
    return pushedLines(deps.storage, deps.github.buildQueue, project, mayOpenBranches)
  }

  /** The same answer a build gives, so the review page needs no second way to show one. */
  const originOf = async (req: Request, version: WorkingVersion): Promise<PrototypeOriginResponse> => {
    const at = addressFor(req)
    const common = { deploymentId: version.id, serve: "server" as const, process: launcher.status(version.id) }
    if (at.mode === "subdomain" && at.serveDomain) {
      const origin = prototypeOriginFor(versionLabel(version.id), at.serveDomain, config.publicUrl)
      return { ...common, mode: "subdomain", origin, capabilityRequired: true }
    }
    if (at.mode !== "loopback" || at.prototypeHost === null) return { ...common, mode: "fallback", origin: null, capabilityRequired: true }
    const listener = await deps.prototypeListeners.ensure(
      { id: version.id, slug: versionLabel(version.id), projectId: version.projectId, serve: "server" },
      { bindHost: loopbackBindHostFor(at.prototypeHost), shellOrigin: at.shellOrigin },
    )
    return {
      ...common,
      mode: "loopback",
      origin: listener.origin,
      capabilityRequired: false,
      range: config.loopbackPortRange,
      bridgeAssetPath: `/${bridgeAssetRelPath(deps.bridgeVersion ?? "dev")}`,
    }
  }

  /** An open page keeps looking for pushes that GitHub can't tell this server about, at most once a minute. */
  const lookForPushes = (projectId: string): void => {
    if (webhooksReachable(config.publicUrl)) return
    void deps.storage.getProject(projectId).then((project) => project && versions.refresh(project)).catch(notFetched)
  }

  /** Sends `event` now and after every change, until the page closes or access ends. */
  const stream = async (
    req: Request,
    res: Response,
    projectId: string,
    event: string,
    body: () => Promise<unknown | null>,
    /** Called once the page is connected. What it returns is called when the page closes. */
    connected: () => () => void = () => () => undefined,
    /** What the browser sends back when it connects again. */
    mark: () => string | null = () => null,
  ): Promise<void> => {
    // The page may have closed already, and then no "close" comes any more.
    if (res.destroyed) return
    const release = slots.acquire(clientKeyFor(req))
    if (!release) {
      res.setHeader("Retry-After", "5")
      res.status(429).json({ error: "Too many open connections from this client" })
      return
    }
    res.status(200).setHeader("Content-Type", "text/event-stream")
    res.flushHeaders()
    let last = ""
    let queue = Promise.resolve()
    const send = (buildsChanged = false): void => {
      queue = queue
        .then(async () => {
          const value = await body()
          // The server is stopping its prototypes to stop itself. That is no news about them.
          if (deps.stopping.aborted) return
          if (value === null) return void res.end()
          if (buildsChanged && !res.writableEnded) res.write("event: builds\ndata: null\n\n")
          const next = JSON.stringify(value)
          const id = mark()
          if (next !== last && !res.writableEnded) {
            res.write(`event: ${event}\n${id === null ? "" : `id: ${id}\n`}data: ${next}\n\n`)
          }
          last = next
        })
        .catch((error: unknown) => {
          console.error("[viewer] working version stream:", error)
          res.end()
        })
    }
    const stop = versions.subscribe(projectId, () => send())
    const stopBuilds = deps.buildChangeBus?.subscribeBuilds(projectId, () => send(true))
    const closed = connected()
    // Asking again also notices when the person lost access.
    const ping = setInterval(() => {
      res.write(": ping\n\n")
      lookForPushes(projectId)
      send()
    }, PING_MS)
    res.on("close", () => {
      clearInterval(ping)
      stop()
      stopBuilds?.()
      closed()
      release()
    })
    send()
  }

  router.get("/projects/:id/working-versions/stream", async (req, res) => {
    const user = await person(req, res)
    if (!user) return
    const projectId = String(req.params.id)
    const project = await versions.readableProject(user, projectId)
    if (!project) {
      res.status(404).json({ error: "Project not found" })
      return
    }
    void versions.refresh(project).catch(notFetched)
    await stream(req, res, projectId, "versions", async () => {
      const now = await deps.storage.getUser(user.id)
      const current = await versions.readableProject(now, projectId)
      return current
        ? {
            versions: await versions.list(projectId, user.id),
            unavailable: reasonAgainst(req, current),
            ...(await pushed(now, current)),
          }
        : null
    })
  })

  /**
   * What a project's link shows this person, and with `?branch=` a branch's link.
   * A branch they can't know about gets the same answer as one that isn't there.
   */
  router.get("/projects/:id/shown", async (req, res) => {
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
  })

  /**
   * A person's own last changes on a branch, and on the main one without
   * `?branch=`. Everyone else, also an admin, gets the same answer as somebody
   * who never changed anything there.
   */
  router.get("/projects/:id/history", async (req, res) => {
    const ctx = await resolveReadContext(deps, req)
    const user = "error" in ctx ? null : ctx.user
    const found = await versions.history(user, String(req.params.id), branchOf(req), HISTORY)
    res.json({
      versionId: found?.versionId ?? null,
      entries: (found?.entries ?? []).map(
        ({ id, commitSha, kind, createdAt, files, said, isStopped }) => ({ id, commitSha, kind, createdAt, files, said, isStopped }),
      ),
    })
  })

  router.get("/working-versions/:versionId", async (req, res) => {
    const found = await opened(req, res)
    if (!found) return
    const secret = config.sessionSecret
    res.json({
      version: await versions.view(found.version),
      projectId: found.project.id,
      origin: await originOf(req, found.version),
      key: secret ? mintVersionKey({ secret, versionId: found.version.id, userId: found.user.id }) : null,
    })
  })

  /** The lines one entry of the history changed. `opened` lets only the owner in, also not an admin. */
  router.get("/working-versions/:versionId/history/:entryId", async (req, res) => {
    const found = await opened(req, res)
    if (!found) return
    const lines = await versions.changedLines(found.version, String(req.params.entryId))
    if (lines) res.json(lines)
    else res.status(404).json({ error: "This change is not in the history" })
  })

  router.get("/working-versions/:versionId/stream", async (req, res) => {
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
  })

  router.get("/working-versions/:versionId/log", async (req, res) => {
    const found = await opened(req, res)
    if (!found) return
    res.json({ log: launcher.log(found.version.id) })
  })
  return router
}
