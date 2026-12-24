import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/blocks/empty-state"

/** Shown when every prototype here is served from one shared address, so unpushed work can't run. */
export function NoLiveAddress({ slug }: { slug: string }) {
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <EmptyState
        title="Unpushed work can't be shown here"
        description="It needs an address of its own, and every prototype on this server shares one. The build opens here after a push. An admin can set VIEWER_SERVE_DOMAIN to give each prototype its own address."
      >
        <Button asChild variant="outline">
          <a href={`/project/${encodeURIComponent(slug)}`}>Open the project</a>
        </Button>
      </EmptyState>
    </main>
  )
}
