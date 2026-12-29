import type { Request, RequestHandler, Response } from "express"
import type { EventEmitter } from "node:events"
import type { IncomingMessage, Server } from "node:http"
import type { Duplex } from "node:stream"
import { isSecurePublicUrl } from "../auth/state-cookie"
import { readCookie } from "../auth/session-cookie"
import { effectiveServeDomain, type ViewerConfig } from "../config"
import { memoryWaitPage } from "../serve/memory-wait"
import { PrototypeProcessError } from "../serve/prototype-processes"
import { CAPABILITY_SEGMENT, capabilityCookieName } from "../serve/prototype-capability-path"
import { answerReady, isAsking, sendPrototypePage, type PrototypePage } from "../serve/prototype-page"
import { proxyToProcess } from "../serve/proxy-to-process"
import { bridgeAssetRelPath, childPathFor } from "../serve/serve-router"
import { resolveIsolatedOriginServerCsp, slugFromHost } from "../serve/subdomain"
import { refuseUpgrade, sameOrigin, tunnelUpgrade } from "../serve/ws-tunnel"
import type { StorageAdapter } from "../shared/storage/types"
import type { RunnerLauncher } from "./runner-launcher"
import type { WorkingVersions } from "./service"
import { unsupportedReason } from "./unsupported"
import { versionIdFromLabel } from "./version-id"
import { readVersionKey } from "./version-key"

export interface WorkingVersionServeDeps {
  config: ViewerConfig
  storage: Pick<StorageAdapter, "getUser">
  versions: WorkingVersions
  launcher: RunnerLauncher
  bridgeScript: string
  bridgeVersion: string
  resolveShellOrigin: (req: Request) => string
}

export function versionIdFromHost(host: string | undefined, serveDomain: string | null): string | null {
  const label = slugFromHost(host, serveDomain)?.slug
  return label === undefined ? null : versionIdFromLabel(label)
}

function pageKey(req: IncomingMessage, secure: boolean): { key: string | null; fromAddress: boolean } {
  const inAddress = new URL(req.url ?? "/", "http://page.invalid").searchParams.get(CAPABILITY_SEGMENT)
  if (inAddress !== null) return { key: inAddress, fromAddress: true }
  return { key: readCookie(req.headers.cookie, capabilityCookieName(secure)), fromAddress: false }
}

/** The access check for a page load and for a live-reload connection. It is the same one. */
async function openAs(deps: WorkingVersionServeDeps, req: IncomingMessage, versionId: string) {
  const secret = deps.config.sessionSecret
  const { key, fromAddress } = pageKey(req, isSecurePublicUrl(deps.config.publicUrl))
  const opener = secret && key ? readVersionKey({ secret, versionId, key }) : null
  const user = opener === null ? null : await deps.storage.getUser(opener.userId)
  const found = await deps.versions.readable(user, versionId)
  // An old key says "reload" only to a person for whom that helps.
  if (found && opener?.expired) return "expired"
  return found ? { ...found, setCookie: fromAddress ? key : null } : null
}

/** `'self'` does not cover live-reload connections in every browser, so the address is named. */
export function workingVersionCsp(prototypeCsp: string | null, shellOrigin: string, host: string): string | null {
  const base = resolveIsolatedOriginServerCsp(prototypeCsp, shellOrigin)
  return prototypeCsp === null && base !== null
    ? base.replace("connect-src 'self'", `connect-src 'self' ws://${host} wss://${host}`)
    : base
}

const EXPIRED: PrototypePage = {
  title: "Reload needed",
  text: "This page has been open for 12 hours. Reload the project page.",
}
const STARTING: PrototypePage = {
  title: "Starting",
  text: "The first start also installs packages, which can take a few minutes.",
  retry: { seconds: 2 },
  isLoading: true,
}

function isPageLoad(req: Request): boolean {
  const dest = req.get("sec-fetch-dest")
  if (dest !== undefined) return dest === "document" || dest === "iframe"
  return req.method === "GET" && /\btext\/html\b/.test(req.get("accept") ?? "")
}

export async function serveWorkingVersion(
  deps: WorkingVersionServeDeps,
  req: Request,
  res: Response,
  versionId: string,
  /** A local address opened for one person's own machine needs no key. */
  opts: { local?: boolean } = {},
): Promise<void> {
  const shellOrigin = deps.resolveShellOrigin(req)
  const host = req.headers.host ?? ""
  const csp = workingVersionCsp(deps.config.prototypeCsp, shellOrigin, host)
  const send = (status: number, type: string, body: string): void => {
    res.status(status).type(type)
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Cache-Control", "no-store")
    if (csp !== null) res.setHeader("Content-Security-Policy", csp)
    res.send(body)
  }
  const sendPage = (status: number, page: PrototypePage): void => 
    sendPrototypePage(res, status, page, { csp, ownPolicy: deps.config.prototypeCsp })
  const found = opts.local ? await deps.versions.local(versionId) : await openAs(deps, req, versionId)
  if (found === "expired") return sendPage(401, EXPIRED)
  if (!found) return send(404, "text/plain", "Prototype not found")
  if (req.path === `/${bridgeAssetRelPath(deps.bridgeVersion)}`) return send(200, "application/javascript", deps.bridgeScript)

  const key = "setCookie" in found ? found.setCookie : null
  const secure = isSecurePublicUrl(deps.config.publicUrl)
  const setCookie =
    typeof key === "string"
      ? `${capabilityCookieName(secure)}=${encodeURIComponent(key)}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`
      : undefined
  const { launcher } = deps
  const status = launcher.status(versionId)
  if (status.state !== "running") {
    // Only opening the page starts it, and a page that waits. A forgotten tab that checks for its server must not.
    if (!isPageLoad(req) && !isAsking(req)) return send(503, "text/plain", "Paused")
    if (setCookie) res.append("Set-Cookie", setCookie)
    const unsupported = status.state === "crashed" ? unsupportedReason(launcher.log(versionId)) : null
    if (unsupported !== null) {
      return sendPage(200, { title: "Not available", text: `This prototype can't run live yet. ${unsupported}` })
    }
    if (status.state === "crashed" && !status.retryable) return sendPage(503, { title: "Stopped", text: status.reason })
    if (status.state !== "starting") {
      const refused = await Promise.race([
        deps.versions.start(found.version, found.project).then(
          () => null,
          (error: unknown) => (error instanceof PrototypeProcessError ? error : null),
        ),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
      ])
      if (refused?.memory) return sendPage(503, memoryWaitPage(refused.memory, refused.retryAfterSeconds ?? 5))
    }
    return sendPage(503, STARTING)
  }
  const runner = launcher.address(versionId)
  if (!runner) return sendPage(503, STARTING)
  if (isAsking(req)) return answerReady(res)
  if (isPageLoad(req)) launcher.touch(versionId)
  await launcher.withLease(versionId, () =>
    proxyToProcess(req, res, {
      port: runner.port,
      runner,
      path: childPathFor(req.originalUrl),
      shellOrigin,
      forwardedProto: secure ? "https" : "http",
      bridgeSrc: `/${bridgeAssetRelPath(deps.bridgeVersion)}`,
      csp,
      ...(setCookie ? { setCookie } : {}),
    }),
  )
}

/** Answers `wv-<id>.<serve domain>`. Mounted before the project addresses. */
export function createWorkingVersionRoute(deps: WorkingVersionServeDeps): RequestHandler {
  const serveDomain = effectiveServeDomain(deps.config)
  return (req, res, next) => {
    const versionId = versionIdFromHost(req.headers.host, serveDomain)
    if (versionId === null) return next()
    serveWorkingVersion(deps, req, res, versionId).catch(next)
  }
}

/** The same page on a local address of its own, for browsers that can't open `.localhost` names. */
export function createLocalWorkingVersion(deps: WorkingVersionServeDeps, versionId: string): RequestHandler {
  return (req, res, next) => {
    serveWorkingVersion(deps, req, res, versionId, { local: true }).catch(next)
  }
}

export async function upgradeWorkingVersion(
  deps: WorkingVersionServeDeps,
  versionId: string,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  opts: { local?: boolean } = {},
): Promise<void> {
  if (!sameOrigin(req.headers)) return refuseUpgrade(socket, 403, "Forbidden")
  const found = opts.local ? await deps.versions.local(versionId) : await openAs(deps, req, versionId)
  if (!found || found === "expired") return refuseUpgrade(socket, 404, "Not Found")
  const runner = deps.launcher.address(versionId)
  if (!runner) return refuseUpgrade(socket, 503, "Service Unavailable")
  tunnelUpgrade(req, socket, head, runner, childPathFor(req.url ?? "/"))
}

/**
 * Live reload. Only this listens for it on the server. Every upgrade that is
 * not for a working version goes to `shell`, where Desde's own Next
 * listens. Next must not see the others: it closes a socket whose path is also
 * one of its pages, and `/` is one.
 */
export function attachWorkingVersionUpgrades(server: Server, shell: EventEmitter, deps: WorkingVersionServeDeps): void {
  const serveDomain = effectiveServeDomain(deps.config)
  server.on("upgrade", (req, socket, head) => {
    const versionId = versionIdFromHost(req.headers.host, serveDomain)
    if (versionId === null) {
      if (!shell.emit("upgrade", req, socket, head)) refuseUpgrade(socket, 404, "Not Found")
      return
    }
    upgradeWorkingVersion(deps, versionId, req, socket, head).catch((error: unknown) => {
      console.error("[viewer] live reload:", error)
      refuseUpgrade(socket, 500, "Internal Server Error")
    })
  })
}
