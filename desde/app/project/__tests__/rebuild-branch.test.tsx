// @vitest-environment jsdom

/** A crashed prototype on a branch's page is rebuilt from that branch. */

import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { PrototypeUnavailable } from "../[slug]/prototype-unavailable"
import { installFakeEventSource } from "./fake-event-source"

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }))

const bodies: unknown[] = []
function Page(): ReactNode {
  const base = "/api/v1/projects/p1/builds"
  const table = routeTable({
    "GET /api/v1/auth/me": ok({
      authEnabled: true,
      signInUrl: null,
      user: { id: "u1", provider: "github", email: "a@example.com", displayName: "A", avatarUrl: "", role: "editor", createdAt: "" },
    }),
    "GET /api/v1/settings/github/installations": ok({ configured: true, installations: [] }),
    "GET /api/v1/projects/p1/builds/d1/server-log": ok({ log: "it broke" }),
    [`GET ${base}`]: ok({ deployments: [] }),
    [`POST ${base}`]: ok({ deploymentId: "again" }),
  })
  useFetchOverride({
    match: table.match,
    respond: (url, init) => {
      if (init?.method === "POST") bodies.push(JSON.parse(String(init.body ?? "null")))
      return table.respond(url.replace(/\?.*/, ""), init)
    },
  })
  return (
    <PrototypeUnavailable
      embed={{ kind: "crashed", reason: "It stopped" }}
      projectId="p1"
      branch="feature-x"
      deploymentId="d1"
      canManage
      hasRepo
    />
  )
}

beforeEach(() => installFakeEventSource())
afterEach(cleanup)

it("rebuilds the branch whose page is open", async () => {
  render(<Page />)
  const rebuild = await screen.findByRole("button", { name: "Rebuild" })
  await waitFor(() => expect((rebuild as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(rebuild)
  await waitFor(() => expect(bodies).toEqual([{ branch: "feature-x" }]))
})
