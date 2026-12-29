// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { memoryWaitPage } from "./memory-wait"
import { prototypePageHtml, PAGE_HEADER, type PrototypePage } from "./prototype-page"

const WAITING = memoryWaitPage({ used: 1, budget: 2, inUseMs: 120_000 }, 5)
const STARTING: PrototypePage = { title: "Starting", text: "It installs packages.", retry: { seconds: 2 } }

describe("a page that waits for its prototype", () => {
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
  const location = { href: "http://wv-a.test/workspaces?~c=key#top", reload: vi.fn() }
  const still = (title: string, status = 503): Response => new Response("", { status, headers: { [PAGE_HEADER]: title } })

  /** Shows the page, and runs its script as the browser does. */
  const open = (page: PrototypePage): void => {
    document.documentElement.innerHTML = prototypePageHtml(page)
    const script = document.querySelector("script")?.textContent ?? ""
    new Function("location", "fetch", script)(location, fetch)
  }
  const line = (): string | undefined => document.querySelector("#retry")?.textContent ?? undefined
  const seconds = (n: number): Promise<unknown> => vi.advanceTimersByTimeAsync(n * 1000)

  beforeEach(() => {
    vi.useFakeTimers()
    fetch.mockReset()
    location.reload.mockReset()
  })
  afterEach(() => vi.useRealTimers())

  it("counts down to each try, and changes nothing else", async () => {
    fetch.mockImplementation(async () => still("Waiting for memory"))
    open(WAITING)
    const main = document.querySelector("main")
    const said = [line()]
    for (let i = 0; i < 12; i++) {
      await seconds(1)
      said.push(line())
    }
    const round = ["Retrying in 5 seconds", "Retrying in 4 seconds", "Retrying in 3 seconds", "Retrying in 2 seconds", "Retrying in 1 second", "Retrying"]
    expect(said).toEqual([...round, ...round, round[0]])
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(location.reload).not.toHaveBeenCalled()
    expect(document.querySelector("main")).toBe(main)
  })

  it("loads the prototype once it runs, and another page once there is another one", async () => {
    for (const answer of [new Response(null, { status: 204 }), still("Starting"), new Response("", { status: 404 })]) {
      location.reload.mockReset()
      fetch.mockResolvedValueOnce(answer)
      open(WAITING)
      await seconds(5)
      expect(location.reload).toHaveBeenCalledTimes(1)
      vi.clearAllTimers()
    }
  })

  it("stays while the server is away, also behind a proxy that answers for it", async () => {
    fetch.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(new Response("Bad gateway", { status: 502 }))
    open(WAITING)
    await seconds(12)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(location.reload).not.toHaveBeenCalled()
    expect(line()).toBe("Retrying in 5 seconds")
  })

  it("doesn't ask twice at once", async () => {
    fetch.mockReturnValue(new Promise(() => undefined))
    open(WAITING)
    await seconds(30)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(line()).toBe("Retrying")
  })

  it("asks at once when a tab in the background gets a turn again", async () => {
    fetch.mockImplementation(async () => still("Waiting for memory"))
    open(WAITING)
    vi.setSystemTime(Date.now() + 60_000)
    await seconds(1)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("asks without a line when the page has none", async () => {
    fetch.mockImplementation(async () => still("Starting"))
    open(STARTING)
    expect(line()).toBeUndefined()
    await seconds(2)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(location.reload).not.toHaveBeenCalled()
  })

  it("reloads by itself where the server's own security policy may block scripts", () => {
    const page = prototypePageHtml(WAITING, { scripts: false })
    expect(page).not.toContain("<script")
    expect(page).toContain('<meta http-equiv="refresh" content="5">')
    expect(page).toContain("Retrying every 5 seconds")
    expect(prototypePageHtml(WAITING)).not.toContain("http-equiv")
  })
})
