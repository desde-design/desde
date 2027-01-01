// @vitest-environment jsdom

/** GitHub opens in its own tab, and the Desde tab catches up when the person comes back. */

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { fail, ok, routeTable, useFetchOverride, type FetchOverrideResult } from "@/components/gallery/fetch-override"
import { GithubAccessSetupStep } from "../github-app-setup-card"
import { GithubAccess } from "../github-access/github-access"
import { readTripStart } from "../github-access-flow"
import { ProjectRepoPanel } from "../project-repo-panel"

const LIST = "/api/v1/settings/github/installations"
const REPOS = `${LIST}/7/repos`
const MANIFEST = "/api/v1/settings/github/manifest"
const acme = { id: 7, accountLogin: "acme", htmlUrl: "https://github.com/organizations/acme/settings/installations/7" }
const widget = { id: 1, owner: "acme", name: "widget", fullName: "acme/widget", private: false, defaultBranch: "main" }
const list = (...installations: object[]) => ok({ configured: true, appSlug: "desde", installations })

/** The answers now. A test changes them, as a trip to GitHub would. */
let answers: Record<string, FetchOverrideResult>

function Server({ children }: { children: ReactNode }): ReactNode {
  useFetchOverride({
    match: (url, init) => routeTable(answers).match(url, init),
    respond: (url, init) => routeTable(answers).respond(url, init),
  })
  return children
}

function comeBack(): void {
  act(() => {
    window.dispatchEvent(new Event("blur"))
    window.dispatchEvent(new Event("focus"))
  })
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  window.sessionStorage.clear()
  window.history.replaceState(null, "", "/")
})

describe("the repository dialog", () => {
  const user = { id: "u1", provider: "github", email: "a@example.com", displayName: "A", avatarUrl: "", role: "admin", createdAt: "" }
  const show = (installations: FetchOverrideResult, repos: object[] = []) => {
    answers = {
      "/api/v1/auth/me": ok({ user, authEnabled: true, signInUrl: "/api/v1/auth/github", emailSignInEnabled: false }),
      "/api/v1/projects/p1": ok({ repoConfig: null }),
      [LIST]: installations,
      [REPOS]: ok({ configured: true, repos }),
      [`${REPOS}/acme/widget/branches`]: ok({ configured: true, branches: [] }),
    }
    render(<Server><ProjectRepoPanel projectId="p1" /></Server>)
  }

  it("opens GitHub in a new tab, and shows the new account when the person is back", async () => {
    show(list())
    const link = await screen.findByRole("link", { name: /Connect GitHub access/ })
    expect(link.getAttribute("target")).toBe("_blank")
    screen.getByText("Desde can't see any repositories yet")

    answers[LIST] = list(acme)
    comeBack()
    expect(await screen.findByRole("radio", { name: /acme/ })).toBeTruthy()
  })

  it("offers the same trip when the saved list is missing", async () => {
    show(ok({ configured: true, appSlug: "desde", installations: [], installationsStale: true }))
    const link = await screen.findByRole("link", { name: /Refresh GitHub access/ })
    expect(link.getAttribute("target")).toBe("_blank")
  })

  it("shows new repositories of an account when the person is back", async () => {
    show(list(acme))
    fireEvent.click(await screen.findByRole("button", { name: "Next" }))
    const link = await screen.findByRole("link", { name: /Grant repo access/ })
    expect(link.getAttribute("target")).toBe("_blank")
    expect(link.getAttribute("href")).toContain(encodeURIComponent("account=7"))

    answers[REPOS] = ok({ configured: true, repos: [widget] })
    comeBack()
    expect(await screen.findByRole("radio", { name: /acme\/widget/ })).toBeTruthy()
    expect(screen.getByRole("link", { name: "Refresh GitHub access" }).getAttribute("target")).toBe("_blank")
  })

  it("keeps what was typed", async () => {
    show(list(acme), [widget])
    fireEvent.click(await screen.findByRole("button", { name: "Next" }))
    await screen.findByRole("radio", { name: /acme\/widget/ })
    fireEvent.click(screen.getByRole("button", { name: "Next" }))
    const build = await screen.findByLabelText("Build command")
    fireEvent.change(build, { target: { value: "npm run my-build" } })

    answers[REPOS] = ok({ configured: true, repos: [widget, { ...widget, id: 2, name: "other", fullName: "acme/other" }] })
    comeBack()
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect((screen.getByLabelText("Build command") as HTMLInputElement).value).toBe("npm run my-build")
  })
})

/**
 * Some browsers open every link in the same tab, whatever the page asks for.
 * The browser inside the Claude app does. There is no other tab to go back to
 * then, so the trip has to end with a way back.
 */
describe("a browser that has only one tab", () => {
  const signedIn = ok({ user: { id: "u1", provider: "github", email: "a@example.com", displayName: "A", avatarUrl: "", role: "admin", createdAt: "" }, authEnabled: true })
  const leave = (element: HTMLElement) => {
    // jsdom cannot open a page, and says so loudly.
    element.addEventListener("click", (event) => event.preventDefault())
    fireEvent.click(element)
  }

  it("offers the way back to the page where the trip started", async () => {
    window.history.replaceState(null, "", "/?connect=p1")
    answers = { "/api/v1/auth/me": signedIn, "/api/v1/projects/p1": ok({ repoConfig: null }), [LIST]: list() }
    const view = render(<Server><ProjectRepoPanel projectId="p1" /></Server>)
    leave(await screen.findByRole("link", { name: /Connect GitHub access/ }))
    view.unmount()

    window.history.replaceState(null, "", "/github-access")
    answers = { [LIST]: list(acme) }
    render(<Server><GithubAccess goOn={false} installationId={null} /></Server>)
    const back = await screen.findByRole("link", { name: "Go back" })
    expect(back.getAttribute("href")).toBe(`${window.location.origin}/?connect=p1`)
    expect(screen.queryByText(/Go back to the tab/)).toBeNull()
  })

  it("remembers the page when the trip starts with creating the App", async () => {
    window.history.replaceState(null, "", "/?connect=p1")
    answers = { [MANIFEST]: ok({ manifest: {}, state: "one" }) }
    render(<Server><GithubAccessSetupStep onBack={() => {}} /></Server>)
    fireEvent.submit((await screen.findByRole("button", { name: /Create GitHub App/ })).closest("form")!)
    expect(readTripStart()).toBe(`${window.location.origin}/?connect=p1`)
  })

  it("does not offer a way back in a new tab, which did not start the trip", async () => {
    answers = { [LIST]: list(acme) }
    render(<Server><GithubAccess goOn={false} installationId={null} /></Server>)
    await screen.findByText(/Go back to the tab this started from/)
    expect(screen.queryByRole("link", { name: "Go back" })).toBeNull()
  })

  it("ignores an address of another site", () => {
    window.sessionStorage.setItem("desde:github-trip-start", "https://example.com/")
    expect(readTripStart()).toBeNull()
  })
})

describe("the setup step", () => {
  it("creates the App in a new tab, and goes on once it exists", async () => {
    const onBack = vi.fn()
    answers = { [MANIFEST]: ok({ manifest: {}, state: "one" }) }
    render(<Server><GithubAccessSetupStep onBack={onBack} /></Server>)
    const form = (await screen.findByRole("button", { name: /Create GitHub App/ })).closest("form")!
    expect(form.target).toBe("_blank")

    answers[MANIFEST] = fail(409, "This server already has a GitHub App configured")
    comeBack()
    await waitFor(() => expect(onBack).toHaveBeenCalledOnce())
  })

  it("can try again after a trip that made no App, and keeps the organization", async () => {
    const onBack = vi.fn()
    answers = { [MANIFEST]: ok({ manifest: {}, state: "one" }) }
    render(<Server><GithubAccessSetupStep onBack={onBack} /></Server>)
    fireEvent.click(await screen.findByRole("radio", { name: /Organization/ }))
    fireEvent.change(screen.getByLabelText("Organization", { selector: "input" }), { target: { value: "acme" } })

    answers[MANIFEST] = ok({ manifest: {}, state: "two" })
    comeBack()
    const form = screen.getByRole("button", { name: /Create GitHub App/ }).closest("form")!
    await waitFor(() =>
      expect(form.getAttribute("action")).toBe("https://github.com/organizations/acme/settings/apps/new?state=two"),
    )
    expect(onBack).not.toHaveBeenCalled()
  })
})

describe("the access page", () => {
  const show = (props: { goOn: boolean; installationId?: number }) => {
    const go = vi.fn()
    render(<Server><GithubAccess goOn={props.goOn} installationId={props.installationId ?? null} go={go} /></Server>)
    return go
  }

  it("goes on to GitHub once when no account has the App", async () => {
    window.history.replaceState(null, "", "/github-access?check=1")
    answers = { [LIST]: list() }
    const go = show({ goOn: true })
    await waitFor(() => expect(go).toHaveBeenCalledWith("https://github.com/apps/desde/installations/new"))
    expect(go).toHaveBeenCalledOnce()
    expect(window.location.search).toBe("")
  })

  it("shows what is missing when it was not asked to go on", async () => {
    answers = { [LIST]: list() }
    const go = show({ goOn: false })
    await screen.findByText("Desde can't see the GitHub App on any account yet")
    expect(screen.getByRole("link", { name: "Check again" }).getAttribute("href")).toBe(
      `/api/v1/auth/github?next=${encodeURIComponent("/github-access")}`,
    )
    expect(go).not.toHaveBeenCalled()
  })

  it("goes to the account's own page when it shares no repositories", async () => {
    answers = { [LIST]: list(acme), [REPOS]: ok({ configured: true, repos: [] }) }
    const go = show({ goOn: true, installationId: 7 })
    await waitFor(() => expect(go).toHaveBeenCalledWith(acme.htmlUrl))
  })

  it("stops when there is access, and names the account", async () => {
    answers = { [LIST]: list(acme) }
    const go = show({ goOn: true })
    await screen.findByText("GitHub access is up to date")
    screen.getByText(/installed on acme\./)
    expect(go).not.toHaveBeenCalled()
  })

  it("does not send anybody to install an App when the list was not saved", async () => {
    answers = { [LIST]: ok({ configured: true, appSlug: "desde", installations: [], installationsStale: true }) }
    const go = show({ goOn: true })
    await screen.findByText("Couldn't read the access from GitHub")
    expect(go).not.toHaveBeenCalled()
  })

  it("offers another try when the server does not answer", async () => {
    answers = { [LIST]: fail(500) }
    show({ goOn: true })
    await screen.findByText("Couldn't check GitHub access")
    screen.getByRole("link", { name: "Check again" })
  })
})
