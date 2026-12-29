import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/blocks/empty-state"

/** Shown when every prototype here is served from one shared address, so a working version has none. */
export function NoLiveAddress({ slug }: { slug: string }) {
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <EmptyState
        title="Working versions need their own address"
        description="An admin can set VIEWER_SERVE_DOMAIN to give each prototype one. The docs explain how."
      >
        <Button asChild variant="outline">
          <a href={`/project/${encodeURIComponent(slug)}`}>Open the deployed prototype</a>
        </Button>
      </EmptyState>
    </main>
  )
}
