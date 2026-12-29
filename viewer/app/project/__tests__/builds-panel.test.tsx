// @vitest-environment jsdom

/** The Builds tab. Pushes make builds, so it only repeats one that failed. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { fail, ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { DeploymentsPanel } from "../deployments-panel"
import type { ProjectDetail } from "../use-project-detail"
import { installFakeEventSource } from "./fake-event-source"

const build = (id: string, status: string) => ({
  id,
  status,
  commitSha: null,
  commitMessage: `Change ${id}`,
  buildLog: "",
  steps: null,
  warnings: null,
  createdAt: new Date().toISOString(),
})
const DETAIL: ProjectDetail = {
  activeDeploymentId: "live",
  repoConfig: { owner: "acme", name: "checkout", branch: "main" },
  webhooksReachable: true,
}

let rows: ReturnType<typeof build>[] | null
let asked: string[]
interface PageProps {
  role?: "editor" | "viewer"
  detail?: ProjectDetail
  branch?: string
  news?: number
}
function Page({ role = "editor", detail = DETAIL, branch, news = 0 }: PageProps): ReactNode {
  const base = "/api/v1/projects/p1"
  const table = routeTable({
    "GET /api/v1/me": ok({
      authEnabled: true,
      signInUrl: null,
      user: { id: "u1", provider: "github", email: "a@example.com", displayName: "A", avatarUrl: "", role, createdAt: "" },
    }),
    "GET /api/v1/github/installations": ok({ configured: true, installations: [] }),
    [`GET ${base}/deployments`]: () => (rows ? ok({ deployments: rows }) : fail(404, "Project not found")),
    [`POST ${base}/deployments/build`]: ok({ deploymentId: "again" }),
  })
  useFetchOverride({
    match: table.match,
    respond: (url, init) => {
      asked.push(`${init?.method ?? "GET"} ${url} ${String(init?.body ?? "")}`.trim())
      return table.respond(url.replace(/\?.*/, ""), init)
    },
  })
  return (
    <DeploymentsPanel
      projectId="p1"
      branch={branch}
      liveId="live"
      news={news}
      detail={detail}
      error={null}
      openDeploymentId={null}
      onOpenDeployment={() => {}}
      onCloseDeployment={() => {}}
      onOpenRepoSettings={() => {}}
    />
  )
}

const settle = () => act(() => new Promise((done) => setTimeout(done, 40)))
const UNREACHABLE = "GitHub can't tell this server about a push. It looks for new pushes when someone opens the project."

beforeEach(() => {
  installFakeEventSource()
  rows = [build("live", "deployed")]
  asked = []
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("starting a build", () => {
  it("has no button for it while the last build is fine", async () => {
    render(<Page />)
    expect(await screen.findByText("Built")).toBeTruthy()
    await settle()
    expect(screen.queryByRole("button", { name: /deploy|build it|try again/i })).toBeNull()
  })

  it("can try the failed build of a branch again", async () => {
    rows = [build("d2", "failed"), build("live", "deployed")]
    render(<Page branch="feature-x" />)
    const again = await screen.findByRole("button", { name: "Try again" })
    await waitFor(() => expect((again as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(again)
    await waitFor(() => expect(asked).toContain('POST /api/v1/projects/p1/deployments/build {"branch":"feature-x"}'))
  })

  it("doesn't offer that to a reader who can't build, or for a failure before the last build", async () => {
    rows = [build("d2", "failed")]
    render(<Page role="viewer" />)
    await settle()
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
    cleanup()
    rows = [build("live", "deployed"), build("d2", "failed")]
    render(<Page />)
    await settle()
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
  })
})

describe("what the tab says", () => {
  it("shows the builds of the branch whose link is open", async () => {
    render(<Page branch="feat/a b" />)
    expect(await screen.findByText("Change live")).toBeTruthy()
    expect(asked).toContain("GET /api/v1/projects/p1/deployments?branch=feat%2Fa+b")
    expect(screen.getByText("feat/a b")).toBeTruthy()
  })

  it("has no builds, and no error, for somebody's own branch that isn't pushed", async () => {
    rows = null
    render(<Page branch="mine" />)
    expect(await screen.findByText("Not built yet")).toBeTruthy()
    expect(screen.queryByText(/couldn't load/i)).toBeNull()
  })

  it("says how pushes are found only where GitHub can't reach the server", async () => {
    render(<Page detail={{ ...DETAIL, webhooksReachable: false }} />)
    expect(await screen.findByText(UNREACHABLE)).toBeTruthy()
    cleanup()
    for (const detail of [DETAIL, { ...DETAIL, repoConfig: null, webhooksReachable: false }]) {
      render(<Page detail={detail} />)
      await settle()
      expect(screen.queryByText(UNREACHABLE)).toBeNull()
      cleanup()
    }
  })

  it("shows a build that a push started while the tab is open", async () => {
    const { rerender } = render(<Page />)
    expect(await screen.findByText("Change live")).toBeTruthy()
    rows = [build("d2", "building"), ...(rows ?? [])]
    rerender(<Page news={1} />)
    expect(await screen.findByText("Change d2")).toBeTruthy()
  })
})
