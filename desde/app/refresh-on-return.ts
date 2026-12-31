"use client"

/**
 * Re-read GitHub state when the reader comes back to this tab.
 *
 * Mo, 2026-09-10: "once we notice that the tab is selected after sending them
 * out to do the github app, we refresh the credentials."
 *
 * ## What this is for, and what it cannot do
 *
 * GitHub opens in another tab, and nothing tells this page what happened
 * there. Without this, the page kept what it had read before the reader left,
 * and the only way out was reloading.
 *
 * It reads what the SERVER knows. Which accounts and repositories a person can
 * reach is saved while they sign in (`server/shared/github/caller-installations.ts`),
 * so a change on GitHub shows up here once that person has signed in again. The
 * trip in the other tab does that (`github-access-flow.ts`). It does not when
 * somebody only adds repositories to an App that is installed already, or when
 * the App was made before Desde asked GitHub for a sign-in after an install.
 * Then the texts on the page say to check again.
 *
 * ## Why a pure decision plus a thin hook
 *
 * The same split `readGithubAccess` and `decideInitialFlowMode` use in
 * this directory. A listener that fires and correctly declines to do anything
 * is indistinguishable from a listener that is silently broken, and browser
 * events are the least pleasant thing in this codebase to drive from a test.
 * The decision is a function; the hook only wires events to it.
 */

import { useCallback, useEffect, useRef } from "react"

/**
 * How long after one refresh before another may run.
 *
 * The events below fire more often than a reader actually goes anywhere:
 * `focus` lands on every click back into the window, including the one that
 * dismisses an OS notification. Without a floor, a reader who alt-tabs while
 * reading would issue a burst of requests they did not ask for.
 *
 * Three seconds is short enough that a genuine trip to GitHub and back is
 * never inside it — the fastest possible round trip is several page loads on
 * someone else's servers.
 */
export const RETURN_REFRESH_MIN_INTERVAL_MS = 3_000

export interface ReturnRefreshState {
  /**
   * The reader was actually away: this tab was hidden, or the window lost
   * focus, at some point since the last refresh.
   *
   * The gate that makes this a "came back" signal rather than a "clicked
   * something" one. A `focus` event with nothing before it is not a return.
   */
  wasAway: boolean
  /**
   * This panel makes these requests for this reader at all.
   *
   * False for a reader who is signed out or cannot manage: the panel never
   * fetched the data, so there is nothing to bring up to date and a request
   * would only earn a 401.
   */
  active: boolean
  /**
   * A write is in flight. Refetching under one would race the reload that
   * follows it, and the reader would watch fields change under a spinner for
   * no reason they could name.
   */
  busy: boolean
  /** `Date.now()` when this hook last refreshed, or null if it never has. */
  lastRefreshedAt: number | null
  now: number
}

export function shouldRefreshOnReturn(state: ReturnRefreshState): boolean {
  if (!state.wasAway) return false
  if (!state.active) return false
  if (state.busy) return false
  if (state.lastRefreshedAt === null) return true
  return state.now - state.lastRefreshedAt >= RETURN_REFRESH_MIN_INTERVAL_MS
}

export interface UseRefreshOnReturnArgs {
  /** See {@link ReturnRefreshState.active}. */
  active: boolean
  /** See {@link ReturnRefreshState.busy}. */
  busy: boolean
  /** Re-read whatever went stale while the reader was away. */
  refresh: () => void
}

/**
 * Runs `refresh` when the reader returns to this tab, at most once every
 * {@link RETURN_REFRESH_MIN_INTERVAL_MS}.
 *
 * Both events are listened for, because neither one alone covers leaving:
 *
 * - `visibilitychange` is the tab being switched away from and back. It does
 *   NOT fire when the whole browser window goes behind another application —
 *   the tab is still the visible one in a window nobody is looking at.
 * - `focus` / `blur` on the window covers that second case, and fires far
 *   more loosely, which is what the interval floor is for.
 *
 * `refresh` is held in a ref rather than listed as a dependency. The
 * listeners must not be torn down and re-added on every render — a caller
 * naturally passes a closure over its own fetches, and re-subscribing on each
 * of those state changes is how a return event gets dropped between the
 * removal and the add.
 */
export function useRefreshOnReturn({ active, busy, refresh }: UseRefreshOnReturnArgs): void {
  const refreshRef = useRef(refresh)
  // The flags travel the same way, for the same reason: read at event time,
  // never re-subscribed on.
  const activeRef = useRef(active)
  const busyRef = useRef(busy)

  /*
   * Written in an effect with NO dependency array, not during render.
   * Assigning to `ref.current` while rendering is a lint error here
   * (`react-hooks/refs`) and it earns the rule: React may render a component
   * without committing it, so a render-time write can publish a value from
   * work that was thrown away.
   *
   * No array means "after every render", which is what keeps these current.
   * The gap it leaves is the instant between commit and this effect, and no
   * event can land in it: the values below change only as a result of the
   * reader acting, and the browser cannot deliver a focus event in the middle
   * of React's own commit.
   */
  useEffect(() => {
    refreshRef.current = refresh
    activeRef.current = active
    busyRef.current = busy
  })

  const wasAwayRef = useRef(false)
  const lastRefreshedAtRef = useRef<number | null>(null)

  const onReturn = useCallback(() => {
    const now = Date.now()
    if (
      !shouldRefreshOnReturn({
        wasAway: wasAwayRef.current,
        active: activeRef.current,
        busy: busyRef.current,
        lastRefreshedAt: lastRefreshedAtRef.current,
        now,
      })
    ) {
      // The away flag is cleared either way. A return that was declined —
      // because a save was running, say — is still a return, and leaving the
      // flag set would fire the refresh on the next unrelated click instead.
      wasAwayRef.current = false
      return
    }
    wasAwayRef.current = false
    lastRefreshedAtRef.current = now
    refreshRef.current()
  }, [])

  useEffect(() => {
    if (typeof document === "undefined") return

    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") {
        wasAwayRef.current = true
        return
      }
      onReturn()
    }
    const onBlur = (): void => {
      wasAwayRef.current = true
    }

    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("blur", onBlur)
    window.addEventListener("focus", onReturn)
    return () => {
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("blur", onBlur)
      window.removeEventListener("focus", onReturn)
    }
  }, [onReturn])
}
