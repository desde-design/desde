import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { request } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { git } from "../../../src/sync/git"
import { createPrototypeProcesses, type PrototypeProcesses } from "../../server/serve/prototype-processes"
import { RUNNER_SECRET_HEADER, type RunnerAddress } from "../../server/serve/ws-tunnel"
import { createLocalRunnerLauncher, type RunnerLauncher } from "../../server/working-versions/runner-launcher"
import { unsupportedReason } from "../../server/working-versions/unsupported"
import { newVersionId } from "../../server/working-versions/version-id"

for (const who of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${who}_NAME`] = "Test"
  process.env[`GIT_${who}_EMAIL`] = "test@example.com"
}
const DEMO = fileURLToPath(new URL("../../fixtures/demo-react", import.meta.url))
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The real program, started the way the Viewer starts it. Only the git address is a folder. */
describe("a runner", () => {
  let processes: PrototypeProcesses
  let launcher: RunnerLauncher
  afterEach(() => processes.shutdown())

  const setup = async (fill: (repo: string) => Promise<void>) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "desde-runner-")))
    const id = newVersionId()
    const repo = join(root, "git", `${id}.git`)
    await mkdir(repo, { recursive: true })
    await git(repo, ["init", "-q", "-b", "main"])
    await fill(repo)
    const save = async () => {
      await git(repo, ["add", "."])
      await git(repo, ["commit", "-qm", "save"])
    }
    await save()
    processes = createPrototypeProcesses({ checkoutsRoot: join(root, "checkouts"), extraRoots: [join(root, "live")] })
    launcher = createLocalRunnerLauncher({ processes, root: join(root, "live"), viewerUrl: root })
    const spec = (installCommand: string) => ({ versionId: id, ref: "refs/heads/main", installCommand })
    return { id, repo, save, spec, folder: join(root, "live", id) }
  }
  const get = (at: RunnerAddress, path: string, secret = at.secret) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      request({ host: at.host, port: at.port, path, headers: { [RUNNER_SECRET_HEADER]: secret } }, (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }))
      })
        .on("error", reject)
        .end()
    })

  it("shows the files it fetched, with source marks, and then the next version", async () => {
    const { id, repo, save, spec } = await setup((to) =>
      cp(DEMO, to, { recursive: true, filter: (path) => !/\/(node_modules|dist)(\/|$)/.test(path) }),
    )
    const at = await launcher.open(spec("true"))
    const page = "/src/pages/overview.tsx"
    expect((await get(at, page)).body).toContain("data-desde-src")
    expect((await get(at, page, "wrong")).status).toBe(403)
    const file = join(repo, page)
    await writeFile(file, `${await readFile(file, "utf8")}\nexport const second = "the next version"\n`)
    await save()
    expect(await launcher.update(id)).toMatchObject({ installing: false, failed: null })
    await vi.waitFor(async () => expect((await get(at, page)).body).toContain("the next version"), { timeout: 5000 })
  })

  it("says why a project can't run", async () => {
    const { id, spec } = await setup((to) => writeFile(join(to, "package.json"), "{}"))
    await expect(launcher.open(spec("true"))).rejects.toThrow()
    expect(unsupportedReason(launcher.log(id))).toContain("neither React nor Vue")
  })

  it("skips the install when the project's install command is empty", async () => {
    const { id, spec } = await setup((to) => writeFile(join(to, "package.json"), "{}"))
    await expect(launcher.open(spec(""))).rejects.toThrow()
    // It got past the install, to the check on the project itself.
    expect(unsupportedReason(launcher.log(id))).toContain("neither React nor Vue")
  })

  it("takes its install with it when it is stopped", async () => {
    const { id, spec, folder } = await setup((to) => writeFile(join(to, "package.json"), "{}"))
    const opening = launcher.open(spec("echo $$ > ../install.pid; sleep 60")).catch(() => undefined)
    const pid = await vi.waitFor(
      async () => {
        const read = Number(await readFile(join(folder, "install.pid"), "utf8"))
        expect(read).toBeGreaterThan(0)
        return read
      },
      { timeout: 10_000 },
    )
    expect(alive(pid)).toBe(true)
    await launcher.stop(id)
    await opening
    try {
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 3000 })
    } finally {
      if (alive(pid)) process.kill(-pid, "SIGKILL")
    }
  })
})
