/**
 * The trip to GitHub that gives Desde access to repositories.
 *
 * It happens in a tab of its own, so the page it started from stays where it
 * was (Mo, 2026-12-29):
 *
 *     button → new tab: GitHub sign-in → /github-access
 *            → nothing to connect yet? → GitHub's page → /github-access
 *
 * The first tab reads the list again when the person comes back to it
 * (`refresh-on-return.ts`). In a browser that has only one tab, the access
 * page leads back instead (`rememberTripStart`).
 *
 * **Why it starts with a sign-in.** Which accounts and repositories a person
 * can reach is read while they sign in, and their GitHub token is never stored
 * (`server/auth/github-auth-provider.ts`). So signing in is the only way to
 * read it again. It also means that somebody who has access already is not
 * sent to install the App a second time.
 */

import type { GithubInstallationView } from "./project-repo-utils"

const GITHUB_ACCESS_PATH = "/github-access"

/** Sends the person on to GitHub when there is nothing to connect. */
export const CHECK_PARAM = "check"
/** The account the trip is about, when it is about one. */
export const ACCOUNT_PARAM = "account"

/**
 * Signs in again and ends on the access page.
 *
 * `goOn` sends the person on to GitHub's own page when there is still nothing
 * to connect. Without it the access page only says what it found.
 */
function githubSignInHref(goOn: boolean, installationId: number | null): string {
  const params = new URLSearchParams()
  if (goOn) params.set(CHECK_PARAM, "1")
  if (installationId !== null) params.set(ACCOUNT_PARAM, String(installationId))
  const query = params.toString()
  const next = query ? `${GITHUB_ACCESS_PATH}?${query}` : GITHUB_ACCESS_PATH
  return `/api/v1/auth/github?next=${encodeURIComponent(next)}`
}

/** What a "Connect GitHub access" button opens, in a new tab. */
export const githubAccessHref = (installationId: number | null = null): string =>
  githubSignInHref(true, installationId)

/** What "Check again" on the access page opens, in the same tab. */
export const githubCheckAgainHref = (installationId: number | null = null): string =>
  githubSignInHref(false, installationId)

/** The account id in the address, or `null` for anything that is not one. */
export function parseAccountParam(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^[0-9]+$/.test(raw)) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

const TRIP_START_KEY = "desde:github-trip-start"

/**
 * Notes which page a trip to GitHub starts from. Call it in the click.
 *
 * Every link asks for a new tab, but some browsers have only one and open the
 * link in it (the browser inside the Claude app, measured 2026-12-31). The
 * page is gone then, and the trip has to end with a way back to it.
 *
 * Session storage belongs to one tab. So the note is there at the end of the
 * trip exactly when the trip happened in the tab where it started.
 */
export function rememberTripStart(): void {
  try {
    window.sessionStorage.setItem(TRIP_START_KEY, window.location.href)
  } catch {
    // Storage is switched off. The access page then has no way back to offer.
  }
}

/** The page where the trip in this tab started, or `null` in a new tab. */
export function readTripStart(): string | null {
  if (typeof window === "undefined") return null
  try {
    const href = window.sessionStorage.getItem(TRIP_START_KEY)
    return href?.startsWith(`${window.location.origin}/`) ? href : null
  } catch {
    return null
  }
}

/** Puts `name` in the address bar without a navigation, so a reload or a way back opens the same thing. */
export function setUrlParam(name: string, value: string): void {
  const url = new URL(window.location.href)
  url.searchParams.set(name, value)
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`)
}

/**
 * Takes `names` off the address bar without a navigation, leaving everything
 * else in the query untouched.
 *
 * `replaceState` rather than a router push: these parameters open a dialog or
 * start something once, so Back must not do it again.
 */
export function clearUrlParams(...names: string[]): void {
  if (typeof window === "undefined") return
  const url = new URL(window.location.href)
  if (!names.some((name) => url.searchParams.has(name))) return
  for (const name of names) url.searchParams.delete(name)
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`)
}

/**
 * The page that INSTALLS this App on an account, or `null` when the slug is
 * unknown. Not `https://github.com/settings/installations`, which only lists
 * what is installed already.
 */
export function githubInstallUrl(appSlug: string | null): string | null {
  if (!appSlug) return null
  return `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new`
}

export interface GithubAccessState {
  /** False when this server has no GitHub App. */
  configured: boolean
  appSlug: string | null
  /** The accounts this person can reach, or `null` while they load. */
  installations: readonly GithubInstallationView[] | null
  /** True when GitHub's answer at sign-in was not saved, so the list says nothing. */
  stale: boolean
  /** The account the trip is about. */
  installationId: number | null
  /** That account's repositories, or `null` while they load. */
  repos: readonly unknown[] | null
}

/** What the access page shows. */
export type GithubAccessResult =
  | { kind: "wait" }
  | { kind: "not-configured" }
  | { kind: "unknown" }
  /** `account` is the account that shares no repositories, or `null` when no account has the App. */
  | { kind: "nothing"; account: string | null; githubUrl: string | null }
  | { kind: "ready"; accounts: string[]; githubUrl: string | null }

/**
 * What the last sign-in found, as a pure function.
 *
 * - A stale list means "not known", not "nothing": sending somebody to install
 *   an App that they may have already would be wrong.
 * - The page for an account comes from GitHub (`htmlUrl`). It differs between
 *   a person and an organization, and Desde does not know which one it is. The
 *   install page, where one picks the account again, is the fallback.
 */
export function readGithubAccess(state: GithubAccessState): GithubAccessResult {
  if (state.installations === null) return { kind: "wait" }
  if (!state.configured) return { kind: "not-configured" }
  if (state.stale) return { kind: "unknown" }

  const installUrl = githubInstallUrl(state.appSlug)
  if (state.installations.length === 0) return { kind: "nothing", account: null, githubUrl: installUrl }

  const account = state.installations.find((i) => i.id === state.installationId)
  const githubUrl = account?.htmlUrl ?? installUrl
  if (account) {
    if (state.repos === null) return { kind: "wait" }
    if (state.repos.length === 0) return { kind: "nothing", account: account.accountLogin, githubUrl }
  }
  return { kind: "ready", accounts: state.installations.map((i) => i.accountLogin), githubUrl }
}
