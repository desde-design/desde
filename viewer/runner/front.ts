import { timingSafeEqual } from "node:crypto"
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { refuseUpgrade, runnerHeaders, RUNNER_SECRET_HEADER, tunnelUpgrade } from "../server/serve/ws-tunnel"

export interface RunnerFrontOptions {
  secret: string
  port: number
  /** Where the dev server listens now. Null while packages install or it restarts. */
  devServer: () => { host: string; port: number } | null
  /** Handles `/__desde-runner/*`, the server's own requests. */
  control: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}

/** The runner's only door. Every request needs the secret the server made for it. */
export function startRunnerFront(opts: RunnerFrontOptions): Promise<Server> {
  const expected = Buffer.from(opts.secret)
  const allowed = (req: IncomingMessage): boolean => {
    const given = Buffer.from(String(req.headers[RUNNER_SECRET_HEADER] ?? ""))
    return given.length === expected.length && timingSafeEqual(given, expected)
  }
  const server = createServer((req, res) => {
    if (!allowed(req)) {
      res.writeHead(403).end()
      return
    }
    if (req.url?.startsWith("/__desde-runner/")) {
      void opts.control(req, res).catch((error: unknown) => {
        console.error("[runner]", error)
        if (!res.headersSent) res.writeHead(500).end()
      })
      return
    }
    const dev = opts.devServer()
    if (!dev) {
      res.writeHead(503, { "content-type": "text/html; charset=utf-8", "retry-after": "2" })
      res.end('<!doctype html><meta http-equiv="refresh" content="2"><title>Installing</title><p>Installing packages</p>')
      return
    }
    const target = { ...dev, secret: "" }
    const headers = runnerHeaders(req.headers, target)
    delete headers[RUNNER_SECRET_HEADER]
    if (typeof req.headers.cookie === "string") headers.cookie = req.headers.cookie
    // No connection is kept for later: the dev server may close it just as the next request goes out.
    const upstream = httpRequest({ ...dev, agent: false, method: req.method, path: req.url, headers }, (answer) => {
      // A redirect to the dev server's own address means nothing to a browser.
      const own = `http://${dev.host}:${dev.port}`
      const to = answer.headers.location
      if (to?.startsWith(`${own}/`)) answer.headers.location = to.slice(own.length)
      res.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(res)
    })
    upstream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()))
    res.on("close", () => upstream.destroy())
    req.pipe(upstream)
  })
  server.on("upgrade", (req, socket, head) => {
    const dev = opts.devServer()
    if (!allowed(req)) refuseUpgrade(socket, 403, "Forbidden")
    else if (!dev) refuseUpgrade(socket, 503, "Service Unavailable")
    else tunnelUpgrade(req, socket, head, { ...dev, secret: "" })
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(opts.port, "127.0.0.1", () => {
      server.removeListener("error", reject)
      console.log(`[runner] listening on ${(server.address() as AddressInfo).port}`)
      resolve(server)
    })
  })
}
