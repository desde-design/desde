import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmod, mkdtemp, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createGitHttp } from "../git-http"
import { UPDATE_HOOK } from "../update-hook"

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
}
function git(cwd: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) =>
    execFile("git", args, { cwd, env, maxBuffer: 1 << 26 }, (error, out, err) =>
      resolve({ code: error ? Number((error as { code?: unknown }).code ?? 1) : 0, out: out.trim(), err: err.trim() }),
    ),
  )
}

const MINE = "aaaaaaaaaaaaaaaa"
const THEIRS = "bbbbbbbbbbbbbbbb"
const myRef = `refs/desde/live/me/${MINE}`
const theirRef = `refs/desde/live/them/${THEIRS}`

describe("the git endpoint", () => {
  let server: Server
  let store: string
  let work: string
  let base: string
  let pushed: string[]
  let maxPushBytes: number | undefined

  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), "desde-git-"))
    store = join(root, "store.git")
    work = join(root, "work")
    pushed = []
    maxPushBytes = undefined
    await git(root, "init", "-q", "--bare", store)
    await writeFile(join(store, "hooks", "update"), UPDATE_HOOK)
    await chmod(join(store, "hooks", "update"), 0o755)
    await git(root, "init", "-q", "-b", "main", work)
    await writeFile(join(work, "a.txt"), "a\n")
    await git(work, "add", ".")
    await git(work, "commit", "-qm", "first")
    server = createServer((req, res) => {
      void createGitHttp({
        maxPushBytes,
        authorize: async (r, id) => {
          if (r.headers.authorization === "Bearer mine" && id === MINE) return { repoDir: store, ref: myRef, canWrite: true }
          if (r.headers.authorization === "Bearer reader" && id === MINE) return { repoDir: store, ref: myRef, canWrite: false }
          return null
        },
        onPushed: async (id) => void pushed.push(id),
      })(req, res).then((handled) => {
        if (!handled) res.writeHead(418).end()
      })
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/git`
  })
  afterEach(() => new Promise<void>((done) => server.close(() => done())))

  const as = (who: string, ...args: string[]) => git(work, "-c", `http.extraHeader=Authorization: Bearer ${who}`, ...args)

  it("accepts a push to my own working version", async () => {
    const push = await as("mine", "push", `${base}/${MINE}.git`, `main:${myRef}`)
    expect(push).toMatchObject({ code: 0 })
    expect((await git(store, "rev-parse", myRef)).out).toBe((await git(work, "rev-parse", "main")).out)
    expect(pushed).toEqual([MINE])
  })

  it("refuses another user's ref, a branch, and any other ref", async () => {
    for (const ref of [theirRef, "refs/heads/main", "refs/tags/v1", "refs/desde/seen/x"]) {
      const push = await as("mine", "push", `${base}/${MINE}.git`, `main:${ref}`)
      expect(push.code, ref).not.toBe(0)
      expect((await git(store, "rev-parse", "--verify", "-q", ref)).out, ref).toBe("")
    }
  })

  it("refuses a push that would drop history, and a delete", async () => {
    await as("mine", "push", `${base}/${MINE}.git`, `main:${myRef}`)
    const tip = (await git(store, "rev-parse", myRef)).out
    await git(work, "commit", "-q", "--amend", "-m", "other")
    expect((await as("mine", "push", "--force", `${base}/${MINE}.git`, `main:${myRef}`)).code).not.toBe(0)
    expect((await as("mine", "push", `${base}/${MINE}.git`, `:${myRef}`)).code).not.toBe(0)
    expect((await git(store, "rev-parse", myRef)).out).toBe(tip)
  })

  it("answers 404 for someone else's version and 401 with no key", async () => {
    expect((await as("mine", "ls-remote", `${base}/${THEIRS}.git`)).err).toMatch(/not found/i)
    expect((await fetch(`${base}/${MINE}.git/info/refs?service=git-upload-pack`)).status).toBe(401)
    expect((await fetch(`${base}/../git/x/config`)).status).toBe(404)
    expect((await fetch(`${base.replace("/git", "")}/other`)).status).toBe(418)
  })

  it("lets a read-only key fetch and not push", async () => {
    await as("mine", "push", `${base}/${MINE}.git`, `main:${myRef}`)
    expect((await as("reader", "ls-remote", `${base}/${MINE}.git`)).out).toContain(myRef)
    expect((await as("reader", "push", `${base}/${MINE}.git`, `main:${myRef}`)).code).not.toBe(0)
  })

  it("does not show or hand out another person's work, even by commit id", async () => {
    await as("mine", "push", `${base}/${MINE}.git`, `main:${myRef}`)
    await writeFile(join(work, "secret.txt"), "theirs\n")
    await git(work, "add", ".")
    await git(work, "commit", "-qm", "theirs")
    const secret = (await git(work, "rev-parse", "HEAD")).out
    await git(work, "push", "-q", store, `main:${theirRef}`)
    const clean = await mkdtemp(join(tmpdir(), "desde-thief-"))
    await git(clean, "init", "-q")
    const header = "http.extraHeader=Authorization: Bearer mine"
    expect((await git(clean, "-c", header, "ls-remote", `${base}/${MINE}.git`)).out).not.toContain(secret)
    for (const version of ["2", "0"]) {
      const got = await git(clean, "-c", header, "-c", `protocol.version=${version}`, "fetch", `${base}/${MINE}.git`, secret)
      expect(got.code, `protocol ${version}`).not.toBe(0)
      expect((await git(clean, "cat-file", "-e", secret)).code).not.toBe(0)
    }
  })

  it("refuses a push over the size limit", async () => {
    maxPushBytes = 1000
    await writeFile(join(work, "big.bin"), randomBytes(5000))
    await git(work, "add", ".")
    await git(work, "commit", "-qm", "big")
    expect((await as("mine", "push", `${base}/${MINE}.git`, `main:${myRef}`)).code).not.toBe(0)
  })
})
