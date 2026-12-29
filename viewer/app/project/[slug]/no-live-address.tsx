"use client"

import { useEffect, useRef } from "react"
import Link from "next/link"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/blocks/empty-state"
import { useRouterRefresh } from "../use-router-refresh"

/** Shown when every prototype here is served from one shared address, so unpushed work can't run. */
export function NoLiveAddress({ projectId, slug }: { projectId: string; slug: string }) {
  const refresh = useRouterRefresh()
  const latest = useRef(refresh)
  useEffect(() => {
    latest.current = refresh
  })
  useEffect(() => {
    if (typeof EventSource === "undefined") return
    // The branch has no stream of its own before its first build, so this asks again after any news of the project.
    const source = new EventSource(`/api/v1/projects/${encodeURIComponent(projectId)}/working-versions/stream`)
    const ask = () => latest.current()
    source.addEventListener("versions", ask)
    source.addEventListener("builds", ask)
    return () => source.close()
  }, [projectId])
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <EmptyState
        title="Unpushed work can't be shown here"
        description="It needs an address of its own, and every prototype on this server shares one. The build opens here after a push. An admin can set VIEWER_SERVE_DOMAIN to give each prototype its own address."
      >
        <Button asChild variant="outline">
          <Link href={`/project/${encodeURIComponent(slug)}`} prefetch={false}>
            Open the project
          </Link>
        </Button>
      </EmptyState>
    </main>
  )
}
