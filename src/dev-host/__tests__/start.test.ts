import { cp, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { startPrototype, type StartResult } from "../start.js"

const DEMO = fileURLToPath(new URL("../../../viewer/fixtures/demo-react", import.meta.url))
const home = process.cwd()
let running: StartResult | null = null

afterEach(async () => {
  if (running?.ok) await running.close()
  running = null
  process.chdir(home)
})

const freePort = (): Promise<number> =>
  new Promise((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      server.close(() => done(port))
    })
  })

const folder = async (): Promise<string> => realpath(await mkdtemp(join(tmpdir(), "desde-start-")))

describe("startPrototype", () => {
  it("serves source marks and no bridge, because the Viewer adds its own", async () => {
    const root = await folder()
    await cp(DEMO, root, { recursive: true, filter: (path) => !/\/(node_modules|dist)(\/|$)/.test(path) })
    running = await startPrototype({ root, port: await freePort(), artifactDir: join(root, ".artifacts") })
    if (!running.ok) throw new Error(running.detail)
    expect(await (await fetch(running.url)).text()).not.toContain("bridge")
    expect(await (await fetch(new URL("/src/pages/overview.tsx", running.url))).text()).toContain("data-desde-src")
  })

  it("says why a folder can't run", async () => {
    const root = await folder()
    await writeFile(join(root, "package.json"), "{}")
    running = await startPrototype({ root, port: await freePort(), artifactDir: join(root, ".artifacts") })
    expect(running).toMatchObject({ ok: false, detail: expect.stringContaining("neither React nor Vue") })
    // People without access to the server read this.
    expect(JSON.stringify(running)).not.toContain(root)
  })
})
