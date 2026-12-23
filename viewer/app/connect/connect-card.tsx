"use client"

import { useEffect, useState, type ReactNode } from "react"
import { Callout } from "@/components/blocks/callout"
import { OptionCard, OptionCardGroup } from "@/components/blocks/option-card"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { ApiError, failureMessage, fetchJson } from "../api-client"

export interface ConnectCardProps {
  remote: string
  challenge: string
  state: string
  /** The port the plugin listens on, on this same machine. */
  port: number
  device: string
  /** Where an approval goes. The gallery and the tests pass their own. */
  go?: (url: string) => void
}

interface Options {
  canSync: boolean
  projects: { id: string; name: string; slug: string }[]
}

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
  remote,
  challenge,
  state,
  port,
  device,
  go = (url) => window.location.assign(url),
}: ConnectCardProps) {
  const [options, setOptions] = useState<Options | null>(null)
  const [projectId, setProjectId] = useState("")
  const [error, setError] = useState<ReactNode>(null)
  const [busy, setBusy] = useState(false)
  const valid =
    remote !== "" && challenge !== "" && state !== "" && Number.isInteger(port) && port > 1023 && port < 65536

  useEffect(() => {
    if (!valid) return
    let active = true
    fetchJson<Options>(`/api/v1/connect/options?remote=${encodeURIComponent(remote)}`).then(
      (body) => {
        if (!active) return
        setOptions(body)
        setProjectId(body.projects[0]?.id ?? "")
      },
      (failure: unknown) => {
        if (active) setError(messageFor(failure))
      },
    )
    return () => {
      active = false
    }
  }, [remote, valid])

  async function approve(): Promise<void> {
    setError(null)
    setBusy(true)
    try {
      const { code } = await fetchJson<{ code: string }>("/api/v1/connect/approve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ remote, projectId, challenge, device }),
      })
      go(`http://127.0.0.1:${port}/connected?${new URLSearchParams({ code, state })}`)
    } catch (failure) {
      setError(messageFor(failure))
      setBusy(false)
    }
  }

  const problem = !valid
    ? "This link is incomplete. Run /desde:connect again in Claude Code."
    : options?.canSync === false
      ? "Only editors and admins can connect a repo. Ask an admin to change your role."
      : options?.projects.length === 0
        ? "No project here uses this repo. Add it to Desde first, then run /desde:connect again."
        : error
  const projects = options?.canSync ? options.projects : []

  return (
    <main className="mx-auto flex min-h-screen max-w-lg items-center p-6">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>Connect this repo to Claude Code</CardTitle>
          <CardDescription>
            After each Claude turn on {device || "your computer"}, your changes show here. Everyone who is signed in and
            can open the project can see them.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {remote ? <p className="font-mono text-code break-all">{remote}</p> : null}
          {projects.length === 1 ? <p className="text-sm">Project: {projects[0]?.name}</p> : null}
          {projects.length > 1 ? (
            <OptionCardGroup value={projectId} onValueChange={setProjectId} aria-label="Project">
              {projects.map((project) => (
                <OptionCard key={project.id} value={project.id} title={project.name} />
              ))}
            </OptionCardGroup>
          ) : null}
          {problem ? <Callout tone="warning">{problem}</Callout> : null}
        </CardContent>
        {problem && projects.length === 0 ? null : (
          <CardFooter className="justify-end">
            <Button onClick={() => void approve()} disabled={projectId === ""} busy={busy}>
              Connect
            </Button>
          </CardFooter>
        )}
      </Card>
    </main>
  )
}
