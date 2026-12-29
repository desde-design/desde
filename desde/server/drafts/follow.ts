import type { Request, Response } from "express"
import type { AppDeps } from "../create-app"
import {
  clientKeyFor,
  createConcurrencyLimiter,
  MAX_CONCURRENT_STREAMS_PER_CLIENT,
} from "../shared/rate-limit"
import { webhooksReachable } from "../shared/github/webhook-reachability"

const PING_MS = 25_000
const notFetched = (error: unknown): void => console.error("[viewer] could not fetch from GitHub:", error)

/** Keeps a page connected to what changes in a project's drafts and builds. */
export function createFollow(deps: AppDeps) {
  const { workingVersions: versions, config } = deps
  const slots = createConcurrencyLimiter({ max: MAX_CONCURRENT_STREAMS_PER_CLIENT })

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

  return { stream }
}

export type Follow = ReturnType<typeof createFollow>
