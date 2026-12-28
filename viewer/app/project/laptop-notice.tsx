"use client"

import { useRef, useSyncExternalStore, type ReactNode } from "react"
import Link from "next/link"
import { X } from "lucide-react"
import { Popper } from "radix-ui/internal"
import { Button } from "@/components/ui/button"
import type { LaptopLine } from "./follow-laptop"

/** From this width on, the note fits over the prototype, to the left of the side panel. */
const HAS_ROOM_BESIDE = "(min-width: 640px)"

function subscribe(onChange: () => void): () => void {
  const query = window.matchMedia(HAS_ROOM_BESIDE)
  query.addEventListener("change", onChange)
  return () => query.removeEventListener("change", onChange)
}

/** Where the note goes when it points at the branch menu in the side panel. */
export function useSideOfPanel(): "left" | "bottom" {
  const hasRoom = useSyncExternalStore(
    subscribe,
    () => window.matchMedia(HAS_ROOM_BESIDE).matches,
    () => true,
  )
  return hasRoom ? "left" : "bottom"
}

export interface LaptopNoticeProps {
  line: LaptopLine | null
  side: "left" | "bottom"
  /** What the note points at. */
  children: ReactNode
  /** For the box around `children`. */
  className?: string
}

/**
 * The note about the laptop's branch: a dark bubble that points at `children`
 * and stays until somebody closes it, or the branches match again.
 *
 * It only borrows Radix's positioning. A `Tooltip` or `Popover` that stays open
 * takes the Escape key from the dialogs and menus around it, and a `Popover`
 * keeps Tab inside itself. It isn't in a portal, so it comes right after
 * `children` for the keyboard. `FollowLaptopProvider` announces it.
 *
 * `z-50`: above the page, and below menus and dialogs, so an open branch menu
 * covers it.
 */
export function LaptopNotice({ line, side, children, className }: LaptopNoticeProps) {
  const anchor = useRef<HTMLDivElement>(null)
  const bubble = useRef<HTMLDivElement>(null)

  function close(): void {
    // The close button goes away, and the focus would go with it.
    if (bubble.current?.contains(document.activeElement)) anchor.current?.querySelector("button")?.focus()
    line?.close()
  }

  return (
    <Popper.Root>
      <Popper.Anchor ref={anchor} className={className}>
        {children}
      </Popper.Anchor>
      {line === null ? null : (
        <Popper.Content
          ref={bubble}
          role="note"
          side={side}
          align={side === "left" ? "center" : "start"}
          sideOffset={4}
          collisionPadding={8}
          arrowPadding={8}
          className="z-50 flex w-fit max-w-[min(18rem,var(--radix-popper-available-width))] animate-in items-start gap-2 rounded-md bg-foreground py-2 pr-2 pl-3 text-sm text-background shadow-md fade-in-0 zoom-in-95"
          data-testid="laptop-notice"
        >
          <span className="min-w-0 flex-1 break-words">
            {line.text}{" "}
            {/* `inline-block` keeps the link on one line where it fits. */}
            {line.link === null ? null : (
              <Link
                href={line.link.href}
                prefetch={false}
                className="inline-block max-w-full underline underline-offset-2 hover:no-underline"
              >
                {line.link.label}
              </Link>
            )}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Dismiss"
            onClick={close}
            className="-mt-0.5 flex-none text-current hover:bg-background/20 hover:text-current"
          >
            <X />
          </Button>
          <Popper.Arrow className="fill-foreground" />
        </Popper.Content>
      )}
    </Popper.Root>
  )
}
