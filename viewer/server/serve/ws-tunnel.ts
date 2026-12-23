import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import type { Socket } from "node:net"

export interface RunnerAddress {
  host: string
  port: number
  /** Only the Viewer and this runner know it. */
  secret: string
}

export const RUNNER_SECRET_HEADER = "x-desde-runner-secret"
const NEVER_FORWARDED = new Set([
  "authorization",
  "connection",
  "cookie",
  "forwarded",
  "host",
  "origin",
  "upgrade",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  RUNNER_SECRET_HEADER,
])

/**
 * The headers a runner's dev server gets.
 *
 * Dev servers refuse hosts and origins they do not know. The Viewer has already
 * checked both, so the dev server is told its own address. A page's origin is
 * passed on only when it is the page's own host, which `sameOrigin` has checked.
 */
export function runnerHeaders(headers: IncomingHttpHeaders, runner: RunnerAddress): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !NEVER_FORWARDED.has(name)) out[name] = value
  }
  out.host = `${runner.host}:${runner.port}`
  if (headers.origin !== undefined) out.origin = `http://${runner.host}:${runner.port}`
  out[RUNNER_SECRET_HEADER] = runner.secret
  return out
}

/** A page may only open a live-reload connection to its own address. */
export function sameOrigin(headers: IncomingHttpHeaders): boolean {
  if (typeof headers.origin !== "string" || typeof headers.host !== "string") return false
  try {
    return new URL(headers.origin).host === headers.host.toLowerCase()
  } catch {
    return false
  }
}

export function refuseUpgrade(socket: Duplex, status: number, phrase: string): void {
  socket.on("error", () => undefined)
  socket.end(`HTTP/1.1 ${status} ${phrase}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

/**
 * Joins a browser's connection to the runner's.
 *
 * The browser gets its "101" only after the runner has answered with one. If the
 * Viewer said yes first and then hung up, the page would think the server was
 * back, reload, fail again, and loop.
 */
export function tunnelUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  runner: RunnerAddress,
  /** What the runner is asked for. The browser's address may carry a key that is not the prototype's to see. */
  path = req.url,
): void {
  const browser = socket as Socket
  browser.setTimeout(0)
  browser.setNoDelay(true)
  browser.on("error", () => browser.destroy())
  const upstream = httpRequest({
    host: runner.host,
    port: runner.port,
    method: "GET",
    path,
    agent: false,
    headers: { ...runnerHeaders(req.headers, runner), connection: "Upgrade", upgrade: "websocket" },
  })
  upstream.on("upgrade", (answer, runnerSocket, runnerHead) => {
    runnerSocket.setTimeout(0)
    runnerSocket.setNoDelay(true)
    const lines = ["HTTP/1.1 101 Switching Protocols"]
    for (const [name, value] of Object.entries(answer.headers)) {
      if (typeof value === "string") lines.push(`${name}: ${value}`)
    }
    browser.write(`${lines.join("\r\n")}\r\n\r\n`)
    if (runnerHead.length > 0) browser.write(runnerHead)
    if (head.length > 0) runnerSocket.write(head)
    runnerSocket.on("error", () => browser.destroy())
    runnerSocket.on("close", () => browser.destroy())
    browser.on("close", () => runnerSocket.destroy())
    runnerSocket.pipe(browser)
    browser.pipe(runnerSocket)
  })
  upstream.on("response", (answer) => {
    answer.resume()
    refuseUpgrade(browser, answer.statusCode ?? 502, "Refused")
  })
  upstream.on("error", () => refuseUpgrade(browser, 502, "Bad Gateway"))
  upstream.end()
}
