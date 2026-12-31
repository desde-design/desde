// @vitest-environment jsdom

/** What a link shows while there is no finished build behind it. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { fail, ok, routeTable, useFetchOverride, type FetchOverrideResult } from "@/components/gallery/fetch-override"
import type { BuiltBy, FirstBuildState } from "../../../server/branches/shown-key"
import { FirstBuild } from "../[slug]/first-build"
import { NoLiveAddress } from "../[slug]/no-live-address"
import { installFakeEventSource, LINK_STREAM, openEventSources } from "./fake-event-source"

const router = { refresh: vi.fn(), replace: vi.fn() }
vi.mock("next/navigation", () => ({ useRouter: () => router }))

const PROJECT = { id: "p1", slug: "checkout", name: "Checkout", activeBuildId: null, access: "all-members" as const }
const REPO = {
  installationId: 7,
  owner: "acme",
  name: "checkout",
  defaultBranch: "main",
  branch: "main",
  installCommand: "npm ci",
  buildCommand: "npm run build",
  outputDir: "",
}
const build = (status: string) => ({
  id: "d1",
  status,
  commitSha: null,
  commitMessage: "One",
  buildLog: "the log",
  failureReason: status === "failed" ? "The Build step failed" : null,
  steps: null,
  warnings: null,
  createdAt: new Date().toISOString(),
})

let asked: { url: string; method: string; body: string }[]
interface PageProps {
  role: "admin" | "editor" | "viewer" | null
  state: FirstBuildState
  branch?: string
  repo?: object | null
  builtBy?: BuiltBy
  started?: FetchOverrideResult
}
function Page({ role, state, branch, repo = REPO, builtBy = "push", started = ok({ state: "building" }) }: PageProps): ReactNode {
  const base = "/api/v1/projects/p1"
  const user = role && { id: "u1", provider: "email", email: "a@example.com", displayName: "A", avatarUrl: "", role, createdAt: "" }
  const table = routeTable({
    "GET /api/v1/auth/me": ok({ authEnabled: true, signInUrl: "/signin", user }),
    "GET /api/v1/settings/github/installations": ok({ configured: true, installations: [] }),
    [`GET ${base}/builds`]: ok({ builds: state === "none" ? [] : [build(state)] }),
    [`GET ${base}`]: ok({ ...PROJECT, ...(repo ? { repoConfig: repo } : {}) }),
    [`POST ${base}/builds`]: ok({ buildId: "d2" }),
    [`POST ${base}/branches/${encodeURIComponent(branch ?? "")}/build`]: started,
  })
  useFetchOverride({
    match: table.match,
    respond: (url, init) => {
      asked.push({ url, method: init?.method ?? "GET", body: String(init?.body ?? "") })
      return table.respond(url.replace(/\?.*/, ""), init)
    },
  })
  return <FirstBuild project={PROJECT} state={state} branch={branch} builtBy={builtBy} />
}

const settle = () => act(() => new Promise((done) => setTimeout(done, 30)))
const text = () => document.body.textContent ?? ""
const hear = (event: string, data: unknown): void =>
  act(() => {
    for (const source of openEventSources(LINK_STREAM)) source.dispatch(event, data)
  })

beforeEach(() => {
  installFakeEventSource()
  asked = []
  router.refresh.mockClear()
  window.history.replaceState(null, "", "/projects/checkout")
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("for everyone who can open the link", () => {
  it.each([
    ["waiting", "The first build is waiting for its turn. The prototype opens here when it is ready."],
    ["building", "The first build is running. The prototype opens here when it is ready."],
    ["failed", "The build failed"],
    ["none", "Not built yet"],
  ] as const)("says what a first build is doing: %s", async (state, line) => {
    for (const role of ["viewer", null] as const) {
      render(<Page role={role} state={state} />)
      await settle()
      expect(screen.getByText(line)).toBeTruthy()
      expect(text().includes("Not built yet")).toBe(state === "none")
      expect(screen.queryByTestId("try-again")).toBeNull()
      cleanup()
    }
    // The log and the settings are not for them, so nothing asks for those either.
    expect(asked.filter(({ url }) => url.includes("/builds"))).toEqual([])
  })

  it("says that the next push of a branch from before is built", async () => {
    render(<Page role="viewer" state="none" branch="old" />)
    expect(await screen.findByText("The next push to old builds it.")).toBeTruthy()
  })

  it("goes to the build by itself, and follows the branch of the link", async () => {
    render(<Page role="viewer" state="building" branch="feat/a b" />)
    expect(openEventSources(LINK_STREAM)[0]?.url).toBe(
      "/api/v1/projects/p1/branches/feat%2Fa%20b/live",
    )
    hear("shown", "first-build:building")
    expect(router.refresh).not.toHaveBeenCalled()
    hear("shown", "build")
    hear("shown", "build")
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })
})

describe("a branch that opening builds", () => {
  const BUILD = "/api/v1/projects/p1/branches/feat%2Fa%20b/build"
  const posts = () => asked.filter(({ method }) => method === "POST").map(({ url }) => url)
  afterEach(() => {
    Reflect.deleteProperty(document, "prerendering")
  })

  it.each(["viewer", "editor", "admin"] as const)("asks for its build once, and says that it starts, for the %s role", async (role) => {
    const { rerender } = render(<Page role={role} state="none" builtBy="opening" branch="feat/a b" />)
    expect(await screen.findByText("The first build is starting. The prototype opens here when it is ready.")).toBeTruthy()
    rerender(<Page role={role} state="none" builtBy="opening" branch="feat/a b" />)
    await settle()
    expect(posts()).toEqual([BUILD])
    expect(text()).not.toContain("Not built yet")
    hear("shown", "first-build:building")
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })

  it("asks for nothing while the browser only loads the page ahead of time", async () => {
    Object.defineProperty(document, "prerendering", { value: true, configurable: true })
    render(<Page role="viewer" state="none" builtBy="opening" branch="feat/a b" />)
    await settle()
    expect(posts()).toEqual([])
    act(() => void document.dispatchEvent(new Event("prerenderingchange")))
    await waitFor(() => expect(posts()).toEqual([BUILD]))
  })

  it("says why the build didn't start, and tries again", async () => {
    render(<Page role="viewer" state="none" builtBy="opening" branch="feat/a b" started={fail(500, "Could not start the build")} />)
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }))
    await waitFor(() => expect(posts()).toEqual([BUILD, BUILD]))
    expect(await screen.findByText("The build didn't start")).toBeTruthy()
  })

  it("isn't built by somebody with only the public link, and says what builds it", async () => {
    render(<Page role={null} state="none" builtBy="sign-in" branch="feat/a b" />)
    expect(await screen.findByText("Sign in to build it, or wait for the next push to feat/a b.")).toBeTruthy()
    expect(screen.getByText("Not built yet")).toBeTruthy()
    expect(posts()).toEqual([])
  })
})

describe("for editors and admins", () => {
  it("has the log while the build runs", async () => {
    render(<Page role="editor" state="building" />)
    fireEvent.click(await screen.findByRole("button", { name: "Build log" }))
    expect(await screen.findByText("the log")).toBeTruthy()
  })

  it("says why a branch's build failed, and tries that branch again", async () => {
    render(<Page role="editor" state="failed" branch="feature-x" />)
    expect(await screen.findByText("The Build step failed. The log has the details.")).toBeTruthy()
    expect(asked.some(({ url }) => url.endsWith("/builds?branch=feature-x"))).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(asked.find(({ method }) => method === "POST")?.body).toBe('{"branch":"feature-x"}'))
  })

  it("has no button to build with when nothing was pushed: a push builds it", async () => {
    render(<Page role="editor" state="none" />)
    expect(await screen.findByText("The next push to main builds it.")).toBeTruthy()
    expect(screen.queryByTestId("try-again")).toBeNull()
  })

  it("offers to connect a repository when there is none", async () => {
    render(<Page role="editor" state="none" repo={null} />)
    expect((await screen.findByRole("link", { name: "Connect a repository" })).getAttribute("href")).toBe("/?connect=p1")
  })

  it("shows a loader, and no wrong text, until it knows who is reading", async () => {
    const { container } = render(<Page role="editor" state="none" repo={null} />)
    const seen = [container.textContent ?? ""]
    const watch = new MutationObserver(() => seen.push(container.textContent ?? ""))
    watch.observe(container, { childList: true, subtree: true, characterData: true })
    await screen.findByRole("link", { name: "Connect a repository" })
    watch.disconnect()
    expect(seen[0]).toContain("Loading")
    expect(seen.join("\n")).not.toContain("next push")
  })

  it("keeps the open settings when somebody's push starts a build", async () => {
    const { rerender } = render(<Page role="editor" state="failed" />)
    fireEvent.click(await screen.findByRole("button", { name: "Repository settings" }))
    fireEvent.change(await screen.findByLabelText("Output folder"), { target: { value: "dist" } })
    rerender(<Page role="editor" state="building" />)
    expect(((await screen.findByLabelText("Output folder")) as HTMLInputElement).value).toBe("dist")
  })
})

describe("where unpushed work can't be shown", () => {
  it("opens the build after the push by itself", () => {
    const { rerender } = render(<NoLiveAddress projectId="p1" slug="checkout" />)
    expect(screen.getByRole("link", { name: "Open the project" }).getAttribute("href")).toBe("/projects/checkout")
    expect(router.refresh).not.toHaveBeenCalled()
    // The branch has no stream before its first build. The reader's own list has one.
    const news = openEventSources("/api/v1/projects/p1/live/branches")
    expect(news).toHaveLength(1)
    act(() => news[0]!.dispatch("builds", null))
    expect(router.refresh).toHaveBeenCalledTimes(1)
    // The refresh renders the page again. A new stream would refresh it again, without end.
    rerender(<NoLiveAddress projectId="p1" slug="checkout" />)
    expect(openEventSources("/api/v1/projects/p1/live/branches")).toEqual(news)
  })
})
