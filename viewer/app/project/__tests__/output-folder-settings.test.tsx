// @vitest-environment jsdom

/**
 * The output folder is not asked for when a project is added, so a failed
 * deployment is how someone learns it needs setting. These follow that path:
 * the reason is on screen, and the field it names is one click away.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { DeploymentDetailDialog } from "../deployment-detail-dialog"
import { NeverDeployed } from "../[slug]/never-deployed"
import { installFakeEventSource } from "./fake-event-source"

const PROJECT = { id: "p1", slug: "checkout", name: "Checkout", activeDeploymentId: null, access: "all-members" as const }
const REASON = "More than one folder could be the finished site: a, b. Set Output folder in Repository settings to the right one."
const REPO = {
  installationId: 7,
  owner: "acme",
  name: "checkout",
  defaultBranch: "main",
  branch: "main",
  installCommand: "npm ci",
  buildCommand: "npm run build",
  outputDir: "",
  autoDeploy: true,
}
const STEPS = [{ name: "Publish", status: "failed" as const, startedAt: new Date().toISOString() }]
const FAILED = {
  id: "d1",
  status: "failed" as const,
  commitSha: null,
  commitMessage: "Version 2",
  buildLog: "the log",
  failureReason: REASON as string | null,
  steps: STEPS as typeof STEPS | null,
  warnings: null,
  createdAt: new Date().toISOString(),
}
const ME = {
  authEnabled: true,
  signInUrl: null,
  user: { id: "u1", provider: "github", email: "a@example.com", displayName: "A", avatarUrl: "", role: "editor", createdAt: "" },
}

const saved = vi.fn()
function Routes({ children }: { children: ReactNode }): ReactNode {
  const base = "/api/v1/projects/p1"
  useFetchOverride(
    routeTable({
      "GET /api/v1/me": ok(ME),
      "GET /api/v1/github/installations": ok({ configured: true, installations: [] }),
      [`GET ${base}/deployments`]: ok({ deployments: [FAILED] }),
      [`GET ${base}/members`]: ok({ members: [] }),
      [`GET ${base}`]: ok({ ...PROJECT, repoConfig: REPO, activeDeployment: null }),
      [`PUT ${base}/repo`]: () => {
        saved()
        return ok({ ...PROJECT, repoConfig: { ...REPO, outputDir: "a" } })
      },
    }),
  )
  return children
}

beforeEach(() => {
  installFakeEventSource()
  saved.mockClear()
  window.history.replaceState(null, "", "/project/checkout")
})
afterEach(cleanup)

describe("the first deployment failed", () => {
  it("says why, and opens the settings with the output folder in them", async () => {
    render(<Routes><NeverDeployed project={PROJECT} /></Routes>)
    expect(await screen.findByText(new RegExp(REASON.slice(0, 40)))).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Repository settings" }))
    const field = (await screen.findByLabelText("Output folder")) as HTMLInputElement
    expect(field.value).toBe("")
    expect(field.placeholder).toBe("Found automatically")

    fireEvent.change(field, { target: { value: "a" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    // Closed, with Try again waiting: saving does not deploy.
    await waitFor(() => expect(screen.queryByLabelText("Output folder")).toBeNull())
    expect(saved).toHaveBeenCalledOnce()
    expect(screen.getByTestId("first-deploy-button").textContent).toContain("Try again")
  })
})

describe("a failed deployment's details", () => {
  const open = vi.fn()
  const show = (over: Partial<typeof FAILED>, settings: (() => void) | undefined = open) =>
    render(
      <DeploymentDetailDialog deployment={{ ...FAILED, ...over }} isLive={false} onClose={() => {}} onOpenRepoSettings={settings} />,
    )
  const button = () => screen.queryByRole("button", { name: "Repository settings" })

  it("puts the reason above the log and offers the settings", () => {
    show({})
    expect(screen.getByTestId("failure-reason").textContent).toBe(REASON)
    fireEvent.click(button()!)
    expect(open).toHaveBeenCalledOnce()
  })

  it("offers no settings for an upload, and nothing to a reader who was not given the reason", () => {
    show({ steps: null })
    expect(button()).toBeNull()
    cleanup()
    show({ failureReason: undefined as never })
    expect(button()).toBeNull()
    expect(screen.queryByTestId("failure-reason")).toBeNull()
  })
})
