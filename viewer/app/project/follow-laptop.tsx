"use client"

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react"
import Link from "next/link"
import { Callout } from "@/components/blocks/callout"
import { branchHref } from "../../server/serve/branch-link"
import type { LaptopState } from "../../server/working-versions/service"
import { useRouterReplace } from "./use-router-refresh"

/** A page that went along with the laptop. */
interface Move {
  from: { branch: string; href: string }
  to: string
  hasArrived: boolean
}

type Seen = Pick<LaptopState, "page" | "isCheckedOut">

interface Memory {
  /** What the server last said about the laptop, on whichever page was open. */
  lastSeen: { read(): Seen | null; write(seen: Seen): void }
  move: Move | null
  setMove(move: Move | null): void
  closed: Closed
  setClosed(slug: string, branch: string | null): void
}

/** The branch the note was closed on, per project. */
type Closed = Readonly<Record<string, string>>

const Context = createContext<Memory | null>(null)
const CLOSED = "desde:laptop-notes-closed"

/** Storage can be blocked. The note then comes back after a reload. */
function readClosed(): Closed {
  try {
    const saved = typeof window === "undefined" ? null : window.sessionStorage.getItem(CLOSED)
    return saved === null ? {} : (JSON.parse(saved) as Closed)
  } catch {
    return {}
  }
}

function saveClosed(closed: Closed): void {
  try {
    window.sessionStorage.setItem(CLOSED, JSON.stringify(closed))
  } catch {
    // Closed until a reload.
  }
}

/** `closed` with the note of one project closed on `branch`, or open again. */
function closedWith(closed: Closed, slug: string, branch: string | null): Closed {
  const { [slug]: _, ...others } = closed
  return branch === null ? others : { ...others, [slug]: branch }
}

function createLastSeen(): Memory["lastSeen"] {
  let last: Seen | null = null
  return {
    read: () => last,
    write: (seen) => {
      last = seen
    },
  }
}

function useMemory(): Memory {
  const [lastSeen] = useState(createLastSeen)
  const [move, setMove] = useState<Move | null>(null)
  const [closed, setClosedState] = useState(readClosed)
  const setClosed = useCallback((slug: string, branch: string | null) => {
    setClosedState((before) => closedWith(before, slug, branch))
    saveClosed(closedWith(readClosed(), slug, branch))
  }, [])
  return { lastSeen, move, setMove, closed, setClosed }
}

/** Sits in the project's layout: following opens another page, and a new build makes the same page anew. */
export function FollowLaptopProvider({ children }: { children: ReactNode }) {
  return <Context value={useMemory()}>{children}</Context>
}

interface LaptopLine {
  text: string
  link: { href: string; label: string }
  close(): void
}

/**
 * Takes an open page along when its reader goes to another branch on their
 * laptop (X44), and gives the line that says so, or the note that the page
 * shows another branch than the laptop is on (X45).
 *
 * The server sends where the laptop is, not that it moved. So a page follows
 * only when its own branch was checked out a moment ago, and a page the reader
 * went back to stays.
 */
export function useFollowLaptop(slug: string, branch: string | undefined, laptop: LaptopState | null): LaptopLine | null {
  const alone = useMemory()
  const { lastSeen, move, setMove, closed, setClosed } = useContext(Context) ?? alone
  const closedOn = closed[slug] ?? null
  const replace = useRouterReplace()

  useEffect(() => {
    if (laptop === null) return
    const before = lastSeen.read()
    lastSeen.write(laptop)
    if (before?.page === laptop.page && before.isCheckedOut && !laptop.isCheckedOut) {
      const href = branch === undefined ? `/project/${encodeURIComponent(slug)}` : branchHref(slug, branch)
      setMove({ from: { branch: laptop.page, href }, to: laptop.on, hasArrived: false })
      // The next page belongs to the laptop too, also when the laptop is already gone again.
      lastSeen.write({ page: laptop.on, isCheckedOut: true })
      replace(branchHref(slug, laptop.on))
    }
  }, [slug, branch, laptop, lastSeen, setMove, replace])

  useEffect(() => {
    if (move === null) return
    if (branch === move.to && !move.hasArrived) setMove({ ...move, hasArrived: true })
    if (branch !== move.to && move.hasArrived) setMove(null)
  }, [branch, move, setMove])

  useEffect(() => {
    if (laptop !== null && closedOn !== null && closedOn !== laptop.page) setClosed(slug, null)
  }, [slug, laptop, closedOn, setClosed])

  if (move !== null && branch === move.to) {
    return {
      text: `Your laptop switched to branch ${move.to}, so this page did too.`,
      link: { href: move.from.href, label: `Back to ${move.from.branch}` },
      close: () => setMove(null),
    }
  }
  if (laptop === null || laptop.isCheckedOut || closedOn === laptop.page) return null
  if (move !== null && move.to === laptop.on) return null
  return {
    text: `Your laptop is on branch ${laptop.on}.`,
    link: { href: branchHref(slug, laptop.on), label: `Open ${laptop.on}` },
    close: () => setClosed(slug, laptop.page),
  }
}

export function LaptopNotice({ line, className }: { line: LaptopLine | null; className?: string }) {
  if (line === null) return null
  return (
    <Callout className={className} onDismiss={line.close} data-testid="laptop-notice">
      <span className="break-words">
        {line.text}{" "}
        <Link href={line.link.href} prefetch={false} className="underline underline-offset-2 hover:no-underline">
          {line.link.label}
        </Link>
      </span>
    </Callout>
  )
}
