import { Router, type Request, type Response } from "express"
import type { AppDeps } from "../create-app"
import { resolveReadContext } from "../auth/authorize"
import { effectiveServeDomain } from "../config"
import { clientKeyFor, createConcurrencyLimiter, MAX_CONCURRENT_STREAMS_PER_CLIENT } from "../rate-limit"
import { buildHostAllowlist, isAllowedHost } from "../serve/host-allowlist"
import {
  loopbackBindHostFor,
  resolveOrigins,
  type PrototypeOriginResponse,
} from "../serve/prototype-origin-resolve"
import { bridgeAssetRelPath } from "../serve/serve-router"
import { prototypeOriginFor } from "../serve/subdomain"
import type { Project, User, WorkingVersion } from "../storage/types"
import { versionLabel } from "../working-versions/version-id"
import { mintVersionKey } from "../working-versions/version-key"
import { acceptableShellOrigins, readStatedShellOrigin } from "./prototype-origin-routes"

const PING_MS = 25_000
const HISTORY = 100

export function createWorkingVersionRoutes(deps: AppDeps): Router {
  const router = Router()
  const { workingVersions: versions, runnerLauncher: launcher, config } = deps
  const allowlist = buildHostAllowlist(config, { allowAnyLoopbackPort: deps.allowAnyLoopbackPort })
  const shellOrigins = acceptableShellOrigins(config)
  const slots = createConcurrencyLimiter({ max: MAX_CONCURRENT_STREAMS_PER_CLIENT })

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

  const addressFor = (req: Request) => {
    // The project page asks from inside, as 127.0.0.1. It states the address the
    // person opened, and only this server's own addresses are accepted.
    const stated = readStatedShellOrigin(req, shellOrigins)
    const host = stated.ok && stated.origin !== null ? new URL(stated.origin).host : req.headers.host
    return resolveOrigins({
      requestHost: host,
      hostAllowed: isAllowedHost(allowlist, host, effectiveServeDomain(config)),
      hostIsPrototype: false,
      publicUrl: config.publicUrl,
      serveDomain: config.serveDomain,
      localServeDomain: config.localServeDomain,
      loopbackAvailable: config.loopbackAvailable,
      prototypeOrigin: config.prototypeOrigin,
      loopbackBindAllInterfaces: config.loopbackBindAllInterfaces,
    })
  }

  /** Why this project can't have working versions here, or null. */
  const reasonAgainst = (req: Request, project: Project): string | null => {
    if (!project.repoConfig) return "Uploaded projects have no repo, so they have no working versions."
    const { mode } = addressFor(req)
    return mode === "subdomain" || mode === "loopback"
      ? null
      : "Desde serves every prototype from one address here, so it can't show working versions."
  }

  /** The same answer a deployed prototype gives, so the review page needs no second way to show one. */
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

  /** Sends `event` now and after every change, until the page closes or access ends. */
  const stream = async (
    req: Request,
    res: Response,
    projectId: string,
    event: string,
    body: () => Promise<unknown | null>,
    /** Called once the page is connected. What it returns is called when the page closes. */
    connected: () => () => void = () => () => undefined,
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
    const send = (): void => {
      queue = queue
        .then(async () => {
          const value = await body()
          if (value === null) return void res.end()
          const next = JSON.stringify(value)
          if (next !== last && !res.writableEnded) res.write(`event: ${event}\ndata: ${next}\n\n`)
          last = next
        })
        .catch((error: unknown) => {
          console.error("[viewer] working version stream:", error)
          res.end()
        })
    }
    const stop = versions.subscribe(projectId, send)
    const closed = connected()
    // Asking again also notices when the person lost access.
    const ping = setInterval(() => {
      res.write(": ping\n\n")
      send()
    }, PING_MS)
    res.on("close", () => {
      clearInterval(ping)
      stop()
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
    void versions.refresh(project).catch((error: unknown) => console.error("[viewer] could not fetch from GitHub:", error))
    await stream(req, res, projectId, "versions", async () => {
      const now = await deps.storage.getUser(user.id)
      return (await versions.readableProject(now, projectId))
        ? { versions: await versions.list(projectId, user.id), unavailable: reasonAgainst(req, project) }
        : null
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
      history: (await deps.storage.listWorkingVersionEntries(found.version.id, HISTORY)).map(
        ({ commitSha, kind, createdAt, files }) => ({ commitSha, kind, createdAt, files }),
      ),
    })
  })

  router.get("/working-versions/:versionId/stream", async (req, res) => {
    const found = await opened(req, res)
    if (!found) return
    const body = async () => {
      const now = await versions.readable(await deps.storage.getUser(found.user.id), found.version.id)
      return now ? { ...(await originOf(req, now.version)), version: await versions.view(now.version) } : null
    }
    await stream(req, res, found.project.id, "origin", body, () => versions.pageOpened(found.version, found.project))
  })

  router.get("/working-versions/:versionId/log", async (req, res) => {
    const found = await opened(req, res)
    if (!found) return
    res.json({ log: launcher.log(found.version.id) })
  })
  return router
}
