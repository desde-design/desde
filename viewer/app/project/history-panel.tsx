"use client"

import { useEffect, useState } from "react"
import { ChevronDown } from "lucide-react"
import { EmptyState, ProjectLoader } from "@/components/blocks"
import { Button } from "@/components/ui/button"
import { formatRelativeTime } from "@/lib/relative-time"
import { cn } from "@/lib/utils"
import type { WorkingVersionEntry } from "../../server/storage/types"
import type { ChangedFile, ChangedLine, ChangedLines } from "../../server/working-versions/changed-lines"
import { failureMessage, fetchJson } from "../api-client"
import { LoadFailure } from "../load-failure"

type Entry = Pick<WorkingVersionEntry, "id" | "commitSha" | "kind" | "createdAt" | "files" | "said" | "isStopped">
interface History {
  /** The version these are entries of, or null when there are none. */
  versionId: string | null
  entries: Entry[]
}

const KINDS: Record<Entry["kind"], string> = {
  claude: "Claude turn",
  hand: "Edited by hand",
  "hand-or-claude": "Edited by hand or by Claude",
  combined: "Combined",
}
/** How many file names a closed entry shows. */
const NAMES = 3
const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`

/**
 * The reader's own changes on the branch whose page is open, newest first. The
 * same on every page: also where the last build is on screen.
 */
export function HistoryPanel({
  projectId,
  branch,
  mark,
}: {
  projectId: string
  /** The branch whose link is open. Absent for the project's own link, which is about the main branch. */
  branch?: string
  /** Another value when the history changed, so an open list reads them again. */
  mark: string | null
}) {
  const [history, setHistory] = useState<History | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let isCancelled = false
    const query = branch === undefined ? "" : `?branch=${encodeURIComponent(branch)}`
    fetchJson<History>(`/api/v1/projects/${encodeURIComponent(projectId)}/history${query}`)
      .then((found) => {
        if (isCancelled) return
        setHistory(found)
        setError(null)
      })
      .catch((failure: unknown) => {
        if (!isCancelled) setError(failureMessage(failure))
      })
    return () => {
      isCancelled = true
    }
  }, [projectId, branch, mark])

  if (history === null) {
    return error ? (
      <LoadFailure size="sm" frame="panel" title="Couldn't load the history" description={error} />
    ) : (
      <ProjectLoader size={80} label="Loading" className="py-6" />
    )
  }
  const { versionId, entries } = history
  if (versionId === null || entries.length === 0) {
    return (
      <EmptyState
        size="sm"
        frame="panel"
        title="No changes yet"
        description="History lists your own changes on this branch."
      />
    )
  }
  return (
    <ul className="m-2 flex flex-col overflow-hidden rounded-md border border-border" data-testid="history-list">
      {entries.map((entry) => (
        <li key={entry.id} className="border-b border-border last:border-b-0">
          <HistoryEntry versionId={versionId} entry={entry} />
        </li>
      ))}
    </ul>
  )
}

function HistoryEntry({ versionId, entry }: { versionId: string; entry: Entry }) {
  const { id, commitSha, createdAt, files, said, isStopped } = entry
  const [isOpen, setIsOpen] = useState(false)
  /** The lines, and the commit they are of. A turn that goes on moves to another commit. */
  const [shown, setShown] = useState<{ commitSha: string; lines: ChangedLines } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const kind = isStopped ? `${KINDS[entry.kind]}, stopped` : KINDS[entry.kind]
  const more = files.length - NAMES

  const lines = shown?.lines
  const isCurrent = shown?.commitSha === commitSha

  useEffect(() => {
    if (!isOpen || isCurrent) return
    let isCancelled = false
    fetchJson<ChangedLines>(`/api/v1/working-versions/${versionId}/history/${encodeURIComponent(id)}`)
      .then((found) => {
        if (isCancelled) return
        setShown({ commitSha, lines: found })
        setError(null)
      })
      .catch((failure: unknown) => {
        if (!isCancelled) setError(failureMessage(failure))
      })
    return () => {
      isCancelled = true
    }
  }, [isOpen, isCurrent, versionId, id, commitSha])

  function toggle(): void {
    setIsOpen(!isOpen)
    setError(null)
  }

  return (
    <>
      <Button
        variant="ghost"
        aria-expanded={isOpen}
        onClick={toggle}
        className="h-auto w-full flex-col items-stretch gap-1 rounded-none px-3 py-2.5 text-left whitespace-normal hover:bg-primary/6 aria-expanded:bg-transparent aria-expanded:hover:bg-primary/6"
        data-testid="history-entry"
      >
        <span className="flex items-start gap-2">
          <span className={cn("min-w-0 flex-1 text-sm wrap-anywhere text-foreground", !isOpen && "line-clamp-3")}>
            {said ?? kind}
          </span>
          <ChevronDown className={cn("mt-0.5 text-muted-foreground transition-transform", isOpen && "rotate-180")} />
        </span>
        <span className="text-xs font-normal text-muted-foreground">
          {said ? `${kind} · ` : null}
          {count(files.length, "file")} ·{" "}
          <time dateTime={createdAt} title={new Date(createdAt).toLocaleString()}>
            {formatRelativeTime(createdAt)}
          </time>
        </span>
        {said || isOpen ? null : (
          <span className="flex flex-col font-mono text-code font-normal text-muted-foreground">
            {files.slice(0, NAMES).map((file) => (
              <span key={file} className="wrap-anywhere">
                {file}
              </span>
            ))}
            {more > 0 ? <span className="font-sans text-xs">and {more} more</span> : null}
          </span>
        )}
      </Button>
      {isOpen ? (
        <div className="flex flex-col gap-3 px-3 pb-3" data-testid="history-lines">
          {lines ? (
            <>
              {lines.files.map((file) => (
                <FileChange key={file.path} file={file} />
              ))}
              {lines.moreFiles > 0 ? (
                <p className="text-xs text-muted-foreground">{count(lines.moreFiles, "more file")} not shown</p>
              ) : null}
            </>
          ) : error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">Loading</p>
          )}
        </div>
      ) : null}
    </>
  )
}

const HIDDEN: Record<NonNullable<ChangedFile["hidden"]>, string> = {
  binary: "Not a text file",
  "too-large": "Too large to show",
  cut: "The rest is too long to show",
}
const CHANGES: Record<ChangedFile["change"], string | null> = { added: "New file", deleted: "Deleted", changed: null }

function FileChange({ file: { path, change, places, hidden } }: { file: ChangedFile }) {
  const note = hidden ? HIDDEN[hidden] : places.length === 0 ? "No lines changed" : null
  return (
    <section className="flex flex-col gap-1">
      <h3 className="font-mono text-code font-normal wrap-anywhere">
        {path}
        {CHANGES[change] ? <span className="font-sans text-xs text-muted-foreground"> · {CHANGES[change]}</span> : null}
      </h3>
      {places.length > 0 ? (
        <div tabIndex={0} role="region" aria-label={`Changed lines in ${path}`} className="max-h-80 overflow-auto rounded-md border border-border">
          <div className="w-max min-w-full">
            {places.map((place) => (
              <div key={place.line}>
                {change === "changed" ? (
                  <p className="bg-muted px-2 py-0.5 text-2xs text-muted-foreground">
                    <span className="sticky left-2">Line {place.line}</span>
                  </p>
                ) : null}
                {place.lines.map((line, i) => (
                  <Line key={i} line={line} />
                ))}
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
    </section>
  )
}

const SIGNS: Record<ChangedLine["kind"], string> = { added: "+", removed: "-", same: " " }

function Line({ line: { kind, text } }: { line: ChangedLine }) {
  return (
    <p
      data-kind={kind}
      className={cn(
        "flex gap-2 px-2 font-mono text-code whitespace-pre",
        kind === "added" && "bg-success/10",
        kind === "removed" && "bg-destructive/10",
      )}
    >
      <span className="w-2 flex-none text-muted-foreground select-none">{SIGNS[kind]}</span>
      <span>{text}</span>
    </p>
  )
}
