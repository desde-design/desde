import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { memoryWaitPage } from "./memory-wait"
import { EXPECTED_BYTES, groupAndPages, memoryByGroup, parseMemoryBudget } from "./process-memory"
import { createPrototypeProcesses, type PrototypeProcessError, type PrototypeProcesses } from "./prototype-processes"

const MB = 1024 * 1024
const SERVER = ["node", "-e", "require('http').createServer((q,r)=>r.end('ok')).listen($PORT,'127.0.0.1')"]

describe("measuring memory", () => {
  it("finds this process's own group", async () => {
    const totals = [...(await memoryByGroup()).values()]
    expect(Math.max(...totals)).toBeGreaterThan(20 * MB)
  })

  it("reads a stat line whose program name has spaces and brackets", () => {
    const fields = Array.from({ length: 30 }, (_, i) => String(i + 4))
    expect(groupAndPages(`12 (my (odd) name) S ${fields.join(" ")}`)).toEqual({ group: 5, pages: 24 })
  })

  it("reads the setting, and refuses one that makes no sense", () => {
    expect(parseMemoryBudget("2048")).toBe(2048 * MB)
    expect(parseMemoryBudget(undefined)).toBeGreaterThan(256 * MB)
    for (const bad of ["0", "-5", "2GB", "12.5"]) expect(() => parseMemoryBudget(bad)).toThrow(/VIEWER_PROTOTYPE_MEMORY_MB/)
  })
})

describe("one memory budget for every prototype", () => {
  let procs: PrototypeProcesses
  afterEach(() => procs.shutdown())

  async function setup(over: Partial<Parameters<typeof createPrototypeProcesses>[0]>) {
    const checkoutsRoot = await mkdtemp(join(tmpdir(), "desde-memory-"))
    for (const id of ["a", "b", "c"]) await mkdir(join(checkoutsRoot, id))
    procs = createPrototypeProcesses({ checkoutsRoot, measureMemory: async () => new Map(), ...over })
    return (id: string) => procs.ensure({ id, serverStart: SERVER })
  }

  it("stops the one unused for longest when there is no room", async () => {
    let now = 1_000_000
    const start = await setup({ memoryBudget: 2 * EXPECTED_BYTES, inUseMs: 1000, now: () => now })
    await start("a")
    now += 5000
    await start("b")
    now += 5000
    await start("c")
    expect(["a", "b", "c"].map((id) => procs.status(id).state)).toEqual(["stopped", "running", "running"])
    expect(["a", "b", "never started"].map((id) => procs.pausedFor(id))).toEqual(["memory", null, null])
    // The review page of a built prototype gets the status, and it is the same as before.
    expect(procs.status("a")).toEqual({ state: "stopped" })
    now += 5000
    await start("a")
    expect(procs.pausedFor("a")).toBeNull()
  })

  it("never stops one in use, and says so instead", async () => {
    const start = await setup({ memoryBudget: 2 * EXPECTED_BYTES, inUseMs: 60_000 })
    await start("a")
    await start("b")
    await expect(start("c")).rejects.toMatchObject({ message: expect.stringContaining("in use"), retryAfterSeconds: 5 })
    expect(procs.status("a").state).toBe("running")
  })

  it("stops one that nobody has open before one that is open, but not after a reload", async () => {
    let now = 1_000_000
    const start = await setup({ memoryBudget: 2 * EXPECTED_BYTES, inUseMs: 60_000, now: () => now })
    await start("a")
    await start("b")
    procs.setPageOpen("b", false)
    now += 5000
    procs.setPageOpen("b", true)
    now += 20_000
    await expect(start("c")).rejects.toThrow("in use")
    procs.setPageOpen("b", false)
    now += 9000
    await expect(start("c")).rejects.toThrow("in use")
    // A sync uses it, but nobody looks at it.
    procs.touch("b")
    now += 1000
    await start("c")
    expect(["a", "b", "c"].map((id) => procs.status(id).state)).toEqual(["running", "stopped", "running"])
    expect(procs.pausedFor("b")).toBe("memory")
  })

  it("stops the one nobody has open, also when an open one was unused for longer", async () => {
    let now = 1_000_000
    const start = await setup({ memoryBudget: 2 * EXPECTED_BYTES, inUseMs: 60_000, now: () => now })
    await start("a")
    now += 100_000
    await start("b")
    procs.setPageOpen("b", false)
    now += 10_000
    await start("c")
    expect(["a", "b"].map((id) => procs.status(id).state)).toEqual(["running", "stopped"])
  })

  it("says how much is in use, logs it once, and stops waiting when there is room", async () => {
    let now = 1_000_000
    const log = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const start = await setup({ memoryBudget: 2 * EXPECTED_BYTES, inUseMs: 60_000, now: () => now })
    await start("a")
    await start("b")
    const refused = await start("c").catch((error: PrototypeProcessError) => error)
    expect((refused as PrototypeProcessError).memory).toEqual({ used: 2 * EXPECTED_BYTES, budget: 2 * EXPECTED_BYTES, inUseMs: 60_000 })
    expect(procs.waitingForMemory("c")).toBe(true)
    now += 5000
    await expect(start("c")).rejects.toThrow()
    expect(log.mock.calls.filter(([line]) => String(line).includes("waiting for memory"))).toHaveLength(1)
    now += 61_000
    await start("c")
    expect(procs.waitingForMemory("c")).toBe(false)
    log.mockRestore()
  })

  it("writes a page people can act on, and names no other prototype", () => {
    const page = memoryWaitPage({ used: 7.6 * 1024 * MB, budget: 8 * 1024 * MB, inUseMs: 120_000 }, 5)
    expect(page).toEqual({
      title: "Waiting for memory",
      text: "Other projects are using all the memory. Close one you don't need, or wait until one has been idle for 2 minutes. Then this one starts by itself.",
      retry: { seconds: 5, countdown: true },
    })
    const after = (inUseMs: number, seconds = 5) => memoryWaitPage({ used: 1, budget: 2, inUseMs }, seconds)
    expect(after(60_000).text).toContain("has been idle for 1 minute.")
    expect(after(20_000, 9)).toMatchObject({ text: expect.stringContaining("for 20 seconds."), retry: { seconds: 9 } })
  })

  it("starts one that is too big when nothing else runs", async () => {
    const start = await setup({ memoryBudget: 256 * MB, inUseMs: 60_000 })
    await start("a")
    expect(procs.status("a").state).toBe("running")
  })

  it("counts what a running one really uses", async () => {
    const small = new Proxy(new Map<number, number>(), { get: (map, key) => (key === "get" ? () => 50 * MB : Reflect.get(map, key)) })
    const start = await setup({ memoryBudget: EXPECTED_BYTES + 120 * MB, inUseMs: 60_000, measureMemory: async () => small })
    await start("a")
    await start("b")
    await start("c")
    expect(["a", "b", "c"].map((id) => procs.status(id).state)).toEqual(["running", "running", "running"])
  })

  it("still starts when memory can't be read, and counts each one as the expected size", async () => {
    const start = await setup({
      memoryBudget: 2 * EXPECTED_BYTES,
      inUseMs: 60_000,
      measureMemory: () => Promise.reject(new Error("no ps here")),
    })
    await start("a")
    await start("b")
    await expect(start("c")).rejects.toMatchObject({ message: expect.stringContaining("in use") })
    expect(["a", "b", "c"].map((id) => procs.status(id).state)).toEqual(["running", "running", "stopped"])
  })

  it("starts something that is not a deployment, in its own folder and mode", async () => {
    await setup({ memoryBudget: 4 * EXPECTED_BYTES })
    const root = await mkdtemp(join(tmpdir(), "desde-launch-"))
    const command = ["node", "-e", "require('http').createServer((q,r)=>r.end(process.env.NODE_ENV+process.env.X)).listen($PORT,'127.0.0.1')"]
    const { port } = await procs.ensure({
      id: "x",
      serverStart: null,
      launch: { root, command, env: { X: "1" }, nodeEnv: "development", readyTimeoutMs: 10_000 },
    })
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("development1")
  })
})
