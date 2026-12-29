import { randomBytes } from "node:crypto"
import { mkdir, rm, stat, utimes, readdir } from "node:fs/promises"
import { request } from "node:http"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { RunnerConfig } from "../../runner/main"
import type { RunnerStatus } from "../../runner/updater"
import type { PausedFor } from "../serve/process-state"
import type { ProcessStatus, PrototypeProcesses } from "../serve/prototype-processes"
import { RUNNER_SECRET_HEADER, type RunnerAddress } from "../serve/ws-tunnel"
import { unsupportedReason } from "./unsupported"
import { isVersionId } from "./version-id"

export interface RunnerSpec {
  versionId: string
  ref: string
  installCommand: string
}

/** Starts, stops and reaches the process that runs a working version. */
export interface RunnerLauncher {
  /** Starts it when it isn't running. Resolves once it can show pages. */
  open(spec: RunnerSpec): Promise<RunnerAddress>
  /** Where it listens, or null when it isn't running. Never starts it. */
  address(versionId: string): RunnerAddress | null
  /** Tells a running one that there are newer files. Null when it isn't running. */
  update(versionId: string): Promise<RunnerStatus | null>
  /** There are newer files, so earlier failed starts no longer count. */
  filesChanged(versionId: string): Promise<void>
  stop(versionId: string): Promise<void>
  status(versionId: string): ProcessStatus
  log(versionId: string): string
  /** True while somebody has its page open and there is no memory to start it. */
  waitingForMemory(versionId: string): boolean
  /** Why it was paused, or null when it isn't, or when this server doesn't know. */
  pausedFor(versionId: string): PausedFor | null
  touch(versionId: string): void
  /** Its owner has its page open, or has closed the last one. */
  setPageOpen(versionId: string, isOpen: boolean): void
  withLease<T>(versionId: string, fn: () => Promise<T>): Promise<T>
  subscribe(versionId: string, listener: (status: ProcessStatus) => void): () => void
  /** The version a runner's key opens, or null. */
  versionForKey(key: string): string | null
  /** Deletes the files and packages of versions nobody used since `before`. Returns their ids. */
  removeUnused(before: number): Promise<string[]>
}

const FIRST_START_TIMEOUT_MS = 12 * 60_000
const CONTROL_TIMEOUT_MS = 12 * 60_000

function control(address: RunnerAddress, method: string, path: string): Promise<RunnerStatus> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: address.host, port: address.port, method, path, headers: { [RUNNER_SECRET_HEADER]: address.secret } },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("error", reject)
        res.on("end", () => {
          if (res.statusCode !== 200) reject(new Error(`The runner answered ${res.statusCode}`))
          else resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as RunnerStatus)
        })
      },
    )
    req.setTimeout(CONTROL_TIMEOUT_MS, () => req.destroy(new Error("The runner did not answer")))
    req.on("error", reject)
    req.end()
  })
}

export function createLocalRunnerLauncher(deps: {
  processes: PrototypeProcesses
  /** One folder per version: its files, its packages and its home folder. */
  root: string
  /** The server's own address on this machine. */
  serverUrl: string
}): RunnerLauncher {
  const { processes } = deps
  const secrets = new Map<string, { key: string; secret: string }>()
  const watched = new Set<string>()
  /** When a runner replaced its dev server, as after new packages. */
  const restarted = new Map<string, string>()
  const folder = (versionId: string): string => {
    if (!isVersionId(versionId)) throw new Error(`Refusing a folder for version id "${versionId}"`)
    return join(deps.root, versionId)
  }
  const watch = (versionId: string): void => {
    if (watched.has(versionId)) return
    watched.add(versionId)
    // A key lasts as long as its runner.
    processes.subscribe(versionId, (status) => {
      if (status.state !== "stopped" && status.state !== "crashed") return
      secrets.delete(versionId)
      restarted.delete(versionId)
    })
  }
  const address = (versionId: string): RunnerAddress | null => {
    const status = processes.status(versionId)
    const own = secrets.get(versionId)
    return status.state === "running" && own ? { host: "127.0.0.1", port: status.port, secret: own.secret } : null
  }

  return {
    address,
    async open(spec) {
      const running = address(spec.versionId)
      if (running) return running
      const root = folder(spec.versionId)
      await mkdir(root, { recursive: true })
      const now = new Date()
      await utimes(root, now, now)
      watch(spec.versionId)
      const own = secrets.get(spec.versionId) ?? {
        key: randomBytes(32).toString("base64url"),
        secret: randomBytes(32).toString("base64url"),
      }
      secrets.set(spec.versionId, own)
      const config: RunnerConfig = {
        gitUrl: `${deps.serverUrl}/git/${spec.versionId}.git`,
        ref: spec.ref,
        installCommand: spec.installCommand,
        serverPid: process.pid,
        ...own,
      }
      const { port } = await processes.ensure({
        id: spec.versionId,
        serverStart: null,
        launch: {
          root,
          command: [
            "node",
            "--import",
            import.meta.resolve("tsx"),
            fileURLToPath(new URL("../../runner/main.ts", import.meta.url)),
          ],
          env: { DESDE_RUNNER: JSON.stringify(config) },
          nodeEnv: "development",
          readyTimeoutMs: FIRST_START_TIMEOUT_MS,
        },
      })
      return { host: "127.0.0.1", port, secret: own.secret }
    },
    async update(versionId) {
      const at = address(versionId)
      if (at === null) return null
      const answer = await control(at, "POST", "/__desde-runner/update")
      if (answer.restartedAt !== null && address(versionId)?.port === at.port) restarted.set(versionId, answer.restartedAt)
      return answer
    },
    filesChanged: (versionId) => processes.filesChanged(versionId),
    stop: (versionId) => processes.stop(versionId),
    status(versionId) {
      const status = processes.status(versionId)
      const since = restarted.get(versionId)
      // A page load gets the reason and starts nothing. Only new files can help.
      if (status.state === "crashed" && unsupportedReason(processes.serverLog(versionId)) !== null) return { ...status, retryable: false }
      // The runner goes on, but the pages come from a new dev server.
      return status.state === "running" && since !== undefined ? { ...status, since } : status
    },
    log: (versionId) => processes.serverLog(versionId),
    waitingForMemory: (versionId) => processes.waitingForMemory(versionId),
    pausedFor: (versionId) => processes.pausedFor(versionId),
    touch(versionId) {
      processes.touch(versionId)
      const now = new Date()
      void utimes(folder(versionId), now, now).catch(() => undefined)
    },
    setPageOpen: (versionId, isOpen) => processes.setPageOpen(versionId, isOpen),
    withLease: (versionId, fn) => processes.withLease(versionId, fn),
    subscribe: (versionId, listener) => processes.subscribe(versionId, listener),
    versionForKey(key) {
      for (const [versionId, own] of secrets) if (own.key === key) return versionId
      return null
    },
    async removeUnused(before) {
      const removed: string[] = []
      for (const id of await readdir(deps.root).catch(() => [] as string[])) {
        if (!isVersionId(id) || processes.status(id).state !== "stopped") continue
        const used = await stat(folder(id)).catch(() => null)
        if (!used || used.mtimeMs >= before) continue
        await rm(folder(id), { recursive: true, force: true })
        removed.push(id)
      }
      return removed
    },
  }
}
