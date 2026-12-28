// @vitest-environment jsdom

/** The project page with a working version in the frame: what it must do differently from a deployed prototype. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { ReviewShell, type ReviewShellProject } from "../[slug]/review-shell"
import type { WorkingVersionSummary } from "../working-versions"
import { installFakeEventSource, openEventSources } from "./fake-event-source"

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }))

const PROJECT_ID = "proj-live"
const ORIGIN = "http://wv-abcdefghijklmnop.apps.desde.localhost:3100"
const VERSION: WorkingVersionSummary = {
  id: "abcdefghijklmnop",
  branch: "feature-x",
  owner: { id: "u-mo", name: "Mo" },
  uncommittedFiles: 3,
  unpushedCommits: 0,
  commitsToPull: 0,
  updatedAt: "2026-12-21T14:32:00Z",
  problems: [],
  process: { state: "starting" },
  waitingForMemory: false,
  pausedFor: null,
  installFailed: null,
}
const RUNNING = { state: "running", port: 4321, since: "2026-12-21T14:32:00Z", generation: 1 } as const
const CRASHED = { state: "crashed", exitCode: 1, restarts: 3, reason: "It kept stopping.", retryable: false, generation: 1 } as const

const PROJECT: ReviewShellProject = {
  id: PROJECT_ID,
  slug: "demo",
  name: "Demo",
  access: "public-link",
  publicLinksEnabled: true,
  serveDomain: "apps.desde.localhost",
  capability: "the-key",
  capabilityRequired: true,
  shellOrigin: "http://desde.localhost:3100",
  prototypeOrigin: ORIGIN,
  mode: "subdomain",
  serve: "server",
  process: { state: "starting", generation: 1 },
  range: null,
  deploymentId: VERSION.id,
  version: VERSION,
}

function Page({ user }: { user: { id: string; role: string } }): ReactNode {
  useFetchOverride(
    routeTable({
      "GET /api/v1/me": ok({ user: { ...user, email: "p@example.test", displayName: "P", avatarUrl: "", provider: "email", createdAt: "" }, authEnabled: true, signInUrl: null }),
      [`GET /api/v1/projects/${PROJECT_ID}/comments`]: ok({ comments: [] }),
      [`GET /api/v1/projects/${PROJECT_ID}/participants`]: ok({ participants: [] }),
      [`GET /api/v1/projects/${PROJECT_ID}/deployments`]: ok({ deployments: [] }),
      [`GET /api/v1/projects/${PROJECT_ID}`]: ok({ id: PROJECT_ID, name: "Demo" }),
      [`GET /api/v1/working-versions/${VERSION.id}/log`]: ok({ log: "npm error missing script: dev" }),
    }),
  )
  return <ReviewShell project={PROJECT} />
}

/** What the version's own stream sends. */
function send(process: object, version: Partial<WorkingVersionSummary> = {}): void {
  act(() => {
    for (const source of openEventSources(`/working-versions/${VERSION.id}/stream`)) {
      source.dispatch("origin", {
        mode: "subdomain",
        origin: ORIGIN,
        serve: "server",
        process,
        deploymentId: VERSION.id,
        capabilityRequired: true,
        version: { ...VERSION, process, ...version },
      })
    }
  })
}

/** What the prototype says when the reader goes to another of its pages. */
function goTo(iframe: HTMLIFrameElement | null, url: string): void {
  const event = new MessageEvent("message", {
    data: { source: "desde-bridge", type: "ROUTE_CHANGED", payload: { url } },
    origin: ORIGIN,
  })
  Object.defineProperty(event, "source", { value: iframe?.contentWindow })
  act(() => void window.dispatchEvent(event))
}

const sendList = (versions: WorkingVersionSummary[]): void =>
  act(() => {
    for (const source of openEventSources(`/projects/${PROJECT_ID}/working-versions/stream`)) {
      source.dispatch("versions", { versions, unavailable: null, main: { branch: "main", state: "built", pushedAt: null }, branches: [] })
    }
  })

describe("a working version on the project page", () => {
  beforeEach(() => installFakeEventSource())
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it("opens with the reader's key, also in a project anyone with the link can open", () => {
    const { container } = render(<Page user={{ id: "u-ana", role: "viewer" }} />)
    expect(container.querySelector("iframe")?.getAttribute("src")).toBe(`${ORIGIN}/?~c=the-key`)
  })

  it("doesn't cover the page that says why the version isn't on screen", () => {
    render(<Page user={{ id: "u-ana", role: "viewer" }} />)
    // Nothing here fires the frame's load event. It is lost when the frame loads before the page's own code runs.
    expect(screen.queryByTestId("prototype-loader")).not.toBeNull()
    send(CRASHED)
    expect(screen.queryByTestId("prototype-loader")).toBeNull()
    send({ state: "starting", generation: 2 })
    expect(screen.queryByTestId("prototype-loader")).not.toBeNull()
    send({ state: "stopped" }, { waitingForMemory: true })
    expect(screen.queryByTestId("prototype-loader")).toBeNull()
  })

  it("follows its own stream, so it stays current after everything is on GitHub and it leaves the list", () => {
    render(<Page user={{ id: "u-ana", role: "viewer" }} />)
    sendList([])
    send(CRASHED, { uncommittedFiles: 0 })
    expect(screen.getByTestId("version-notice").textContent).toContain("This version isn't running.")
    send(RUNNING, { uncommittedFiles: 0 })
    expect(screen.queryByTestId("version-notice")).toBeNull()
  })

  it("keeps the frame when it stops for good, because the frame says why, and never offers a rebuild", async () => {
    const { container } = render(<Page user={{ id: "u-mo", role: "editor" }} />)
    send(RUNNING)
    send(CRASHED)
    expect(container.querySelector("iframe")).not.toBeNull()
    expect(screen.queryByTestId("crashed-rebuild")).toBeNull()
    fireEvent.click(await screen.findByRole("button", { name: "View log" }))
    expect(await screen.findByText("npm error missing script: dev")).toBeTruthy()
  })

  it("loads the version again when a paused one runs again, so the page never shows old work", () => {
    const { container } = render(<Page user={{ id: "u-ana", role: "viewer" }} />)
    send(RUNNING)
    const before = container.querySelector("iframe")
    send({ state: "stopped" })
    expect(screen.getByTestId("version-notice").textContent).toBe("Paused. Reload to start.")
    expect(container.querySelector("iframe")).toBe(before)
    send({ ...RUNNING, since: "2026-12-21T15:10:00Z" })
    expect(container.querySelector("iframe")).not.toBe(before)
  })

  it("says that it starts only while an older copy is on screen, because otherwise the frame says it", () => {
    const { container } = render(<Page user={{ id: "u-ana", role: "viewer" }} />)
    const STARTING = { state: "starting", generation: 2 }
    const notice = () => screen.queryByTestId("version-notice")?.textContent ?? null
    expect(notice()).toBeNull()
    send(RUNNING)
    send({ state: "stopped" })
    send(STARTING)
    expect(notice()).toBe("Starting")
    // The reader opened another page in the paused prototype, so the frame now has the page that says it.
    fireEvent.load(container.querySelector("iframe")!)
    expect(notice()).toBeNull()
  })

  it("never says that it is paused when the reader has just opened or reloaded the page, because that starts it", () => {
    render(<Page user={{ id: "u-ana", role: "viewer" }} />)
    send({ state: "stopped" }, { pausedFor: "memory" })
    expect(screen.queryByTestId("version-notice")).toBeNull()
  })

  it("says that it is paused, also when the prototype loaded before the page knew that it runs", () => {
    const { container } = render(<Page user={{ id: "u-ana", role: "viewer" }} />)
    fireEvent.load(container.querySelector("iframe")!)
    send(RUNNING)
    send({ state: "stopped" })
    expect(screen.getByTestId("version-notice").textContent).toBe("Paused. Reload to start.")
  })

  it("says that it starts while the frame still says why it couldn't run", () => {
    const { container } = render(<Page user={{ id: "u-ana", role: "viewer" }} />)
    const before = container.querySelector("iframe")
    send(CRASHED)
    send({ state: "starting", generation: 2 })
    expect(screen.getByTestId("version-notice").textContent).toBe("Starting")
    send({ ...RUNNING, generation: 2 })
    expect(container.querySelector("iframe")).not.toBe(before)
  })

  it("shows the page that waits for memory in place of old work, and no notice", () => {
    const { container } = render(<Page user={{ id: "u-ana", role: "viewer" }} />)
    send(RUNNING)
    const before = container.querySelector("iframe")
    send({ state: "stopped" }, { waitingForMemory: true })
    const waiting = container.querySelector("iframe")
    expect(waiting).not.toBe(before)
    expect(screen.queryByTestId("version-notice")).toBeNull()
    send({ ...RUNNING, since: "2026-12-21T15:10:00Z" })
    expect(container.querySelector("iframe")).toBe(waiting)
  })

  it("stays on the reader's page when a paused version runs again", () => {
    const { container } = render(<Page user={{ id: "u-ana", role: "viewer" }} />)
    const frame = () => container.querySelector("iframe")
    send(RUNNING)
    goTo(frame(), `${ORIGIN}/workspaces?tab=all`)
    expect(screen.getByTestId("rail-page-path").textContent).toBe("/workspaces?tab=all")
    // Moving inside the prototype must not load the frame again.
    expect(frame()?.getAttribute("src")).toBe(`${ORIGIN}/?~c=the-key`)
    send({ state: "stopped" })
    expect(frame()?.getAttribute("src")).toBe(`${ORIGIN}/?~c=the-key`)
    send({ ...RUNNING, since: "2026-12-21T15:10:00Z" })
    expect(frame()?.getAttribute("src")).toBe(`${ORIGIN}/workspaces?~c=the-key&tab=all`)
  })

  it("does not say that anyone with the link can view it", async () => {
    render(<Page user={{ id: "u-mo", role: "admin" }} />)
    // The account menu shows once the page knows who is reading, which is also when the notice would.
    await waitFor(() => expect(screen.getByTestId("account-menu")).toBeTruthy())
    expect(screen.queryByTestId("public-notice")).toBeNull()
  })

  it("holds a connection for the list only while the menu is open", async () => {
    render(<Page user={{ id: "u-ana", role: "viewer" }} />)
    const lists = () => openEventSources(`/projects/${PROJECT_ID}/working-versions/stream`).length
    expect(lists()).toBe(1)
    sendList([VERSION])
    expect(lists()).toBe(0)
    fireEvent.keyDown(screen.getByRole("button", { name: "Choose a branch" }), { key: "Enter" })
    await screen.findByRole("menuitem", { name: /feature-x/ })
    expect(lists()).toBe(1)
  })
})
