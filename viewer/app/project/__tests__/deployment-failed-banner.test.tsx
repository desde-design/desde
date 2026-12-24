// @vitest-environment jsdom

/**
 * MOD-122 S0: the review page says when the latest deployment failed.
 *
 * Everyone who can open the project sees it. Only the link's words depend on
 * the role: "what went wrong" is the log, which Viewers are not shown.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ReactNode } from "react"
import {
  ok,
  routeTable,
  useFetchOverride,
  type FetchOverrideResult,
} from "@/components/gallery/fetch-override"
import { NeverDeployed } from "../[slug]/never-deployed"
import { ReviewShell, type ReviewShellProject } from "../[slug]/review-shell"
import { PROTOTYPE_ORIGIN } from "./fake-bridge-frame"
import { installFakeEventSource, openEventSources } from "./fake-event-source"

const PROJECT_ID = "proj-failed"
const DAY = 24 * 60 * 60 * 1000

const PROJECT: ReviewShellProject = {
  id: PROJECT_ID,
  slug: "checkout",
  name: "Checkout",
  access: "all-members",
  publicLinksEnabled: true,
  serveDomain: null,
  capability: null,
  shellOrigin: "https://viewer.example.com",
  prototypeOrigin: PROTOTYPE_ORIGIN,
  mode: "loopback",
  serve: "static",
  range: null,
}

const EDITOR = {
  user: {
    id: "u1",
    email: "ed@example.com",
    displayName: "Ed",
    role: "editor",
    status: "active",
    provider: "github",
    providerUserId: "1",
    avatarUrl: "",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  authEnabled: true,
}

function deployment(id: string, status: "deployed" | "failed" | "building") {
  return {
    id,
    status,
    commitSha: null,
    commitMessage: `Change ${id}`,
    buildLog: `log of ${id}`,
    steps: null,
    warnings: null,
    createdAt: new Date().toISOString(),
  }
}

/** What `GET …/deployments` answers. A test replaces it to make the list move. */
let rows: ReturnType<typeof deployment>[] = []
/** And with `?deployment=d-branch`, on top of those. */
let linkedRows: ReturnType<typeof deployment>[] = []
let repoConfig: unknown = null
let me: { user: typeof EDITOR.user | null; authEnabled: boolean } = EDITOR

function Routes({ children }: { children: ReactNode }): ReactNode {
  const base = `GET /api/v1/projects/${PROJECT_ID}`
  const routes: Record<string, FetchOverrideResult | (() => FetchOverrideResult)> = {
    [`${base}/comments`]: ok({ comments: [] }),
    [`${base}/members`]: ok({ members: [] }),
    [`${base}/participants`]: ok({ participants: [] }),
    [`${base}/deployments`]: () => ok({ deployments: rows }),
    [base]: () => ok({ id: PROJECT_ID, slug: "checkout", name: "Checkout", repoConfig, activeDeploymentId: "live" }),
    "GET /api/v1/github/installations": ok({ configured: false, installations: [] }),
    "GET /api/v1/me": ok(me),
  }
  const table = routeTable(routes)
  useFetchOverride({
    match: table.match,
    respond: (url, init) =>
      url.endsWith("/deployments?deployment=d-branch")
        ? ok({ deployments: [...linkedRows, ...rows] })
        : table.respond(url, init),
  })
  return children
}

function renderShell(props: { initialDeploymentId?: string | null } = {}) {
  return render(
    <Routes>
      <ReviewShell project={PROJECT} {...props} />
    </Routes>,
  )
}

function sendFailure(failure: { deploymentId: string; liveVersionCreatedAt: string | null } | null): void {
  act(() => {
    for (const source of openEventSources("/prototype-origin/stream")) {
      source.dispatch("deployment-failure", failure)
    }
  })
}

const failed = (deploymentId: string, ageMs = 3 * DAY) => ({
  deploymentId,
  liveVersionCreatedAt: new Date(Date.now() - ageMs).toISOString(),
})

const banner = () => screen.queryByTestId("deployment-failed-banner")

beforeEach(() => {
  installFakeEventSource()
  localStorage.clear()
  rows = [deployment("live", "deployed")]
  repoConfig = null
  me = EDITOR
  window.history.replaceState(null, "", "/project/checkout")
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("the failed-deployment banner", () => {
  it.each([
    ["a Viewer", { ...EDITOR, user: { ...EDITOR.user, role: "viewer" } }],
    ["someone with a public link", { user: null, authEnabled: true }],
  ])("does not promise the reason to %s", async (_who, who) => {
    me = who
    renderShell()
    sendFailure(failed("d1"))
    await waitFor(() =>
      expect(banner()?.textContent).toBe(
        "The latest deployment failed. This is still the version from 3 days ago. See the deployment",
      ),
    )
  })

  it("is absent until the server says a deployment failed, then appears without a reload", async () => {
    renderShell()
    expect(banner()).toBeNull()
    sendFailure(null)
    expect(banner()).toBeNull()

    sendFailure(failed("d1"))
    await waitFor(() =>
      expect(banner()?.textContent).toBe(
        "The latest deployment failed. This is still the version from 3 days ago. See what went wrong",
      ),
    )
  })

  it("says 'from a moment ago' for a version under a minute old", () => {
    renderShell()
    sendFailure(failed("d1", 5_000))
    expect(banner()?.textContent).toContain("This is still the version from a moment ago.")
  })

  it("goes away when a deployment succeeds", () => {
    renderShell()
    sendFailure(failed("d1"))
    expect(banner()).not.toBeNull()
    sendFailure(null)
    expect(banner()).toBeNull()
  })

  it("ignores a body it cannot read", () => {
    renderShell()
    sendFailure(failed("d1"))
    sendFailure({ nonsense: true } as never)
    expect(banner()).not.toBeNull()
  })

  it("is hidden while the panel is collapsed, like the other banners", () => {
    renderShell()
    sendFailure(failed("d1"))
    fireEvent.click(screen.getByTestId("collapse-rail"))
    expect(banner()).toBeNull()
    fireEvent.click(screen.getByTestId("expand-rail"))
    expect(banner()).not.toBeNull()
  })

  it("stays closed for that failure after a reload, and shows again for a new one", () => {
    const first = renderShell()
    sendFailure(failed("d1"))
    fireEvent.click(within(banner()!).getByRole("button", { name: "Dismiss" }))
    expect(banner()).toBeNull()
    first.unmount()

    renderShell()
    sendFailure(failed("d1"))
    expect(banner()).toBeNull()
    sendFailure(failed("d2"))
    expect(banner()).not.toBeNull()
  })

  it("still closes when storage is blocked, until the reload", () => {
    const blocked = () => {
      throw new Error("blocked")
    }
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked, clear: () => {} })
    const first = renderShell()
    sendFailure(failed("d1"))
    fireEvent.click(within(banner()!).getByRole("button", { name: "Dismiss" }))
    expect(banner()).toBeNull()
    first.unmount()

    renderShell()
    sendFailure(failed("d1"))
    expect(banner()).not.toBeNull()
  })
})

describe("See what went wrong", () => {
  it("opens the Deployments tab with that deployment's details", async () => {
    rows = [deployment("d1", "failed"), deployment("live", "deployed")]
    renderShell()
    sendFailure(failed("d1"))
    fireEvent.click(await screen.findByText("See what went wrong"))

    expect((await screen.findByTestId("deployment-detail")).textContent).toContain("log of d1")
    expect(screen.getByTestId("rail-tab-deployments").getAttribute("data-state")).toBe("active")
  })

  it("reloads the list when the tab was already open and does not have it yet, and can be opened twice", async () => {
    renderShell({ initialDeploymentId: "live" })
    await screen.findByTestId("deployment-detail")
    fireEvent.click(screen.getByText("Close", { selector: "button" }))

    rows = [deployment("d1", "failed"), ...rows]
    sendFailure(failed("d1"))
    for (let i = 0; i < 2; i += 1) {
      fireEvent.click(await screen.findByText("See what went wrong"))
      expect((await screen.findByTestId("deployment-detail")).textContent).toContain("log of d1")
      fireEvent.click(screen.getByText("Close", { selector: "button" }))
      await waitFor(() => expect(screen.queryByTestId("deployment-detail")).toBeNull())
    }
  })
})

describe("a link from the email, ?deployment={id}", () => {
  // The list has the main branch's builds. A branch's build is asked for by id.
  it.each(["a project", "a project with nothing built yet"])("opens a failed build of a branch, on %s", async (which) => {
    rows = [deployment("live", "deployed")]
    linkedRows = [deployment("d-branch", "failed")]
    repoConfig = { owner: "acme", name: "checkout", branch: "main" }
    if (which === "a project") renderShell({ initialDeploymentId: "d-branch" })
    else {
      rows = []
      render(
        <Routes>
          <NeverDeployed project={{ ...PROJECT, activeDeploymentId: null } as never} initialDeploymentId="d-branch" />
        </Routes>,
      )
    }
    expect((await screen.findByTestId("deployment-detail")).textContent).toContain("log of d-branch")
  })

  it("opens that deployment's details, and closing them drops the parameter", async () => {
    rows = [deployment("d1", "failed"), deployment("live", "deployed")]
    window.history.replaceState(null, "", "/project/checkout?deployment=d1")
    renderShell({ initialDeploymentId: "d1" })

    expect((await screen.findByTestId("deployment-detail")).textContent).toContain("log of d1")
    fireEvent.click(screen.getByText("Close", { selector: "button" }))
    await waitFor(() => expect(screen.queryByTestId("deployment-detail")).toBeNull())
    expect(window.location.search).toBe("")
  })

  it("shows the Deployments tab and no dialog for an id that is not there", async () => {
    renderShell({ initialDeploymentId: "gone" })
    await screen.findByTestId("deployment-live")
    expect(screen.queryByTestId("deployment-detail")).toBeNull()
  })
})

describe("a project whose first deployment failed", () => {
  it("is titled 'The first deployment failed'", async () => {
    rows = [deployment("d1", "failed")]
    repoConfig = { owner: "acme", name: "checkout", branch: "main" }
    render(
      <Routes>
        <NeverDeployed project={{ ...PROJECT, activeDeploymentId: null } as never} />
      </Routes>,
    )
    expect(await screen.findByText("The first deployment failed")).not.toBeNull()
  })

  it("opens the deployment the email linked to, not the newest one, over that page", async () => {
    rows = [deployment("d2", "failed"), deployment("d1", "failed")]
    repoConfig = { owner: "acme", name: "checkout", branch: "main" }
    window.history.replaceState(null, "", "/project/checkout?deployment=d1")
    render(
      <Routes>
        <NeverDeployed project={{ ...PROJECT, activeDeploymentId: null } as never} initialDeploymentId="d1" />
      </Routes>,
    )
    expect((await screen.findByTestId("deployment-detail")).textContent).toContain("log of d1")
    fireEvent.click(screen.getByText("Close", { selector: "button" }))
    await waitFor(() => expect(screen.queryByTestId("deployment-detail")).toBeNull())
    expect(window.location.search).toBe("")
  })
})
