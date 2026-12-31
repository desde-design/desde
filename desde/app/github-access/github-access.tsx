"use client"

import { useEffect, useState, type ReactNode } from "react"
import { ExternalLink } from "lucide-react"
import { ProjectLoader } from "@/components/blocks"
import { Button } from "@/components/ui/button"
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { failureMessage, fetchJson } from "../api-client"
import {
  CHECK_PARAM,
  clearUrlParams,
  githubCheckAgainHref,
  readGithubAccess,
  readTripStart,
  type GithubAccessResult,
} from "../github-access-flow"
import {
  parseInstallationsResponse,
  parseReposResponse,
  type GithubRepoView,
} from "../project-repo-utils"

export interface GithubAccessProps {
  /** Go on to GitHub when there is nothing to connect yet. See `githubAccessHref`. */
  goOn: boolean
  /** The account the trip is about, when it is about one. */
  installationId: number | null
  /** Where "go on" goes. The gallery and the tests pass their own. */
  go?: (url: string) => void
}

type Installations = ReturnType<typeof parseInstallationsResponse>

const inWords = (names: string[]): string =>
  new Intl.ListFormat("en-US", { type: "conjunction" }).format(names)

export function GithubAccess({
  goOn,
  installationId,
  go = (url) => window.location.assign(url),
}: GithubAccessProps) {
  const [found, setFound] = useState<Installations | null>(null)
  const [repos, setRepos] = useState<GithubRepoView[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Kept in state, because the address loses it before the browser has left. */
  const [goingOn, setGoingOn] = useState(goOn)

  useEffect(() => {
    let active = true
    async function load(): Promise<void> {
      const list = parseInstallationsResponse(await fetchJson("/api/v1/settings/github/installations"))
      if (installationId !== null && list.installations.some((i) => i.id === installationId)) {
        const body = await fetchJson(`/api/v1/settings/github/installations/${installationId}/repos`)
        if (active) setRepos(parseReposResponse(body).repos)
      }
      if (active) setFound(list)
    }
    load().catch((failure: unknown) => {
      if (active) setError(failureMessage(failure))
    })
    return () => {
      active = false
    }
  }, [installationId])

  const result = readGithubAccess({
    configured: found?.configured ?? false,
    appSlug: found?.appSlug ?? null,
    installations: found?.installations ?? null,
    stale: found?.stale ?? false,
    installationId,
    repos,
  })
  const goOnUrl = goingOn && result.kind === "nothing" ? result.githubUrl : null

  useEffect(() => {
    if (result.kind === "wait") return
    // Once per trip. Back from GitHub, or a reload, shows what was found.
    clearUrlParams(CHECK_PARAM)
    if (goOnUrl) go(goOnUrl)
    // `go` is the browser's own navigation, and a new function on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result.kind, goOnUrl])

  useEffect(() => {
    // Back from GitHub can bring this page back as it was, still waiting to leave.
    const onShow = (event: PageTransitionEvent): void => {
      if (event.persisted) setGoingOn(false)
    }
    window.addEventListener("pageshow", onShow)
    return () => window.removeEventListener("pageshow", onShow)
  }, [])

  const checkAgain = githubCheckAgainHref(installationId)

  if (error !== null) {
    return (
      <Message title="Couldn't check GitHub access" description={error}>
        <Button asChild size="sm">
          <a href={checkAgain}>Check again</a>
        </Button>
      </Message>
    )
  }
  if (result.kind === "wait" || goOnUrl) {
    return <ProjectLoader size={80} label={goOnUrl ? "Opening GitHub" : "Checking GitHub access"} className="min-h-screen" />
  }
  return <Result result={result} checkAgain={checkAgain} />
}

function Result({
  result,
  checkAgain,
}: {
  result: Exclude<GithubAccessResult, { kind: "wait" }>
  checkAgain: string
}) {
  switch (result.kind) {
    case "ready":
      return (
        <Message
          done
          title="GitHub access is up to date"
          description={
            `The GitHub App is installed on ${inWords(result.accounts)}.` +
            (readTripStart() === null
              ? " Go back to the tab this started from. It updates by itself, and this tab can be closed."
              : "")
          }
        >
          <OpenGithub url={result.githubUrl}>
            Change access on GitHub
          </OpenGithub>
        </Message>
      )
    case "nothing":
      return (
        <Message
          title={
            result.account === null
              ? "Desde can't see the GitHub App on any account yet"
              : `Desde can't see any repositories on ${result.account} yet`
          }
          description={
            result.account === null
              ? "Install the App on GitHub and choose repositories. After that, check again."
              : "Give the App access to repositories on GitHub. After that, check again."
          }
        >
          <OpenGithub url={result.githubUrl}>
            Open GitHub
          </OpenGithub>
          <Button asChild size="sm">
            <a href={checkAgain}>Check again</a>
          </Button>
        </Message>
      )
    case "unknown":
      return (
        <Message
          title="Couldn't read the access from GitHub"
          description="Which repositories can be connected is read from GitHub during sign-in, and that didn't work this time."
        >
          <Button asChild size="sm">
            <a href={checkAgain}>Check again</a>
          </Button>
        </Message>
      )
    case "not-configured":
      return (
        <Message
          title="GitHub isn't set up here"
          description="A GitHub App is needed to reach GitHub repositories. An Admin can set it up from Settings."
        />
      )
  }
}

function OpenGithub({ url, children }: { url: string | null; children: ReactNode }) {
  if (url === null) return null
  return (
    <Button asChild size="sm" variant="outline">
      <a href={url}>
        {children} <ExternalLink />
      </a>
    </Button>
  )
}

function Message({
  title,
  description,
  done = false,
  children,
}: {
  title: string
  description: string
  /** Nothing is left to do here, so the way back is the main button. */
  done?: boolean
  children?: ReactNode
}) {
  // Only read here, after the first answer from the server, so the page never
  // differs from what the server rendered.
  const tripStart = readTripStart()
  return (
    <main className="mx-auto flex min-h-screen max-w-lg items-center p-6">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        {children || tripStart ? (
          <CardFooter className="justify-end gap-2">
            {tripStart && !done ? (
              <Button asChild size="sm" variant="ghost" className="mr-auto">
                <a href={tripStart}>Go back</a>
              </Button>
            ) : null}
            {children}
            {tripStart && done ? (
              <Button asChild size="sm">
                <a href={tripStart}>Go back</a>
              </Button>
            ) : null}
          </CardFooter>
        ) : null}
      </Card>
    </main>
  )
}
