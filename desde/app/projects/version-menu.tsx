"use client"

import { useRef, useState, type KeyboardEvent } from "react"
import Link from "next/link"
import { ChevronDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { branchHref } from "../../server/branches/link"
import { pushedText, draftSummary, type DraftList, type DraftSummary } from "./drafts"

export interface VersionMenuProps {
  slug: string
  list: DraftList
  /** The branch whose link is open, or null for the project's own link. */
  current: string | null
  onOpenChange?: (open: boolean) => void
}

interface Line {
  name: string
  says: string
  href: string
  isOpen: boolean
}

/**
 * Everything of a project this person can open, in one list: what was last
 * pushed to the main branch, their own unpushed work on it, and one line for
 * every other branch, the newest change first. The ones that aren't built yet
 * are last, by name. A branch with unpushed work shows that work, because its
 * link does too.
 */
function linesOf(slug: string, { main, versions, branches }: DraftList, current: string | null): Line[] {
  const pushed = new Set([main, ...branches].map(({ branch }) => branch))
  const own = versions.filter(
    (version) => version.uncommittedFiles > 0 || version.unpushedCommits > 0 || !pushed.has(version.branch),
  )
  const isOwn = (branch: string | null): boolean => own.some((version) => version.branch === branch)
  const ownLine = (version: DraftSummary): Line => ({
    name: version.branch,
    says: `Your work · ${draftSummary(version)}`,
    href: branchHref(slug, version.branch),
    isOpen: version.branch === current,
  })
  const others = [
    ...own
      .filter((version) => version.branch !== main.branch)
      .map((version) => ({ at: version.updatedAt, line: ownLine(version) })),
    ...branches
      .filter(({ branch }) => !isOwn(branch))
      .map((branch) => ({
        at: branch.pushedAt ?? "",
        line: {
          name: branch.branch,
          says: pushedText(branch),
          href: branchHref(slug, branch.branch),
          isOpen: branch.branch === current,
        },
      })),
  ]
  return [
    {
      name: main.branch ?? UPLOAD,
      says: pushedText(main),
      href: `/projects/${encodeURIComponent(slug)}`,
      isOpen: current === null || (current === main.branch && !isOwn(current)),
    },
    ...own.filter((version) => version.branch === main.branch).map(ownLine),
    ...others.sort((a, b) => b.at.localeCompare(a.at)).map(({ line }) => line),
  ]
}

const UPLOAD = "Latest upload"

/** The menu has a search field when it has more lines than this. */
const LINES_WITHOUT_SEARCH = 10

/** Menu items are `Link`s: a plain link loads the whole page, which forgets the screen the reader is on. */
export function VersionMenu({ slug, list, current, onOpenChange }: VersionMenuProps) {
  const [query, setQuery] = useState("")
  const field = useRef<HTMLInputElement>(null)
  const lines = linesOf(slug, list, current)
  const hasSearch = lines.length > LINES_WITHOUT_SEARCH
  const wanted = hasSearch ? query.trim().toLowerCase() : ""
  const found = lines.filter(({ name }) => name.toLowerCase().includes(wanted))

  /** The menu takes the keyboard for itself. What is typed belongs in the field, wherever the focus is. */
  const onKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!field.current || event.ctrlKey || event.metaKey || event.altKey) return
    const isInField = event.target === field.current
    if (event.key === "ArrowDown" && isInField) {
      event.preventDefault()
      event.currentTarget.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    } else if (event.key.length === 1 && (isInField || event.key !== " ")) {
      // The browser then types the letter into the field.
      field.current.focus()
      event.stopPropagation()
    }
  }

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        setQuery("")
        onOpenChange?.(open)
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="xs" className="min-w-0" aria-label="Choose a branch">
          <span className="truncate">{current ?? list.main.branch ?? UPLOAD}</span>
          <ChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72" onKeyDownCapture={onKeyDownCapture}>
        {hasSearch ? (
          <div className="sticky -top-1 z-10 -mx-1 -mt-1 bg-popover p-2">
            <Input
              ref={field}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Find a branch"
              aria-label="Find a branch"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        ) : null}
        {found.map((line) => (
          <DropdownMenuItem key={line.href} asChild>
            <Link href={line.href} prefetch={false} aria-current={line.isOpen ? "page" : undefined}>
              <span className="min-w-0">
                <span className="block truncate">{line.name}</span>
                <span className="block text-xs text-muted-foreground">{line.says}</span>
              </span>
            </Link>
          </DropdownMenuItem>
        ))}
        {found.length === 0 ? (
          <p className="px-2 py-1.5 text-xs text-muted-foreground">No branch has this in its name.</p>
        ) : null}
        {list.unavailable === null ? null : (
          <>
            <DropdownMenuSeparator />
            <p className="px-2 py-1.5 text-xs text-muted-foreground">{list.unavailable}</p>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
