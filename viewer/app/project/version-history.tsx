"use client"

import { useState } from "react"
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

interface Entry {
  commitSha: string
  kind: "claude" | "hand" | "hand-or-claude" | "combined"
  createdAt: string
  files: string[]
}

const KINDS: Record<Entry["kind"], string> = {
  claude: "Claude turn",
  hand: "Edited by hand",
  "hand-or-claude": "Edited by hand or by Claude",
  combined: "Combined",
}

/** What changed in this version, and when. It never shows the text of a prompt. */
export function VersionHistory({ versionId }: { versionId: string }) {
  const [entries, setEntries] = useState<Entry[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function load(open: boolean): Promise<void> {
    if (!open) return
    setError(null)
    try {
      setEntries((await fetchJson<{ history: Entry[] }>(`/api/v1/working-versions/${versionId}`)).history)
    } catch (failure) {
      setError(failureMessage(failure))
    }
  }

  return (
    <Dialog onOpenChange={(open) => void load(open)}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="xs">
          History
        </Button>
      </DialogTrigger>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>History</DialogTitle>
          <DialogDescription>
            {error ? (
              <span role="alert" className="text-destructive">
                {error}
              </span>
            ) : (
              "What changed in this version, newest first."
            )}
          </DialogDescription>
        </DialogHeader>
        {entries === null && !error ? <p className="text-sm text-muted-foreground">Loading</p> : null}
        {entries?.length === 0 ? <p className="text-sm text-muted-foreground">No changes yet</p> : null}
        {entries && entries.length > 0 ? (
          <ol className="max-h-96 space-y-3 overflow-auto">
            {entries.map((entry) => (
              <li key={entry.commitSha} className="text-sm">
                <p className="font-medium">
                  {KINDS[entry.kind]} ·{" "}
                  {new Date(entry.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                </p>
                <p className="font-mono text-code break-all text-muted-foreground">{entry.files.join(", ")}</p>
              </li>
            ))}
          </ol>
        ) : null}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Close</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
