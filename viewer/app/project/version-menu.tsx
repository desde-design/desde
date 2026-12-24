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
import { ConnectDialog } from "../connect/connect-steps"
import { versionHref } from "./version-link"
import { versionSummary, type WorkingVersionList, type WorkingVersionSummary } from "./working-versions"

export interface VersionMenuProps {
  slug: string
  list: WorkingVersionList
  /** The version on screen. Null for the deployed prototype. */
  current: Pick<WorkingVersionSummary, "id" | "branch" | "owner"> | null
  /** The button's text when no version is on screen. */
  label?: string
  onOpenChange?: (open: boolean) => void
}

/**
 * Switches between the deployed prototype and the reader's own working versions. Every entry is a normal link.
 * The last item opens the steps to connect Claude Code.
 */
export function VersionMenu({ slug, list, current, label = "Deployed", onOpenChange }: VersionMenuProps) {
  const [connecting, setConnecting] = useState(false)
  return (
    <>
      <DropdownMenu onOpenChange={onOpenChange}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="xs" className="min-w-0" aria-label="Choose a version">
            <span className="truncate">{current ? `${current.owner.name} · ${current.branch}` : label}</span>
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72">
          <DropdownMenuItem asChild>
            <a href={`/project/${encodeURIComponent(slug)}`} aria-current={current ? undefined : "page"}>
              Deployed
            </a>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Working versions</DropdownMenuLabel>
          {list.versions.map((version) => (
            <DropdownMenuItem key={version.id} asChild>
              <a href={versionHref(slug, version)} aria-current={version.id === current?.id ? "page" : undefined}>
                <span className="min-w-0">
                  <span className="block truncate">
                    {version.owner.name} · {version.branch}
                  </span>
                  <span className="block text-xs text-muted-foreground">{versionSummary(version)}</span>
                </span>
              </a>
            </DropdownMenuItem>
          ))}
          {list.unavailable !== null || list.versions.length === 0 ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">
              {list.unavailable ??
                "Your work that is not on GitHub yet shows here when you use Claude Code in this repo."}
            </p>
          ) : null}
          {list.unavailable === null ? (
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
