"use client"

import type { ReactNode } from "react"
import { CurrentUserProvider } from "./use-current-user"

/**
 * A client-component boundary so a Server Component `page.tsx` can wrap
 * several panels in one `CurrentUserProvider`, instead of each one calling
 * `useCurrentUser()` independently and firing its own `GET /api/v1/auth/me`.
 *
 * Originally added for the settings page: Tokens,
 * Members, Domain rules and Instance settings each fetched separately, four
 * requests for one page load. It lives outside `settings/` because the
 * dashboard also has two `useCurrentUser()` callers (`ProjectsList`'s
 * delete-affordance gating and `AccountMenu`) — the wrapper has no
 * settings-specific logic, so it's shared from here rather than duplicated.
 */
export function CurrentUserBoundary({ children }: { children: ReactNode }) {
  return <CurrentUserProvider>{children}</CurrentUserProvider>
}
