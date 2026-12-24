"use client"

import { useEffect, useState } from "react"
import { CommandChip, ProjectLoader } from "@/components/blocks"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { failureMessage, fetchJson } from "../api-client"
import { LoadFailure } from "../load-failure"
import { ONLY_EDITORS_CAN_SYNC, type Account } from "./connect-card"

/** A long address wraps inside the chip, so it can't push the page sideways. */
function Command({ command }: { command: string }) {
  return <CommandChip command={command} className="max-w-full [&>code]:min-w-0 [&>code]:break-words" />
}

/**
 * How to connect Claude Code, for the person who is signed in.
 *
 * The steps look the same every time. The page can't tell which laptop it is
 * open on, so it never says that a laptop is already connected.
 */
export function ConnectSteps() {
  const [answer, setAnswer] = useState<{ account: Account } | { failure: unknown } | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    fetchJson<Account>("/api/v1/connect/account").then(
      (account) => {
        if (active) setAnswer({ account })
      },
      (failure: unknown) => {
        if (active) setAnswer({ failure })
      },
    )
    return () => {
      active = false
    }
  }, [attempt])

  if (!answer) return <ProjectLoader size={80} label="Loading" className="py-6" />

  if ("failure" in answer) {
    return (
      <LoadFailure size="sm" title="Couldn't load your account" description={failureMessage(answer.failure)}>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setAnswer(null)
            setAttempt((n) => n + 1)
          }}
        >
          Try again
        </Button>
      </LoadFailure>
    )
  }

  if (!answer.account.canSync) return <p className="text-base">{ONLY_EDITORS_CAN_SYNC}</p>

  return (
    <div className="flex flex-col gap-4 text-base">
      <p>Your work shows here after each Claude turn. You do this once on each laptop.</p>
      <ol className="flex list-decimal flex-col gap-4 pl-5">
        <li>
          <p>Open Claude Code in your repo, and add the plugin. Run these one at a time.</p>
          <div className="mt-2 flex flex-col items-start gap-1.5">
            <Command command="/plugin marketplace add desde-design/desde" />
            <Command command="/plugin install desde@desde" />
          </div>
        </li>
        <li>
          <p>Sign in. Your browser opens this site.</p>
          <div className="mt-2">
            {/* The address this person has open is the one that works for them. */}
            <Command command={`/desde:connect ${window.location.origin}`} />
          </div>
        </li>
      </ol>
      <p>Your other repos connect by themselves when you start Claude Code in them.</p>
    </div>
  )
}

export interface ConnectDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function ConnectDialog({ open, onOpenChange }: ConnectDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* No description: what the first paragraph says depends on the person's role. */}
      <DialogContent size="lg" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Connect Claude Code</DialogTitle>
        </DialogHeader>
        <ConnectSteps />
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Close</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
