// @vitest-environment jsdom

/** The page behind a branch's link: which address it opens, and how it moves when the link shows something else. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { ReviewShell, type ReviewShellProject } from "../[slug]/review-shell"
import { LastScreenProvider } from "../last-screen"
import type { WorkingVersionSummary } from "../working-versions"
import { installFakeEventSource, openEventSources } from "./fake-event-source"

const router = { refresh: vi.fn(), replace: vi.fn() }
vi.mock("next/navigation", () => ({ useRouter: () => router }))

const ID = "proj-branch"
const BRANCH = "feat/new card"
const BUILD_ORIGIN = "http://br-abcdefghijklmnop.apps.desde.localhost:3100"
const VERSION_ORIGIN = "http://wv-abcdefghijklmnop.apps.desde.localhost:3100"

const BUILD: ReviewShellProject = {
  id: ID,
  slug: "demo",
  servedAs: "br-abcdefghijklmnop",
  branch: BRANCH,
  shown: "build",
  name: "Demo",
  access: "public-link",
  publicLinksEnabled: true,
  serveDomain: "apps.desde.localhost",
  capability: "build-key",
  capabilityRequired: true,
  shellOrigin: "http://desde.localhost:3100",
  prototypeOrigin: BUILD_ORIGIN,
  mode: "subdomain",
  serve: "static",
  range: null,
  deploymentId: "d1",
}
const VERSION: WorkingVersionSummary = {
  id: "abcdefghijklmnop",
  branch: BRANCH,
  owner: { id: "u-mo", name: "Mo" },
  uncommittedFiles: 1,
  unpushedCommits: 0,
  commitsToPull: 0,
  updatedAt: "2026-12-23T14:32:00Z",
  problems: [],
  process: { state: "running" },
  waitingForMemory: false,
  pausedFor: null,
  installFailed: null,
}
const OWN_WORK: ReviewShellProject = {
  ...BUILD,
  servedAs: "demo",
  shown: "version",
  capability: "own-key",
  prototypeOrigin: VERSION_ORIGIN,
  serve: "server",
  process: { state: "running", port: 4321, since: "2026-12-23T14:32:00Z", generation: 1 },
  deploymentId: VERSION.id,
  version: VERSION,
}
const COMMENT = {
  id: "c1",
  body: "Too dark",
  resolved: false,
  replies: [],
  author: { id: "u-ana", displayName: "Ana" },
  createdAt: "2026-12-23T14:00:00Z",
  position: { anchorSelector: "h1", page: "/workspaces", anchorX: 0, anchorY: 0 },
}

let asked: string[]
let saved: unknown[]
let history: object[]
function Page({ children }: { children: ReactNode }): ReactNode {
  const base = `/api/v1/projects/${ID}`
  const table = routeTable({
    "GET /api/v1/me": ok({
      user: { id: "u-mo", role: "admin", email: "p@example.test", displayName: "P", avatarUrl: "", provider: "email", createdAt: "" },
      authEnabled: true,
      signInUrl: null,
    }),
    [`GET ${base}/comments`]: ok({ comments: [COMMENT] }),
    [`GET ${base}/participants`]: ok({ participants: [] }),
    [`GET ${base}/history`]: () => ok({ versionId: "v1", entries: history }),
    [`GET ${base}/deployments`]: ok({ deployments: [] }),
    [`GET ${base}`]: ok({ id: ID, name: "Demo", canComment: true, repoConfig: { owner: "acme", name: "demo", branch: "main" } }),
  })
  useFetchOverride({
    match: table.match,
    respond: (url, init) => {
      asked.push(url)
      if (init?.method === "POST") saved.push(JSON.parse(String(init.body)))
      return table.respond(url.replace(/\?.*/, ""), init)
    },
  })
  return <LastScreenProvider>{children}</LastScreenProvider>
}

const open = (project: ReviewShellProject): ReactNode => (
  <Page>
    <ReviewShell key={project.deploymentId} project={project} />
  </Page>
)
const frame = () => document.querySelector("iframe")
const branchIn = (url: string) => new URL(url, "http://x").searchParams.get("branch")
/** The branches whose comments the page asked for, in order. */
const commentsAsked = () => asked.filter((url) => /\/comments(\?|$)/.test(url)).map(branchIn)
const say = (origin: string, type: string, payload: unknown): void => {
  const event = new MessageEvent("message", { data: { source: "desde-bridge", type, payload }, origin })
  Object.defineProperty(event, "source", { value: frame()?.contentWindow })
  act(() => void window.dispatchEvent(event))
}
const hear = (stream: string, event: string, data: unknown): void =>
  act(() => {
    for (const source of openEventSources(stream)) source.dispatch(event, data)
  })

beforeEach(() => {
  installFakeEventSource()
  asked = []
  saved = []
  history = []
  router.refresh.mockClear()
  router.replace.mockClear()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("the History tab", () => {
  const entry = (id: string, said: string) => ({
    ...{ id, commitSha: id, kind: "claude", createdAt: "2026-12-23T14:00:00Z", files: ["a.txt"], said, isStopped: false },
  })
  const streams = {
    "the person's own work": [OWN_WORK, "/working-versions/", "origin", (mark: string) => ({ ...OWN_WORK, origin: VERSION_ORIGIN, version: VERSION, history: mark })],
    "a build": [BUILD, "/prototype-origin/stream", "history", (mark: string) => mark],
  } as const
  for (const [page, [project, stream, event, body]] of Object.entries(streams)) {
    it(`lists the changes on this branch beside ${page}, and new ones while it is open`, async () => {
      history = [entry("c1", "The card is wider.")]
      render(open(project))
      const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent)
      expect(tabs).toEqual(["Comments", "Inspect", "History", "Builds"])
      expect(screen.queryByRole("button", { name: "History" })).toBeNull()
      fireEvent.mouseDown(screen.getByRole("tab", { name: "History" }))
      expect(await screen.findByText("The card is wider.")).toBeTruthy()
      expect(asked.filter((url) => url.includes("/history")).map(branchIn)).toEqual([BRANCH])
      history = [entry("c2", "The card has a shadow."), ...history]
      hear(stream, event, body("v1 c2"))
      expect(await screen.findByText("The card has a shadow.")).toBeTruthy()
    })
  }
})

describe("a branch's build", () => {
  it("opens with a key, unless anyone with the link can open the project", async () => {
    const { rerender } = render(open({ ...BUILD, access: "all-members" }))
    expect(frame()?.getAttribute("src")).toBe(`${BUILD_ORIGIN}/?~c=build-key`)
    rerender(open({ ...BUILD, deploymentId: "d2", capability: null, capabilityRequired: false }))
    expect(frame()?.getAttribute("src")).toBe(`${BUILD_ORIGIN}/`)
  })

  it("says that the project is public, but not beside your own unpushed work", async () => {
    const { rerender } = render(open(BUILD))
    expect(await screen.findByTestId("public-notice")).toBeTruthy()
    rerender(open(OWN_WORK))
    await waitFor(() => expect(screen.getByTestId("account-menu")).toBeTruthy())
    expect(screen.queryByTestId("public-notice")).toBeNull()
  })

  it("follows that branch, and links to its files", async () => {
    render(open(BUILD))
    expect(openEventSources(`/prototype-origin/stream?branch=${encodeURIComponent(BRANCH)}`)).toHaveLength(1)
    say(BUILD_ORIGIN, "ROUTE_CHANGED", { url: `${BUILD_ORIGIN}/`, sourceFile: "src/App.vue" })
    await waitFor(() =>
      expect(screen.getByTestId("rail-page-path").getAttribute("href")).toBe(
        "https://github.com/acme/demo/blob/feat/new%20card/src/App.vue",
      ),
    )
  })
})

describe("the comments of a page", () => {
  it("are those of the open branch", () => {
    render(open(BUILD))
    expect(commentsAsked()).toEqual([BRANCH])
    expect(openEventSources("/comments/stream").map((s) => branchIn(s.url))).toEqual([BRANCH])
  })

  it("are those of the main branch on the project's own link", () => {
    render(open({ ...BUILD, branch: undefined, servedAs: undefined }))
    expect(commentsAsked()).toEqual([null])
  })
})

describe("an open page", () => {
  it("asks for its new content once, when the link shows something else", () => {
    render(open(OWN_WORK))
    const origin = { mode: "subdomain", origin: VERSION_ORIGIN, serve: "server", process: OWN_WORK.process, deploymentId: VERSION.id, version: VERSION }
    hear(`/working-versions/${VERSION.id}/stream`, "origin", { ...origin, shown: "version" })
    expect(router.refresh).not.toHaveBeenCalled()
    hear(`/working-versions/${VERSION.id}/stream`, "origin", { ...origin, shown: "build" })
    hear(`/working-versions/${VERSION.id}/stream`, "origin", { ...origin, shown: "build" })
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })

  it("stays on the same screen from unpushed work to the build, to a newer build, and back", () => {
    const build: ReviewShellProject = { ...BUILD, access: "all-members" }
    const { rerender } = render(open(OWN_WORK))
    say(VERSION_ORIGIN, "ROUTE_CHANGED", { url: `${VERSION_ORIGIN}/workspaces?~c=own-key&tab=all` })
    rerender(open(build))
    expect(frame()?.getAttribute("src")).toBe(`${BUILD_ORIGIN}/workspaces?~c=build-key&tab=all`)
    // Nobody moved since: the next one opens there too.
    rerender(open({ ...build, deploymentId: "d2", capability: "next-key" }))
    expect(frame()?.getAttribute("src")).toBe(`${BUILD_ORIGIN}/workspaces?~c=next-key&tab=all`)
    say(BUILD_ORIGIN, "ROUTE_CHANGED", { url: `${BUILD_ORIGIN}/settings?~c=next-key` })
    rerender(open(OWN_WORK))
    expect(frame()?.getAttribute("src")).toBe(`${VERSION_ORIGIN}/settings?~c=own-key`)
  })

  it("goes along when the branch gets another name on the laptop", () => {
    render(open(OWN_WORK))
    hear(`/working-versions/${VERSION.id}/stream`, "origin", {
      mode: "subdomain",
      origin: VERSION_ORIGIN,
      serve: "server",
      process: OWN_WORK.process,
      deploymentId: VERSION.id,
      shown: "version",
      version: { ...VERSION, branch: "feat/card" },
    })
    expect(router.replace).toHaveBeenCalledWith("/project/demo/feat/card")
    expect(commentsAsked()).toEqual([BRANCH, "feat/card"])
    expect(openEventSources("/comments/stream").map((s) => branchIn(s.url))).toEqual(["feat/card"])
  })
})

describe("comments where prototypes share one address", () => {
  const SHARED: ReviewShellProject = {
    ...BUILD,
    mode: "prototype-origin",
    prototypeOrigin: "http://prototypes.example.com",
    shellOrigin: "http://desde.example.com",
  }
  const FRAME = "http://prototypes.example.com/p/br-abcdefghijklmnop/~c/build-key"

  it("show on their page of a branch, and are saved on the project's page", async () => {
    render(open(SHARED))
    const posted: { type?: string; payload?: { position: { page: string } }[] }[] = []
    const inFrame = frame()?.contentWindow
    if (!inFrame) throw new Error("no frame")
    vi.spyOn(inFrame, "postMessage").mockImplementation((message: unknown) => void posted.push(message as never))
    say("http://prototypes.example.com", "BRIDGE_READY", {})
    say("http://prototypes.example.com", "ROUTE_CHANGED", { url: `${FRAME}/workspaces` })
    await waitFor(() =>
      expect(posted.filter((m) => m.type === "SET_COMMENTS").at(-1)?.payload?.[0]?.position.page).toBe(
        "/p/br-abcdefghijklmnop/~c/build-key/workspaces",
      ),
    )
    // The list names the page the way a person knows it.
    expect(await screen.findByText("/workspaces", { selector: "span.text-2xs" })).toBeTruthy()
  })
})
