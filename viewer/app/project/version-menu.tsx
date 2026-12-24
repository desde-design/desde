"use client"

import { useState } from "react"
import { ChevronDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { branchHref } from "../../server/serve/branch-link"
import { ConnectDialog } from "../connect/connect-steps"
import { versionSummary, type WorkingVersionList } from "./working-versions"

export interface VersionMenuProps {
  slug: string
  list: WorkingVersionList
  /** The branch whose link is open, or null for the project's own link. */
  current: string | null
  onOpenChange?: (open: boolean) => void
}

/**
 * Everything of a project this person can open: what was last pushed to the
 * main branch, their own unpushed work, and the other pushed branches. A branch
 * with unpushed work is there once, because its link shows that work.
 */
export function VersionMenu({ slug, list, current, onOpenChange }: VersionMenuProps) {
  const [connecting, setConnecting] = useState(false)
  const { main, unavailable } = list
  const pushed = new Set([...list.branches, ...(main === null ? [] : [main])])
  const own = list.versions.filter(
    (version) => version.uncommittedFiles > 0 || version.unpushedCommits > 0 || !pushed.has(version.branch),
  )
  const others = list.branches.filter((branch) => !own.some((version) => version.branch === branch))
  const mainName = main ?? "Latest upload"
  const isMainOpen = current === null || (current === main && !own.some((version) => version.branch === main))
  return (
    <>
      <DropdownMenu onOpenChange={onOpenChange}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="xs" className="min-w-0" aria-label="Choose a branch">
            <span className="truncate">{current ?? mainName}</span>
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72">
          <DropdownMenuItem asChild>
            <a href={`/project/${encodeURIComponent(slug)}`} aria-current={isMainOpen ? "page" : undefined}>
              {mainName}
            </a>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Not pushed</DropdownMenuLabel>
          {own.map((version) => (
            <DropdownMenuItem key={version.id} asChild>
              <a href={branchHref(slug, version.branch)} aria-current={version.branch === current ? "page" : undefined}>
                <span className="min-w-0">
                  <span className="block truncate">{version.branch}</span>
                  <span className="block text-xs text-muted-foreground">{versionSummary(version, pushed.has(version.branch))}</span>
                </span>
              </a>
            </DropdownMenuItem>
          ))}
          {unavailable !== null || own.length === 0 ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">
              {unavailable ?? "Your work that is not on GitHub yet shows here when you use Claude Code in this repo."}
            </p>
          ) : null}
          {others.length > 0 ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>Pushed</DropdownMenuLabel>
              {others.map((branch) => (
                <DropdownMenuItem key={branch} asChild>
                  <a href={branchHref(slug, branch)} aria-current={branch === current ? "page" : undefined}>
                    <span className="truncate">{branch}</span>
                  </a>
                </DropdownMenuItem>
              ))}
            </>
          ) : null}
          {unavailable === null ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setConnecting(true)}>Connect Claude Code</DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {/* Outside the menu, which closes when an item is chosen. */}
      <ConnectDialog open={connecting} onOpenChange={setConnecting} />
    </>
  )
}
