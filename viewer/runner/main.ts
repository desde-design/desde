/**
 * Runs one working version. The server starts it as a separate process.
 *
 * It gets its files only with git, from the server's git address, with a key
 * that can read this one version and stops working when this process stops.
 */
import { fork, type ChildProcess } from "node:child_process"
import { rmSync } from "node:fs"
import { mkdir, mkdtemp } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { git } from "../../src/sync/git"
import { execStep } from "../server/build/exec"
import { pickLoopbackPort } from "../server/serve/prototype-processes"
import { UNSUPPORTED } from "../server/working-versions/unsupported"
import type { DevServerMessage } from "./dev-server"
import { startRunnerFront } from "./front"
import { createUpdater } from "./updater"

export interface RunnerConfig {
  gitUrl: string
  ref: string
  key: string
  secret: string
  installCommand: string
  /** The server's process. When it is gone, this one has nobody to work for. */
  serverPid: number
}

const INSTALL_TIMEOUT_MS = 10 * 60_000
const MAX_LOG_BYTES = 256 * 1024

async function main(): Promise<void> {
  const config = JSON.parse(process.env.DESDE_RUNNER ?? "") as RunnerConfig
  delete process.env.DESDE_RUNNER
  const root = process.cwd()
  const files = join(root, "files")
  await mkdir(files, { recursive: true })
  await git(files, ["init", "--quiet"])
  let server: { child: ChildProcess; host: string; port: number } | null = null
  // Nuxt puts sockets in the temporary folder, and a socket's whole path has to fit in about 100 characters.
  // The one this process got is inside the version's own folder, which is too deep for that on many machines.
  const temporary = await mkdtemp("/tmp/desde-")
  const removeTemporary = () => rmSync(temporary, { recursive: true, force: true })
  process.once("exit", removeTemporary)
  // An install runs in a process group of its own, so stopping this one does not reach it.
  const stopped = new AbortController()
  process.once("SIGTERM", () => {
    stopped.abort()
    process.exit(143)
  })
  // A server that was killed could not stop this one, or anything it started.
  setInterval(() => {
    if (process.ppid === config.serverPid) return
    stopped.abort()
    removeTemporary()
    try {
      process.kill(-process.pid, "SIGKILL")
    } catch {
      process.exit(143)
    }
  }, 1000).unref()

  const updater = createUpdater({
    files,
    fetch: async () => {
      await git(files, ["fetch", "--quiet", "--no-tags", config.gitUrl, `+${config.ref}:refs/desde/incoming`], {
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.extraHeader",
          GIT_CONFIG_VALUE_0: `Authorization: Bearer ${config.key}`,
        },
      })
      return git(files, ["rev-parse", "refs/desde/incoming"])
    },
    install: async () => {
      console.log("[runner] installing packages")
      const { NODE_ENV: _mode, ...env } = process.env
      const done = await execStep(config.installCommand, [], {
        cwd: files,
        shell: true,
        timeoutMs: INSTALL_TIMEOUT_MS,
        maxOutputBytes: MAX_LOG_BYTES,
        env: env as Record<string, string>,
        signal: stopped.signal,
        onLog: (_stream, text) => process.stdout.write(text),
      })
      return { ok: done.code === 0, log: done.output }
    },
    startServer: async () => {
      const port = String(await pickLoopbackPort())
      const child = fork(
        fileURLToPath(new URL("./dev-server.ts", import.meta.url)),
        [files, port, join(root, "artifacts")],
        {
          execArgv: ["--import", import.meta.resolve("tsx")],
          stdio: ["ignore", "inherit", "inherit", "ipc"],
          // PORT is this process's own port, and Nuxt would listen on it instead of the one it is given.
          env: { ...process.env, PORT: port, TMPDIR: temporary },
        },
      )
      const message = await new Promise<DevServerMessage>((resolve, reject) => {
        child.once("message", (value) => resolve(value as DevServerMessage))
        child.once("exit", (code) => reject(new Error(`The dev server stopped (${code}).`)))
      })
      if (!message.ready) throw new Error(`${UNSUPPORTED} ${message.detail}`)
      server = { child, host: message.host, port: message.port }
      child.once("exit", (code) => {
        if (server?.child !== child) return
        console.error(`[runner] the dev server stopped (${code})`)
        process.exit(1)
      })
    },
    stopServer: async () => {
      const stopping = server?.child
      server = null
      if (!stopping || stopping.exitCode !== null) return
      const gone = new Promise<void>((resolve) => stopping.once("exit", () => resolve()))
      stopping.kill("SIGTERM")
      const force = setTimeout(() => stopping.kill("SIGKILL"), 5000)
      await gone
      clearTimeout(force)
    },
  })

  await updater.update()
  await startRunnerFront({
    secret: config.secret,
    port: Number(process.env.PORT),
    devServer: () => server,
    control: async (req, res) => {
      const update = req.method === "POST" && req.url === "/__desde-runner/update"
      if (!update && req.url !== "/__desde-runner/status") {
        res.writeHead(404).end()
        return
      }
      const status = update ? await updater.update() : updater.status()
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(status))
    },
  })
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
