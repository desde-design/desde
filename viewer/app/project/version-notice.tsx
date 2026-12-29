"use client"

import { useState, useSyncExternalStore } from "react"
import { Callout } from "@/components/blocks/callout"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { failureMessage, fetchJson } from "../api-client"
import { versionNotice, type WorkingVersionSummary } from "./working-versions"

/** "2:32 PM", with the day in front when it was not today. */
export function clock(iso: string, now = new Date()): string {
  const at = new Date(iso)
  const today = at.toDateString() === now.toDateString()
  return at.toLocaleString(undefined, {
    ...(today ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  })
}

const never = (): (() => void) => () => undefined

export interface VersionNoticeProps {
  version: WorkingVersionSummary
  /** The owner, Editors and Admins. The server checks it again. */
  canSeeLog: boolean
  className?: string
}

export function VersionNotice({ version, canSeeLog, className }: VersionNoticeProps) {
  const [log, setLog] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The server doesn't know the reader's time zone, so only the browser writes a time.
  const inBrowser = useSyncExternalStore(never, () => true, () => false)
  const text = inBrowser ? versionNotice(version, clock) : null

  async function loadLog(open: boolean): Promise<void> {
    if (!open) return
    setLog(null)
    setError(null)
    try {
      setLog((await fetchJson<{ log: string }>(`/api/v1/working-versions/${version.id}/log`)).log)
    } catch (failure) {
      setError(failureMessage(failure))
    }
  }

  if (text === null) return null
  const failed = version.installFailed !== null || version.process.state === "crashed"
  return (
    <Callout className={className} tone={failed || version.problem ? "warning" : "info"} data-testid="version-notice">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 break-words">{text}</span>
        {failed && canSeeLog ? (
          <Dialog onOpenChange={(open) => void loadLog(open)}>
            <DialogTrigger asChild>
              <Button variant="outline" size="xs">
                View log
              </Button>
            </DialogTrigger>
            <DialogContent size="2xl">
              <DialogHeader>
                <DialogTitle>Log for {version.branch}</DialogTitle>
                <DialogDescription>
                  {error ? (
                    <span role="alert" className="text-destructive">
                      {error}
                    </span>
                  ) : (
                    "What this version printed while it installed packages and ran."
                  )}
                </DialogDescription>
              </DialogHeader>
              {error ? null : (
                <pre className="max-h-96 overflow-auto rounded-md border bg-muted p-3 font-mono text-code whitespace-pre-wrap">
                  {log === null ? "Loading" : log || "Nothing yet"}
                </pre>
              )}
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="outline">Close</Button>
                </DialogClose>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        ) : null}
      </div>
    </Callout>
  )
}
