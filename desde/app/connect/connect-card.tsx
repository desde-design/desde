"use client"

import { useEffect, useState, type ReactNode } from "react"
import { Callout } from "@/components/blocks/callout"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { ApiError, failureMessage, fetchJson } from "../api-client"

export interface ConnectCardProps {
  challenge: string
  state: string
  /** The port the plugin listens on, on this same machine. */
  port: number
  device: string
  /** Where an approval goes. The gallery and the tests pass their own. */
  go?: (url: string) => void
}

/** What `GET /api/v1/plugin/connect/account` answers. */
export interface Account {
  name: string
  canSync: boolean
}

export const ONLY_EDITORS_CAN_SYNC =
  "Only editors and admins can sync from Claude Code. Ask an admin to change your role."

const SIGN_IN = (
  <>
    <a href="/signin" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:no-underline">
      Sign in to Desde in another tab
    </a>
    , then reload this page.
  </>
)

const messageFor = (failure: unknown): ReactNode =>
  failure instanceof ApiError && failure.status === 401 ? SIGN_IN : failureMessage(failure)

export function ConnectCard({
  challenge,
  state,
  port,
  device,
  go = (url) => window.location.assign(url),
}: ConnectCardProps) {
  const [account, setAccount] = useState<Account | null>(null)
  const [error, setError] = useState<ReactNode>(null)
  const [busy, setBusy] = useState(false)
  const valid = challenge !== "" && state !== "" && Number.isInteger(port) && port > 1023 && port < 65536

  useEffect(() => {
    if (!valid) return
    let active = true
    fetchJson<Account>("/api/v1/plugin/connect/account").then(
      (body) => {
        if (active) setAccount(body)
      },
      (failure: unknown) => {
        if (active) setError(messageFor(failure))
      },
    )
    return () => {
      active = false
    }
  }, [valid])

  async function approve(): Promise<void> {
    setError(null)
    setBusy(true)
    try {
      const { code } = await fetchJson<{ code: string }>("/api/v1/plugin/connect/approve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ challenge, device }),
      })
      go(`http://127.0.0.1:${port}/connected?${new URLSearchParams({ code, state })}`)
    } catch (failure) {
      setError(messageFor(failure))
      setBusy(false)
    }
  }

  const problem = !valid
    ? "This link is incomplete. Run /desde:connect again in Claude Code."
    : account?.canSync === false
      ? ONLY_EDITORS_CAN_SYNC
      : error

  return (
    <main className="mx-auto flex min-h-screen max-w-lg items-center p-6">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>Sign in to Desde on {device || "this computer"}</CardTitle>
          <CardDescription>
            A repo that belongs to a project here connects when you start Claude Code in it. Your changes show in the
            project after each Claude turn.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {account ? <p className="text-sm">Account: {account.name}</p> : null}
          {problem ? <Callout tone="warning">{problem}</Callout> : null}
        </CardContent>
        {problem && !account?.canSync ? null : (
          <CardFooter className="justify-end">
            <Button onClick={() => void approve()} disabled={!account} busy={busy}>
              Sign in
            </Button>
          </CardFooter>
        )}
      </Card>
    </main>
  )
}
