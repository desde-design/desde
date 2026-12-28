"use client"

import { useEffect, useRef, useState } from "react"
import type { LaptopState } from "../../server/working-versions/service"
import { useRouterRefresh } from "./use-router-refresh"

/**
 * Asks for the page again when its link shows something else than what the page
 * was rendered with. Both are the one word from `server/serve/shown.ts`.
 *
 * It waits while a comment is open, because a half-written one is only in the page.
 */
export function useFollowLink(rendered: string | undefined, now: string | null, isCommentOpen: boolean): void {
  const refresh = useRouterRefresh()
  const asked = useRef<string | null>(null)
  useEffect(() => {
    if (now === null || rendered === undefined || now === rendered) {
      asked.current = null
      return
    }
    if (asked.current === now || isCommentOpen) return
    asked.current = now
    refresh()
  }, [rendered, now, isCommentOpen, refresh])
}

/** What a link shows now, and where the reader's laptop is, for a page without a prototype in it. */
export function useShown(projectId: string, branch?: string): { shown: string | null; laptop: LaptopState | null } {
  const [shown, setShown] = useState<string | null>(null)
  const [laptop, setLaptop] = useState<LaptopState | null>(null)
  useEffect(() => {
    if (typeof EventSource === "undefined") return
    const query = branch === undefined ? "" : `?branch=${encodeURIComponent(branch)}`
    const source = new EventSource(`/api/v1/projects/${encodeURIComponent(projectId)}/prototype-origin/stream${query}`)
    source.addEventListener("shown", (event) => setShown(JSON.parse((event as MessageEvent<string>).data) as string))
    source.addEventListener("laptop", (event) => setLaptop(JSON.parse((event as MessageEvent<string>).data) as LaptopState | null))
    return () => source.close()
  }, [projectId, branch])
  return { shown, laptop }
}
