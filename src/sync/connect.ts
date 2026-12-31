import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { homedir, hostname } from "node:os"
import { git } from "./git"
import { readByItself, readRepoLink, removeRepoLink, writeAsked, writeRepoLink } from "./link"
import { repoAddress } from "./repo-address"
import { callServer, listProjects, readToken, saveToken, ServerError, signedInServers, type SyncProject } from "./server-api"
import { writeNotice } from "./state"

const WAIT_MS = 5 * 60_000

export function openInBrowser(url: string): void {
  // The usual way to say "do not open one", for tests and for machines without a screen.
  if (process.env.BROWSER === "none") return
  const [command, args] = process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]]
  spawn(command as string, args as string[], { detached: true, stdio: "ignore" })
    .on("error", () => undefined)
    .unref()
}

export function serverOrigin(text: string): string {
  const url = new URL(/^https?:\/\//.test(text) ? text : `https://${text}`)
  return url.origin
}

const NEEDED = { git: [2, 38], Node: [20, 0] } as const

/** What to update before Desde can work here, or null. */
export function tooOld(gitVersion: string, nodeVersion: string): string | null {
  for (const [name, text] of [["git", gitVersion], ["Node", nodeVersion]] as const) {
    const [major = 0, minor = 0] = text.replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10))
    const [needMajor, needMinor] = NEEDED[name]
    if (major > needMajor || (major === needMajor && minor >= needMinor)) continue
    const needed = needMinor === 0 ? String(needMajor) : `${needMajor}.${needMinor}`
    return `Desde needs ${name} ${needed} or newer. This computer has ${text}. Update ${name}, then run /desde:connect again.`
  }
  return null
}

/** Asks in the browser, then saves the token. It is for this computer, and says nothing about its repos. */
async function signIn(server: string, open: (url: string) => void): Promise<string> {
  const state = randomBytes(16).toString("base64url")
  const verifier = randomBytes(32).toString("base64url")
  const challenge = createHash("sha256").update(verifier).digest("base64url")
  const answers = createServer()
  await new Promise<void>((done) => answers.listen(0, "127.0.0.1", done))
  const { port } = answers.address() as AddressInfo
  let timer: NodeJS.Timeout | undefined
  try {
    const code = new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Nobody approved in the browser. Run /desde:connect again.")), WAIT_MS)
      answers.on("request", (req, res) => {
        // Any program on this computer, or a page in the browser, can send anything here.
        const asked = req.url ?? ""
        const url = URL.canParse(asked, "http://127.0.0.1") ? new URL(asked, "http://127.0.0.1") : null
        if (url?.pathname !== "/connected" || url.searchParams.get("state") !== state) {
          res.writeHead(404).end()
          return
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" })
        res.end("<!doctype html><title>Signed in</title><p>Signed in. You can close this tab and go back to Claude Code.</p>")
        resolve(url.searchParams.get("code") ?? "")
      })
    })
    // The part after the first dot is the network's name, and changes with it.
    const device = hostname().split(".")[0] ?? ""
    const page = `${server}/connect?${new URLSearchParams({ challenge, state, port: String(port), device })}`
    console.log(`Approve in the browser: ${page}`)
    open(page)
    const { token } = await callServer<{ token: string }>(server, "POST", "/plugin/connect/token", { code: await code, verifier }, null)
    await saveToken(server, token)
    return token
  } finally {
    clearTimeout(timer)
    answers.close()
  }
}

/**
 * The projects that use this repo. A clone keeps the repo's old address after
 * GitHub gives it a new name, so a former name counts too, unless another
 * project's repo has that name now.
 */
export async function matching(repo: string, server: string, token: string): Promise<SyncProject[]> {
  const projects = await listProjects(server, token)
  const address = await repoAddress(repo)
  if (!address) return []
  const name = `${address.owner}/${address.name}`.toLowerCase()
  const now = projects.filter((project) => `${project.owner}/${project.repo}`.toLowerCase() === name)
  return now.length > 0 ? now : projects.filter((project) => project.formerNames?.includes(name))
}

async function chooseServer(repo: string | null, asked: string | undefined): Promise<string> {
  if (asked) return serverOrigin(asked)
  const linked = repo ? await readRepoLink(repo) : null
  if (linked) return linked.server
  const [first, ...more] = await signedInServers()
  if (!first) throw new Error("Say which address: /desde:connect https://desde.example.com")
  if (more.length > 0) {
    const each = [first, ...more].map((server) => `/desde:connect ${server}`)
    throw new Error(`This computer uses more than one Desde. Say which: ${each.join(" or ")}`)
  }
  return first
}

export type ConnectResult =
  | { state: "connected"; name: string }
  | { state: "choose-project"; projects: { id: string; name: string }[] }
  | { state: "no-project"; address: string | null }
  /** Outside a repo. */
  | { state: "signed-in" }

/** Signs this computer in when it has to, then connects the repo to its project. */
export async function connect(opts: {
  repo: string | null
  server?: string
  projectId?: string
  open?: (url: string) => void
}): Promise<ConnectResult> {
  const { repo } = opts
  const old = tooOld((await git(repo ?? homedir(), ["--version"])).replace(/^git version /, ""), process.versions.node)
  if (old) throw new Error(old)
  const server = await chooseServer(repo, opts.server)
  let token = await readToken(server)
  if (token) {
    const works = await listProjects(server, token).then(() => true, (error: unknown) => {
      if (error instanceof ServerError && error.status === 401) return false
      throw error
    })
    if (!works) token = null
  }
  const signedIn = token === null
  token ??= await signIn(server, opts.open ?? openInBrowser)
  if (!repo) return { state: "signed-in" }

  const found = await matching(repo, server, token)
  const before = await readRepoLink(repo)
  // Signing in again is no reason to ask again which project it was.
  const wanted = opts.projectId ?? (signedIn && before?.server === server ? before.projectId : undefined)
  const chosen = found.find((project) => project.id === wanted) ?? (found.length === 1 ? found[0] : undefined)
  if (opts.projectId && chosen?.id !== opts.projectId) throw new Error("That project doesn't use this repo.")
  if (chosen) {
    await writeRepoLink(repo, { server, projectId: chosen.id })
    return { state: "connected", name: chosen.name }
  }
  if (found.length > 1) return { state: "choose-project", projects: found.map(({ id, name }) => ({ id, name })) }
  const address = await repoAddress(repo)
  return { state: "no-project", address: address && `${address.owner}/${address.name}` }
}

/** True when it is worth asking whether a project uses this repo. Asks nobody, and changes nothing. */
export async function mayConnectByItself(repo: string): Promise<boolean> {
  return (
    (await signedInServers()).length > 0 &&
    (await readRepoLink(repo)) === null &&
    (await readByItself(repo)) !== "off" &&
    (await repoAddress(repo)) !== null
  )
}

/**
 * Connects a repo that exactly one project uses. Anything else leaves it as it
 * is: the person never asked for this, so there is no failure to tell them about.
 */
export async function connectByItself(repo: string): Promise<void> {
  if (!(await mayConnectByItself(repo))) return
  const found = await Promise.all(
    (await signedInServers()).map(async (server) => {
      const token = await readToken(server)
      const projects = token ? await matching(repo, server, token).catch(() => []) : []
      return projects.map((project) => ({ server, project }))
    }),
  )
  const [first, ...more] = found.flat()
  if (!first) return
  if (more.length > 0) {
    if ((await readByItself(repo)) === "asked") return
    await writeAsked(repo)
    await writeNotice(repo, "Desde: several projects use this repo. Run /desde:connect to choose one.")
    return
  }
  await writeRepoLink(repo, { server: first.server, projectId: first.project.id })
  await writeNotice(repo, `Desde: connected to ${first.project.name}.`)
}

/** This copy of the repo, with its worktrees, stays out of Desde until somebody runs /desde:connect in it. */
export const disconnect = (repo: string): Promise<void> => removeRepoLink(repo)
