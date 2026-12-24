"use client"

import { useState } from "react"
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
import { branchHref } from "../../server/serve/branch-link"
import { ConnectDialog } from "../connect/connect-steps"
import { pushedText, versionSummary, type WorkingVersionList, type WorkingVersionSummary } from "./working-versions"

export interface VersionMenuProps {
  slug: string
  list: WorkingVersionList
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
 * every other branch, the newest change first (X38). A branch with unpushed
 * work shows that work, because its link does too.
 */
function linesOf(slug: string, { main, versions, branches }: WorkingVersionList, current: string | null): Line[] {
  const pushed = new Set([main, ...branches].map(({ branch }) => branch))
  const own = versions.filter(
    (version) => version.uncommittedFiles > 0 || version.unpushedCommits > 0 || !pushed.has(version.branch),
  )
  const isOwn = (branch: string | null): boolean => own.some((version) => version.branch === branch)
  const ownLine = (version: WorkingVersionSummary): Line => ({
    name: version.branch,
    says: `Your work · ${versionSummary(version)}`,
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
      href: `/project/${encodeURIComponent(slug)}`,
      isOpen: current === null || (current === main.branch && !isOwn(current)),
    },
    ...own.filter((version) => version.branch === main.branch).map(ownLine),
    ...others.sort((a, b) => b.at.localeCompare(a.at)).map(({ line }) => line),
  ]
}

const UPLOAD = "Latest upload"

/** Menu items are `Link`s: a plain link loads the whole page, which forgets the screen the reader is on (X32). */
export function VersionMenu({ slug, list, current, onOpenChange }: VersionMenuProps) {
  const [connecting, setConnecting] = useState(false)
  return (
    <>
      <DropdownMenu onOpenChange={onOpenChange}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="xs" className="min-w-0" aria-label="Choose a branch">
            <span className="truncate">{current ?? list.main.branch ?? UPLOAD}</span>
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72">
          {linesOf(slug, list, current).map((line) => (
            <DropdownMenuItem key={line.href} asChild>
              <Link href={line.href} prefetch={false} aria-current={line.isOpen ? "page" : undefined}>
                <span className="min-w-0">
                  <span className="block truncate">{line.name}</span>
                  <span className="block text-xs text-muted-foreground">{line.says}</span>
                </span>
              </Link>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          {list.unavailable === null ? (
            <DropdownMenuItem onSelect={() => setConnecting(true)}>Connect Claude Code</DropdownMenuItem>
          ) : (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">{list.unavailable}</p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {/* Outside the menu, which closes when an item is chosen. */}
      <ConnectDialog open={connecting} onOpenChange={setConnecting} />
    </>
  )
}
