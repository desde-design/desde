import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { hostname } from "node:os"
import { git, tryGit } from "./git"
import { writeRepoLink } from "./link"
import { callServer, saveToken } from "./server-api"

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

/** Asks in the browser, then saves the link and the token. Returns the project's name. */
export async function connect(opts: { repo: string; server: string; open?: (url: string) => void }): Promise<string> {
  const old = tooOld((await git(opts.repo, ["--version"])).replace(/^git version /, ""), process.versions.node)
  if (old) throw new Error(old)
  const server = serverOrigin(opts.server)
  const origin = await tryGit(opts.repo, ["remote", "get-url", "origin"])
  if (origin.code !== 0) throw new Error("This repo has no remote named origin. Desde uses its address to find the project.")
  // A password in the address stays on this laptop.
  const remote = origin.stdout.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1")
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
        // Any program on this laptop, or a page in the browser, can send anything here.
        const asked = req.url ?? ""
        const url = URL.canParse(asked, "http://127.0.0.1") ? new URL(asked, "http://127.0.0.1") : null
        if (url?.pathname !== "/connected" || url.searchParams.get("state") !== state) {
          res.writeHead(404).end()
          return
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" })
        res.end("<!doctype html><title>Approved</title><p>Approved. You can close this tab.</p>")
        resolve(url.searchParams.get("code") ?? "")
      })
    })
    const query = new URLSearchParams({ remote, challenge, state, port: String(port), device: hostname() })
    const page = `${server}/connect?${query}`
    console.log(`Approve in the browser: ${page}`)
    ;(opts.open ?? openInBrowser)(page)
    const got = await callServer<{ token: string; project: { id: string; name: string } }>(
      server,
      "POST",
      "/connect/token",
      { code: await code, verifier },
      null,
    )
    await saveToken(server, got.token)
    await writeRepoLink(opts.repo, { server, projectId: got.project.id })
    return got.project.name
  } finally {
    clearTimeout(timer)
    answers.close()
  }
}
