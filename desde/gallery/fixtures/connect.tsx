"use client"

import { ConnectCard } from "../../app/connect/connect-card"
import { ConnectSteps } from "../../app/connect/connect-steps"
import { PanelFrame, Scenario } from "../harness/scenario"
import { fail, ok, type FetchOverrideResult } from "@/components/gallery/fetch-override"
import type { SurfaceRenderContext, SurfaceEntry } from "@/components/gallery/types"

const SAM = ok({ name: "Sam Rivera", canSync: true })

function Fixture({ account, port = 45001, log }: { account: FetchOverrideResult; port?: number; log: SurfaceRenderContext["log"] }) {
  return (
    <Scenario routes={{ "/api/v1/plugin/connect/account": account, "POST /api/v1/plugin/connect/approve": ok({ code: "sample" }) }}>
      <ConnectCard challenge="sample" state="sample" port={port} device="MacBookPro" go={(url) => log("go", url)} />
    </Scenario>
  )
}

export const CONNECT_SURFACE: SurfaceEntry = {
  id: "connect",
  title: "Sign in on a computer, from Claude Code",
  kind: "page",
  sourceFile: "desde/app/connect/connect-card.tsx",
  states: [
    {
      id: "connect/ready",
      label: "Ready to sign in",
      render: ({ log }) => <Fixture log={log} account={SAM} />,
    },
    {
      id: "connect/viewer-role",
      label: "Signed in with the Viewer role",
      render: ({ log }) => <Fixture log={log} account={ok({ name: "Sam Rivera", canSync: false })} />,
    },
    {
      id: "connect/signed-out",
      label: "Signed out",
      render: ({ log }) => <Fixture log={log} account={fail(401, "Sign in required")} />,
    },
    {
      id: "connect/incomplete-link",
      label: "The link is incomplete",
      render: ({ log }) => <Fixture log={log} port={0} account={SAM} />,
    },
  ],
}

function StepsFixture({ account }: { account: FetchOverrideResult }) {
  return (
    <Scenario routes={{ "/api/v1/plugin/connect/account": account }}>
      <PanelFrame>
        <ConnectSteps />
      </PanelFrame>
    </Scenario>
  )
}

export const CONNECT_STEPS_SURFACE: SurfaceEntry = {
  id: "connect-steps",
  title: "The steps to connect Claude Code",
  kind: "inline",
  sourceFile: "desde/app/connect/connect-steps.tsx",
  states: [
    {
      id: "connect-steps/editor",
      label: "Editor or admin: the steps",
      readyWhen: '[data-testid="command-chip-copy"]',
      render: () => <StepsFixture account={SAM} />,
    },
    {
      id: "connect-steps/viewer-role",
      label: "Viewer role: who can sync",
      render: () => <StepsFixture account={ok({ name: "Sam Rivera", canSync: false })} />,
    },
    {
      id: "connect-steps/load-failed",
      label: "The account couldn't be loaded",
      readyWhen: '[data-tone="failure"]',
      render: () => <StepsFixture account={fail(500)} />,
    },
  ],
}
