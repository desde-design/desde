import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import type { IncomingMessage, ServerResponse } from "node:http"

/** What one request may do. Worked out from the token, never from the request. */
export interface GitGrant {
  repoDir: string
  /** The only working version this caller can see. */
  ref: string
  canWrite: boolean
}

/** Git asks before it pushes. Only `push` brings the files. */
export type GitStep = "read" | "ask-to-push" | "push"

export interface GitHttpDeps {
  /**
   * Null means "no such repo, not yours, or somebody else has the branch". The
   * answer is the same 404 for all of them. After a grant to `push`, `onPushed`
   * is always called.
   */
  authorize(req: IncomingMessage, versionId: string, step: GitStep): Promise<GitGrant | null>
  /** Called after a push has finished, whether or not it changed the ref. */
  onPushed(versionId: string): Promise<void>
  maxPushBytes?: number
}

export const DEFAULT_MAX_PUSH_BYTES = 200 * 1024 * 1024
const ROUTE = /^\/git\/([a-z0-9]{16})\.git(\/info\/refs|\/git-upload-pack|\/git-receive-pack)$/

/** `GIT_CONFIG_*` variables. Nothing here is written into the repo's own config. */
function configEnv(entries: [string, string][]): Record<string, string> {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) }
  entries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key
    env[`GIT_CONFIG_VALUE_${i}`] = value
  })
  return env
}

function refuse(res: ServerResponse, status: number, text: string): void {
  res.statusCode = status
  res.setHeader("Content-Type", "text/plain; charset=utf-8")
  res.setHeader("Cache-Control", "no-store")
  if (status === 401) res.setHeader("WWW-Authenticate", 'Bearer realm="Desde"')
  res.end(`${text}\n`)
}

/** Returns false when the address is not a git address, so the caller can carry on. */
export function createGitHttp(deps: GitHttpDeps) {
  return async function gitHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://git.invalid")
    if (!url.pathname.startsWith("/git/")) return false
    const match = ROUTE.exec(url.pathname)
    if (!match) {
      refuse(res, 404, "Not found")
      return true
    }
    const [, versionId = "", action = ""] = match
    const service =
      action === "/info/refs" ? url.searchParams.get("service") : action.slice(1)
    const method = action === "/info/refs" ? "GET" : "POST"
    if (req.method !== method || (service !== "git-upload-pack" && service !== "git-receive-pack")) {
      refuse(res, 404, "Not found")
      return true
    }
    if (!req.headers.authorization) {
      refuse(res, 401, "Sign in required")
      return true
    }
    const step = service === "git-upload-pack" ? "read" : action === "/info/refs" ? "ask-to-push" : "push"
    const grant = await deps.authorize(req, versionId, step)
    if (!grant) {
      refuse(res, 404, "Not found")
      return true
    }
    if (service === "git-receive-pack" && !grant.canWrite) {
      refuse(res, 403, "This key can only read")
      return true
    }
    try {
      await runBackend(req, res, { grant, action, query: url.search.slice(1), maxPushBytes: deps.maxPushBytes })
    } finally {
      if (step === "push") await deps.onPushed(versionId)
    }
    return true
  }
}

function runBackend(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { grant: GitGrant; action: string; query: string; maxPushBytes?: number },
): Promise<void> {
  const { grant } = opts
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    GIT_PROJECT_ROOT: grant.repoDir,
    GIT_HTTP_EXPORT_ALL: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    PATH_INFO: opts.action,
    QUERY_STRING: opts.query,
    REQUEST_METHOD: req.method ?? "GET",
    CONTENT_TYPE: req.headers["content-type"] ?? "",
    REMOTE_USER: "desde",
    REMOTE_ADDR: "",
    DESDE_WRITE_REF: grant.ref,
    // `Git-Protocol` is NOT passed on. Protocol 2 lets a client ask for any commit
    // by its id, which would hand out other people's work. Protocol 0 only gives
    // out what the listed refs contain.
    ...configEnv([
      // A person sees the GitHub branches too, so a first push is small. A runner sees only its own ref.
      ["transfer.hideRefs", grant.canWrite ? "refs/desde/" : "refs/"],
      ["transfer.hideRefs", `!${grant.ref}`],
      ["receive.fsckObjects", "true"],
      ["receive.maxInputSize", String(opts.maxPushBytes ?? DEFAULT_MAX_PUSH_BYTES)],
      ["receive.autogc", "false"],
      ["core.hooksPath", `${grant.repoDir}/hooks`],
    ]),
  }
  if (typeof req.headers["content-encoding"] === "string") env.HTTP_CONTENT_ENCODING = req.headers["content-encoding"]
  if (typeof req.headers["content-length"] === "string") env.CONTENT_LENGTH = req.headers["content-length"]

  return new Promise<void>((resolve) => {
    const child: ChildProcessWithoutNullStreams = spawn("git", ["http-backend"], { env: env as NodeJS.ProcessEnv })
    let head = Buffer.alloc(0)
    let headDone = false
    child.stdout.on("data", (chunk: Buffer) => {
      if (headDone) {
        if (!res.write(chunk)) {
          child.stdout.pause()
          res.once("drain", () => child.stdout.resume())
        }
        return
      }
      head = Buffer.concat([head, chunk])
      const end = head.indexOf("\r\n\r\n")
      if (end === -1) return
      headDone = true
      res.statusCode = 200
      for (const line of head.subarray(0, end).toString("latin1").split("\r\n")) {
        const colon = line.indexOf(":")
        if (colon === -1) continue
        const name = line.slice(0, colon)
        const value = line.slice(colon + 1).trim()
        if (name.toLowerCase() === "status") res.statusCode = Number.parseInt(value, 10) || 500
        else res.setHeader(name, value)
      }
      const rest = head.subarray(end + 4)
      if (rest.length > 0) res.write(rest)
    })
    child.stderr.on("data", (chunk: Buffer) => console.error("[viewer] git:", chunk.toString("utf8").trim()))
    child.on("error", (error) => {
      console.error("[viewer] could not start git:", error.message)
      if (!res.headersSent) refuse(res, 500, "Git is not available on this Viewer")
      else res.destroy()
      resolve()
    })
    child.on("close", () => {
      if (!headDone && !res.headersSent) refuse(res, 500, "Git failed")
      else if (!res.writableEnded) res.end()
      resolve()
    })
    res.on("close", () => {
      if (!res.writableFinished) child.kill("SIGTERM")
    })
    child.stdin.on("error", () => undefined)
    req.pipe(child.stdin)
  })
}
