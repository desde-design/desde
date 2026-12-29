"use client"

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react"
import { branchHref } from "../../server/branches/link"
import type { LocalState } from "../../server/drafts/service"
import { useRouterReplace } from "./use-router-refresh"

/** A page that went along with the local computer. */
interface Move {
  from: { branch: string; href: string }
  to: string
}

/** The last change that the open pages of a project know of. */
interface Seen {
  slug: string
  at: number
  /** Which start of the server said it. */
  since: string
}

/** A change that this page didn't go to, because a comment was open. */
type Missed = NonNullable<LocalState["changed"]>

/** The page of a branch. The project's own page has none. */
interface Place {
  slug: string
  branch: string | undefined
}

interface Remembered<T> {
  read(): T | null
  write(value: T): void
}

interface Memory {
  lastSeen: Remembered<Seen>
  lastPlace: Remembered<Place>
  move: Move | null
  setMove(move: Move | null): void
  missed: Missed | null
  setMissed(missed: Missed | null): void
  /** True on a page that the reader went to by themselves, so they know that it shows another branch. */
  isPicked: boolean
  setIsPicked(isPicked: boolean): void
  closed: Closed
  setClosed(slug: string, branch: string | null): void
  /** The text of the note on screen, or nothing. */
  announced: string
  setAnnounced(text: string): void
}

/** The branch the note was closed on, per project. */
type Closed = Readonly<Record<string, string>>

const Context = createContext<Memory | null>(null)
const CLOSED = "desde:local-notes-closed"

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

function remember<T>(): Remembered<T> {
  let last: T | null = null
  return {
    read: () => last,
    write: (value) => {
      last = value
    },
  }
}

function useMemory(): Memory {
  const [lastSeen] = useState(() => remember<Seen>())
  const [lastPlace] = useState(() => remember<Place>())
  const [move, setMove] = useState<Move | null>(null)
  const [missed, setMissed] = useState<Missed | null>(null)
  const [isPicked, setIsPicked] = useState(false)
  const [closed, setClosedState] = useState(readClosed)
  const setClosed = useCallback((slug: string, branch: string | null) => {
    setClosedState((before) => closedWith(before, slug, branch))
    saveClosed(closedWith(readClosed(), slug, branch))
  }, [])
  const [announced, setAnnounced] = useState("")
  return { lastSeen, lastPlace, move, setMove, missed, setMissed, isPicked, setIsPicked, closed, setClosed, announced, setAnnounced }
}

/**
 * Sits in the project's layout: following opens another page, and a new build
 * makes the same page anew.
 *
 * It also announces the note, which never takes the focus. A screen reader
 * reads only what changes in a line it already knows, and the note itself is
 * new on every page.
 */
export function FollowLocalProvider({ children }: { children: ReactNode }) {
  const memory = useMemory()
  return (
    <Context value={memory}>
      {children}
      <div role="status" aria-live="polite" className="sr-only" data-testid="local-announcement">
        {memory.announced}
      </div>
    </Context>
  )
}

export interface LocalLine {
  text: string
  link: { href: string; label: string }
  close(): void
}

/** The local computer's last change, if this page doesn't know of it yet and shows another branch. */
function changeElsewhere(seen: Seen | null, local: LocalState | null): LocalState["changed"] {
  const changed = local?.changed ?? null
  return seen !== null && changed !== null && changed.at > seen.at && changed.branch !== local?.page ? changed : null
}

/**
 * Takes an open page to the branch where its reader's computer changes something,
 * whichever branch it shows, and gives the line that says so (decision 41). A
 * page that was loaded on another branch than the local computer's gets a line too.
 *
 * The server says where the last change was, and when. So a page goes along
 * once for each change, and a page the reader went back to stays until the next.
 *
 * An open comment cancels that, because a half-written one is only in the page.
 * The page stays, also once the comment is closed, and the line has the link.
 */
export function useFollowLocal(
  slug: string,
  branch: string | undefined,
  local: LocalState | null,
  isCommentOpen: boolean,
): LocalLine | null {
  const alone = useMemory()
  const { lastSeen, lastPlace, move, setMove, missed, setMissed, isPicked, setIsPicked, closed, setClosed, setAnnounced } =
    useContext(Context) ?? alone
  const closedOn = closed[slug] ?? null
  const replace = useRouterReplace()

  useEffect(() => {
    const before = lastPlace.read()
    lastPlace.write({ slug, branch })
    if (before?.slug === slug && before.branch === branch) return
    setMissed(null)
    if (before?.slug !== slug) return
    const hasFollowed = move !== null && move.to === branch
    setIsPicked(!hasFollowed)
    if (!hasFollowed) setMove(null)
  }, [slug, branch, lastPlace, move, setMove, setMissed, setIsPicked])

  useEffect(() => {
    if (local === null) return
    const { page, changed, since } = local
    const last = lastSeen.read()
    const before = last?.slug === slug ? last : null
    const next = changeElsewhere(before, local)
    lastSeen.write({ slug, since, at: Math.max(changed?.at ?? 0, before?.at ?? 0) })
    // A page that was just loaded shows what was asked for.
    if (before === null) return
    // The server has started again, which is like a page that was just loaded.
    if (before.since !== since) setIsPicked(false)
    if (next === null) return
    if (isCommentOpen) {
      setMove(null)
      setMissed(next)
      return
    }
    const href = branch === undefined ? `/projects/${encodeURIComponent(slug)}` : branchHref(slug, branch)
    setMove({ from: { branch: page, href }, to: next.branch })
    replace(branchHref(slug, next.branch))
  }, [slug, branch, local, isCommentOpen, lastSeen, setMove, setMissed, setIsPicked, replace])

  useEffect(() => {
    if (local !== null && closedOn !== null && closedOn !== local.page) setClosed(slug, null)
  }, [slug, local, closedOn, setClosed])

  let line: LocalLine | null = null
  if (local !== null && missed !== null && local.changed?.at === missed.at) {
    line = {
      text: `Your computer is working on branch ${missed.branch}.`,
      link: { href: branchHref(slug, missed.branch), label: `Open ${missed.branch}` },
      close: () => {
        setMissed(null)
        // Or the line below would take its place.
        setClosed(slug, local.page)
      },
    }
  } else if (move !== null && branch === move.to) {
    line = {
      text: `Your computer is working on branch ${move.to}, so this page opened it.`,
      link: { href: move.from.href, label: `Back to ${move.from.branch}` },
      close: () => setMove(null),
    }
  } else if (local !== null && !local.isCheckedOut && !isPicked && move === null && closedOn !== local.page) {
    line = {
      text: `Your computer is on branch ${local.on}.`,
      link: { href: branchHref(slug, local.on), label: `Open ${local.on}` },
      close: () => setClosed(slug, local.page),
    }
  }
  const text = line?.text ?? ""
  useEffect(() => setAnnounced(text), [text, setAnnounced])
  return line
}
