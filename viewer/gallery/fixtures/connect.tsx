"use client"

import { ConnectCard } from "../../app/connect/connect-card"
import { Scenario } from "../harness/scenario"
import { fail, ok, type FetchOverrideResult } from "@/components/gallery/fetch-override"
import type { SurfaceRenderContext, SurfaceEntry } from "@/components/gallery/types"

const REMOTE = "https://github.com/acme/widget"
const PROJECT = { id: "p1", name: "AI Gateway", slug: "ai-gateway" }

function Fixture({ options, port = 45001, log }: { options: FetchOverrideResult; port?: number; log: SurfaceRenderContext["log"] }) {
  return (
    <Scenario routes={{ "/api/v1/connect/options": options, "POST /api/v1/connect/approve": ok({ code: "sample" }) }}>
      <ConnectCard
        remote={REMOTE}
        challenge="sample"
        state="sample"
        port={port}
        device="sam-laptop"
        go={(url) => log("go", url)}
      />
    </Scenario>
  )
}

export const CONNECT_SURFACE: SurfaceEntry = {
  id: "connect",
  title: "Connect a repo from Claude Code",
  kind: "page",
  sourceFile: "viewer/app/connect/connect-card.tsx",
  states: [
    {
      id: "connect/one-project",
      label: "One project uses this repo",
      render: ({ log }) => <Fixture log={log} options={ok({ canSync: true, projects: [PROJECT] })} />,
    },
    {
      id: "connect/several-projects",
      label: "Several projects use this repo",
      render: ({ log }) => (
        <Fixture
          log={log}
          options={ok({ canSync: true, projects: [PROJECT, { id: "p2", name: "Checkout", slug: "checkout" }] })}
        />
      ),
    },
    {
      id: "connect/no-project",
      label: "No project uses this repo",
      render: ({ log }) => <Fixture log={log} options={ok({ canSync: true, projects: [] })} />,
    },
    {
      id: "connect/viewer-role",
      label: "Signed in with the Viewer role",
      render: ({ log }) => <Fixture log={log} options={ok({ canSync: false, projects: [PROJECT] })} />,
    },
    {
      id: "connect/signed-out",
      label: "Signed out",
      render: ({ log }) => <Fixture log={log} options={fail(401, "Sign in required")} />,
    },
    {
      id: "connect/incomplete-link",
      label: "The link is incomplete",
      render: ({ log }) => <Fixture log={log} port={0} options={ok({ canSync: true, projects: [PROJECT] })} />,
    },
  ],
}
