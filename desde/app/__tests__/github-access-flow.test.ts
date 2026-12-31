// @vitest-environment jsdom

/** The addresses of the trip to GitHub, and what the access page makes of the answer. */

import { afterEach, describe, expect, it } from "vitest"
import {
  clearUrlParams,
  githubAccessHref,
  githubCheckAgainHref,
  githubInstallUrl,
  parseAccountParam,
  readGithubAccess,
  type GithubAccessState,
} from "../github-access-flow"

const nextOf = (href: string): string => new URL(href, "http://desde.test").searchParams.get("next")!

describe("where the buttons go", () => {
  it("signs in first, and ends on the access page", () => {
    expect(new URL(githubAccessHref(), "http://desde.test").pathname).toBe("/api/v1/auth/github")
    expect(nextOf(githubAccessHref())).toBe("/github-access?check=1")
    expect(nextOf(githubAccessHref(42))).toBe("/github-access?check=1&account=42")
  })

  it("does not go on to GitHub from Check again, or the page could never say what it found", () => {
    expect(nextOf(githubCheckAgainHref())).toBe("/github-access")
    expect(nextOf(githubCheckAgainHref(42))).toBe("/github-access?account=42")
  })

  it("installs this App, and has nowhere to go without its name", () => {
    expect(githubInstallUrl("a b")).toBe("https://github.com/apps/a%20b/installations/new")
    expect(githubInstallUrl(null)).toBeNull()
  })
})

describe("parseAccountParam", () => {
  it.each([undefined, "", "0", "-1", "1.5", "abc", "7/../8", "99999999999999999999", ["7"]])("refuses %s", (raw) => {
    expect(parseAccountParam(raw)).toBeNull()
  })
  it("reads an id", () => expect(parseAccountParam("7")).toBe(7))
})

describe("readGithubAccess", () => {
  const acme = { id: 7, accountLogin: "acme", htmlUrl: "https://github.com/organizations/acme/settings/installations/7" }
  const mo = { id: 8, accountLogin: "mo", htmlUrl: null }
  const INSTALL = "https://github.com/apps/desde/installations/new"
  const read = (over: Partial<GithubAccessState>) =>
    readGithubAccess({
      configured: true,
      appSlug: "desde",
      installations: [acme, mo],
      stale: false,
      installationId: null,
      repos: null,
      ...over,
    })

  it("waits for the accounts", () => expect(read({ installations: null })).toEqual({ kind: "wait" }))

  it("says that there is no App", () =>
    expect(read({ configured: false, installations: [] })).toEqual({ kind: "not-configured" }))

  it("does not call a list that was never saved empty", () =>
    expect(read({ stale: true, installations: [] })).toEqual({ kind: "unknown" }))

  it("offers the install page when no account has the App", () =>
    expect(read({ installations: [] })).toEqual({ kind: "nothing", account: null, githubUrl: INSTALL }))

  it("is ready with an account", () =>
    expect(read({})).toEqual({ kind: "ready", accounts: ["acme", "mo"], githubUrl: INSTALL }))

  it("waits for the repositories of the account it is about", () =>
    expect(read({ installationId: 7 })).toEqual({ kind: "wait" }))

  it("offers that account's own page when it shares nothing", () =>
    expect(read({ installationId: 7, repos: [] })).toEqual({
      kind: "nothing",
      account: "acme",
      githubUrl: acme.htmlUrl,
    }))

  it("falls back to the install page when GitHub sent no page for the account", () =>
    expect(read({ installationId: 8, repos: [] })).toMatchObject({ kind: "nothing", githubUrl: INSTALL }))

  it("ignores an account that is gone", () => expect(read({ installationId: 99 }).kind).toBe("ready"))
})

describe("clearUrlParams", () => {
  afterEach(() => window.history.replaceState(null, "", "/"))

  it("takes off only what it is given, and keeps the rest", () => {
    window.history.replaceState(null, "", "/?connect=a&keep=1#c1")
    clearUrlParams("connect")
    expect(window.location.search).toBe("?keep=1")
    expect(window.location.hash).toBe("#c1")
  })

  it("adds no history entry", () => {
    window.history.replaceState(null, "", "/?connect=a")
    const before = window.history.length
    clearUrlParams("connect")
    expect(window.history.length).toBe(before)
  })
})
