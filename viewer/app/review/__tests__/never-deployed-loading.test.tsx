// @vitest-environment jsdom

/**
 * The page must not say "Never deployed" before it knows who is reading it.
 * A manager saw that for a moment before "The first build is running".
 */

import { afterEach, expect, it, vi } from "vitest"
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import { NeverDeployed } from "../[slug]/never-deployed"

const PROJECT = {
  id: "p1",
  slug: "checkout",
  name: "Checkout",
  activeDeploymentId: null,
  access: "all-members" as const,
}

/** Answers `/me` only when told to; every other request stays open. */
function holdCurrentUser() {
  let answer: (body: unknown) => void = () => {}
  const me = new Promise<unknown>((resolve) => {
    answer = resolve
  })
  vi.stubGlobal("fetch", (url: RequestInfo | URL) =>
    String(url).includes("/api/v1/me") ? me.then((body) => Response.json(body)) : new Promise<Response>(() => {}),
  )
  return (role: string) =>
    answer({
      authEnabled: true,
      signInUrl: null,
      user: { id: "u1", provider: "github", email: "a@example.com", displayName: "A", avatarUrl: "", role, createdAt: "" },
    })
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it("shows a loader, not 'Never deployed', while the reader's role is loading", async () => {
  const answerAs = holdCurrentUser()
  render(<NeverDeployed project={PROJECT} />)
  expect(screen.queryByText("Never deployed")).toBeNull()
  expect(screen.getByText("Loading")).toBeTruthy()

  answerAs("viewer")
  await waitFor(() => expect(screen.getByText("Never deployed")).toBeTruthy())
  expect(screen.queryByText("Loading")).toBeNull()
})

it("goes from the loader to the build states for a manager, with nothing in between", async () => {
  const answerAs = holdCurrentUser()
  const { container } = render(<NeverDeployed project={PROJECT} />)
  const seen: string[] = [container.textContent ?? ""]
  const watch = new MutationObserver(() => seen.push(container.textContent ?? ""))
  watch.observe(container, { childList: true, subtree: true, characterData: true })

  answerAs("editor")
  await new Promise((resolve) => setTimeout(resolve, 50))
  watch.disconnect()
  expect(seen.join("\n")).not.toContain("Never deployed")
  expect(screen.getByText("Loading")).toBeTruthy()
})
