"use client"

import { GithubAccess } from "../../app/github-access/github-access"
import { Scenario } from "../harness/scenario"
import { fail, ok, PENDING, type FetchOverrideResult } from "@/components/gallery/fetch-override"
import type { SurfaceRenderContext, SurfaceEntry } from "@/components/gallery/types"

const LIST = "/api/v1/settings/github/installations"
const ACME = { id: 7, accountLogin: "acme", htmlUrl: "https://github.com/organizations/acme/settings/installations/7" }
const list = (...installations: object[]) => ok({ configured: true, appSlug: "sample-app", installations })

function Fixture({ answer, account, log }: { answer: FetchOverrideResult; account?: number; log: SurfaceRenderContext["log"] }) {
  return (
    <Scenario routes={{ [`${LIST}/7/repos`]: ok({ configured: true, repos: [] }), [LIST]: answer }}>
      <GithubAccess goOn={false} installationId={account ?? null} go={(url) => log("go", url)} />
    </Scenario>
  )
}

export const GITHUB_ACCESS_SURFACE: SurfaceEntry = {
  id: "github-access",
  title: "Back from GitHub",
  kind: "page",
  sourceFile: "desde/app/github-access/github-access.tsx",
  states: [
    {
      id: "github-access/checking",
      label: "Checking",
      render: ({ log }) => <Fixture log={log} answer={PENDING} />,
    },
    {
      id: "github-access/ready",
      label: "Access is up to date",
      render: ({ log }) => <Fixture log={log} answer={list(ACME, { id: 8, accountLogin: "sam-rivera", htmlUrl: null })} />,
    },
    {
      id: "github-access/no-account",
      label: "No account has the App",
      render: ({ log }) => <Fixture log={log} answer={list()} />,
    },
    {
      id: "github-access/no-repositories",
      label: "The account shares no repositories",
      render: ({ log }) => <Fixture log={log} answer={list(ACME)} account={7} />,
    },
    {
      id: "github-access/not-read",
      label: "GitHub's answer was not saved",
      render: ({ log }) => <Fixture log={log} answer={ok({ configured: true, appSlug: "sample-app", installations: [], installationsStale: true })} />,
    },
    {
      id: "github-access/not-configured",
      label: "No GitHub App on this server",
      render: ({ log }) => <Fixture log={log} answer={ok({ configured: false, installations: [] })} />,
    },
    {
      id: "github-access/load-failed",
      label: "The server didn't answer",
      render: ({ log }) => <Fixture log={log} answer={fail(500)} />,
    },
  ],
}
