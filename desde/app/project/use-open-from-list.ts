"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { DOMRectJSON } from "@/types/bridge"
import type { PinClick } from "./use-viewer-bridge"

/** After its page has loaded, the prototype needs a moment to draw what the pin is on. */
const DRAWN_MS = 200
/** Without an answer for this long, the comment opens beside its row. */
const NO_ANSWER_MS = 5000
/** How often to ask where the pin is, until it has stopped moving. */
const ASK_EVERY_MS = 150
/** An answer takes 350 ms. What comes later than this is a click on the pin, which looks the same. */
const ANSWER_MS = 700

export interface OpenFromListOptions {
  /** The prototype is on screen and answers. */
  isReady: boolean
  /** The page it shows, as comments name it, or null until it has said so. */
  framePage: string | null
  pinClick: PinClick | null
  navigate(page: string): void
  highlightComment(commentId: string): void
  /** Opens the comment at its pin, or beside its row when it has none. */
  show(commentId: string, pin: DOMRectJSON | null): void
}

function isSamePlace({ pinRect: a }: PinClick, { pinRect: b }: PinClick): boolean {
  return Math.abs(a.left - b.left) <= 1 && Math.abs(a.top - b.top) <= 1
}

/**
 * A comment clicked in the list opens at its pin, as if the pin was clicked.
 * The prototype goes to the comment's page first when it shows another one.
 *
 * It opens once, when the prototype has scrolled to it and two answers in a row
 * have the same place. Opening it beside the list first made it jump. Without a place it opens beside its row, so it can still be
 * read: what it was on is gone, or the prototype doesn't answer.
 */
export function useOpenFromList(options: OpenFromListOptions): {
  /** The comment that was clicked and isn't open yet. */
  openingId: string | null
  open(commentId: string, page: string | undefined): void
} {
  const { isReady, framePage, pinClick, navigate, highlightComment, show } = options
  const [opening, setOpening] = useState<{ id: string; page: string; isAway: boolean } | null>(null)
  const askedAt = useRef(new Map<string, number>())
  const lastAnswer = useRef<PinClick | null>(null)
  const handled = useRef<PinClick | null>(null)

  const finish = useCallback(
    (id: string, pin: DOMRectJSON | null) => {
      setOpening(null)
      show(id, pin)
    },
    [show],
  )

  const open = useCallback(
    (id: string, page: string | undefined) => {
      if (!isReady || page === undefined) {
        finish(id, null)
        return
      }
      lastAnswer.current = null
      const isAway = page !== framePage
      setOpening({ id, page, isAway })
      if (isAway) navigate(page)
    },
    [isReady, framePage, navigate, finish],
  )

  useEffect(() => {
    if (opening === null || framePage !== opening.page) return
    const { id, isAway } = opening
    let timer: ReturnType<typeof setTimeout>
    const ask = (): void => {
      askedAt.current.set(id, Date.now())
      highlightComment(id)
      timer = setTimeout(ask, ASK_EVERY_MS)
    }
    timer = setTimeout(ask, isAway ? DRAWN_MS : 0)
    return () => clearTimeout(timer)
  }, [opening, framePage, highlightComment])

  useEffect(() => {
    if (opening === null) return
    const timer = setTimeout(() => finish(opening.id, null), NO_ANSWER_MS)
    return () => clearTimeout(timer)
  }, [opening, finish])

  // Before the browser paints, or the comment shows in the wrong place first.
  useLayoutEffect(() => {
    if (pinClick === null || handled.current === pinClick) return
    handled.current = pinClick
    const { commentId, pinRect } = pinClick
    if (Date.now() - (askedAt.current.get(commentId) ?? -Infinity) < ANSWER_MS) {
      const before = lastAnswer.current
      lastAnswer.current = pinClick
      // Another one was clicked since, or this one is open already.
      const isLate = opening?.id !== commentId
      if (isLate || before?.commentId !== commentId || !isSamePlace(before, pinClick)) return
    }
    // `pinClick` is a message from the prototype, which `useViewerBridge` keeps as state.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    finish(commentId, pinRect.width === 0 ? null : pinRect)
  }, [pinClick, opening, finish])

  return { openingId: opening?.id ?? null, open }
}
