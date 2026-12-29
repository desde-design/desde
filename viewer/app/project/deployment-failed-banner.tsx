"use client"

import type { MouseEvent } from "react"
import { Callout } from "@/components/blocks"
import { formatRelativeTime } from "@/lib/relative-time"
import type { DeploymentFailure } from "./use-live-prototype-origin"

/** "just now" is an answer to "when?", and does not follow "the version from". */
function versionAge(iso: string): string {
  const age = formatRelativeTime(iso)
  return age === "just now" ? "a moment ago" : age
}

/**
 * Says that the latest deployment failed and that an older version is what is
 * on screen (MOD-122). Everyone who can open the project sees it. Why it
 * failed is for the people who can fix it, so the link only offers that to
 * them.
 */
export function DeploymentFailedBanner({
  failure,
  canSeeReason,
  onOpen,
  onDismiss,
  className,
}: {
  failure: DeploymentFailure
  /** Whether the details it opens say why, and have the log. */
  canSeeReason: boolean
  /** Opens the failed deployment's details. */
  onOpen: () => void
  onDismiss: () => void
  className?: string
}) {
  function handleClick(event: MouseEvent): void {
    // Leave "open in a new tab" to the browser: the address works on its own.
    if (event.metaKey || event.ctrlKey || event.shiftKey) return
    event.preventDefault()
    onOpen()
  }

  return (
    <Callout
      /* Amber like the banners beside it, not red: what is on screen works. */
      tone="warning"
      className={className}
      onDismiss={onDismiss}
      data-testid="deployment-failed-banner"
    >
      The latest deployment failed.{" "}
      {failure.liveVersionCreatedAt
        ? `This is still the version from ${versionAge(failure.liveVersionCreatedAt)}. `
        : null}
      {/* A real link, so it runs on in the sentence like the links in the
          banners beside it. */}
      <a
        href={`?deployment=${encodeURIComponent(failure.deploymentId)}`}
        onClick={handleClick}
        className="underline underline-offset-2 hover:no-underline"
      >
        {canSeeReason ? "See what went wrong" : "See the deployment"}
      </a>
    </Callout>
  )
}
