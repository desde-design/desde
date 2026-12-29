"use client"

import { useState, useSyncExternalStore } from "react"
import { Callout } from "@/components/blocks/callout"
import { CommandChip } from "@/components/blocks/command-chip"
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
import type { SyncProblemText } from "@/lib/sync-problem"
import { failureMessage, fetchJson } from "../api-client"
import { readClosedSyncNotes, saveClosedSyncNotes } from "./closed-sync-notes"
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

/** Text with code between backticks. A command gets a button to copy it. */
function WithCode({ text }: { text: string }) {
  return text.split("`").map((part, i) =>
    i % 2 === 0 ? (
      part
    ) : part.startsWith("/desde:") ? (
      <CommandChip key={i} command={part} />
    ) : (
      <code key={i} className="font-mono text-code break-words">
        {part}
      </code>
    ),
  )
}

const MAX_NAMES = 5

function SyncProblemNote({ problem: { heading, text, files, fix } }: { problem: SyncProblemText }) {
  // "and 1 more" would take the same room as the name.
  const names = files.length > MAX_NAMES + 1 ? files.slice(0, MAX_NAMES) : files
  return (
    <div className="flex min-w-0 flex-col gap-1 break-words">
      <p className="font-semibold">{heading}</p>
      <div className="flex flex-col gap-1.5 font-normal text-foreground">
        <p>
          <WithCode text={text} />
        </p>
        {names.length > 0 ? (
          <ul className="flex list-disc flex-col gap-0.5 pl-4">
            {names.map((file) => (
              <li key={file}>
                <code className="font-mono text-code break-words">{file}</code>
              </li>
            ))}
            {names.length < files.length ? <li>and {files.length - names.length} more</li> : null}
          </ul>
        ) : null}
        <p>
          <WithCode text={fix} />
        </p>
      </div>
    </div>
  )
}

const never = (): (() => void) => () => undefined

export interface VersionNoticeProps {
  version: WorkingVersionSummary
  /** The page in the prototype's place says that it starts. */
  frameSaysStarting?: boolean
  className?: string
}

export function VersionNotice({ version, frameSaysStarting, className }: VersionNoticeProps) {
  const [log, setLog] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The server doesn't know the reader's time zone, so only the browser writes a time.
  const inBrowser = useSyncExternalStore(never, () => true, () => false)
  const [closed, setClosed] = useState(() => readClosedSyncNotes(version.id))
  const notice = inBrowser ? versionNotice(version, clock, { frameSaysStarting, closed }) : null

  function closeNote(problemId: string): void {
    // Another tab may have closed a note too. A problem that is over never comes back under its id.
    const all = new Set([...readClosedSyncNotes(version.id), ...closed, problemId])
    const next = version.problems.map(({ id }) => id).filter((id) => all.has(id))
    setClosed(next)
    saveClosedSyncNotes(version.id, next)
  }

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

  if (notice === null) return null
  if (typeof notice !== "string") {
    return (
      <Callout className={className} tone="warning" onDismiss={() => closeNote(notice.id)} data-testid="version-notice">
        <SyncProblemNote problem={notice} />
      </Callout>
    )
  }
  const failed = !version.waitingForMemory && (version.installFailed !== null || version.process.state === "crashed")
  const hasOpenProblem = version.problems.some(({ id }) => !closed.includes(id))
  return (
    <Callout className={className} tone={failed || hasOpenProblem ? "warning" : "info"} data-testid="version-notice">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 break-words">{notice}</span>
        {failed ? (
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
