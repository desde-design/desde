import { useEffect } from "react"
import { emitNamedEvent, hasOpenStream } from "../harness/fake-event-source"
import type { WorkingVersionList } from "../../app/project/working-versions"
import { FirstBuild } from "../../app/project/[slug]/first-build"
import type { ProjectSummary } from "../../app/project/[slug]/project-request"
import type { FirstBuildState } from "../../server/serve/shown-key"
import { Scenario } from "../harness/scenario"
import {
  ME_SIGNED_IN,
  SAMPLE_BUILD_LOG,
  SAMPLE_FAILED_BUILD_LOG,
  SAMPLE_PROJECT,
  SAMPLE_REPO_CONFIG,
  SAMPLE_USER,
  sampleDeployment,
  sampleRunningBuildSteps,
} from "../harness/fixture-data"
import { fail, ok, type FetchOverrideResult } from "@/components/gallery/fetch-override"
import { setGalleryConfig } from "../harness/shims/server-config"
import type { SurfaceEntry } from "@/components/gallery/types"

/**
 * What a project's or a branch's link shows while there is no finished build.
 * The server names the state, so each entry passes one. Editors and admins
 * also get the log, Try again and the settings.
 */

const UNBUILT: ProjectSummary = {
  id: "1f0c9d2e-4b7a-4c1d-9e83-2a6f5b0c7d41",
  slug: "acme-checkout",
  name: "Acme Checkout",
  activeDeploymentId: null,
  access: "all-members",
}

/** An editor also gets the log, Try again and the settings. */
const ME_EDITOR = { ...ME_SIGNED_IN, user: { ...SAMPLE_USER, role: "editor" as const } }

/** Somebody who can only look. */
const ME_VIEWER = { ...ME_SIGNED_IN, user: { ...SAMPLE_USER, role: "viewer" as const } }

const GITHUB_CONFIGURED = ok({ configured: true, installations: [] })
const PROJECT_PATH = `/api/v1/projects/${UNBUILT.id}`
const DEPLOYMENTS_PATH = `${PROJECT_PATH}/deployments`

function project(hasRepo: boolean) {
  return ok({
    ...SAMPLE_PROJECT,
    id: UNBUILT.id,
    slug: UNBUILT.slug,
    name: UNBUILT.name,
    activeDeploymentId: null,
    activeDeployment: null,
    ...(hasRepo ? { repoConfig: SAMPLE_REPO_CONFIG } : {}),
  })
}

function managerRoutes({
  hasRepo = true,
  deployments = [] as ReturnType<typeof sampleDeployment>[],
  projectResponse,
}: {
  hasRepo?: boolean
  deployments?: ReturnType<typeof sampleDeployment>[]
  projectResponse?: FetchOverrideResult
} = {}): Record<string, FetchOverrideResult> {
  return {
    "/api/v1/me": ok(ME_EDITOR),
    "/api/v1/github/installations": GITHUB_CONFIGURED,
    [PROJECT_PATH]: projectResponse ?? project(hasRepo),
    [DEPLOYMENTS_PATH]: ok({ deployments }),
  }
}

const READER_ROUTES = { "/api/v1/me": ok(ME_VIEWER), "/api/v1/github/installations": GITHUB_CONFIGURED }

function page(state: FirstBuildState, routes: Record<string, FetchOverrideResult>, branch?: string) {
  setGalleryConfig({})
  return (
    <Scenario routes={routes}>
      <FirstBuild project={UNBUILT} state={state} branch={branch} />
    </Scenario>
  )
}

const VERSIONS_STREAM = `${PROJECT_PATH}/working-versions/stream`

function BranchFromBefore() {
  useEffect(() => {
    const timer = setInterval(() => {
      if (!hasOpenStream(VERSIONS_STREAM)) return
      clearInterval(timer)
      emitNamedEvent(VERSIONS_STREAM, "versions", {
        versions: [],
        unavailable: null,
        main: "main",
        branches: ["feature-x", "checkout-redesign"],
      } satisfies WorkingVersionList)
    }, 50)
    return () => clearInterval(timer)
  }, [])
  return page("none", managerRoutes(), "feature-x")
}

const RUNNING = [
  sampleDeployment({
    id: "dep-420",
    status: "building",
    commitSha: null,
    commitMessage: null,
    buildLog: SAMPLE_BUILD_LOG.split("\n").slice(0, 6).join("\n"),
    steps: sampleRunningBuildSteps(),
  }),
]
const FAILED = [
  sampleDeployment({
    id: "dep-421",
    status: "failed",
    commitSha: null,
    commitMessage: null,
    buildLog: SAMPLE_FAILED_BUILD_LOG,
    failureReason:
      "More than one folder could be the finished site: apps/docs/dist, apps/web/dist. Set Output folder in Repository settings to the right one.",
  }),
]

export const FIRST_BUILD_SURFACE: SurfaceEntry = {
  id: "first-build",
  title: "Review: no finished build yet",
  kind: "page",
  sourceFile: "viewer/app/project/[slug]/first-build.tsx",
  states: [
    { id: "first-build/reader-waiting", label: "Reader: the first build waits for its turn", render: () => page("waiting", READER_ROUTES) },
    { id: "first-build/reader-building", label: "Reader: the first build is running", render: () => page("building", READER_ROUTES) },
    { id: "first-build/reader-failed", label: "Reader: the first build failed", render: () => page("failed", READER_ROUTES) },
    { id: "first-build/reader-none", label: "Reader: nothing built, and no build to wait for", render: () => page("none", READER_ROUTES) },
    { id: "first-build/connect", label: "Editor: no repository yet", render: () => page("none", managerRoutes({ hasRepo: false })) },
    { id: "first-build/none", label: "Editor: connected, and the next push builds it", render: () => page("none", managerRoutes()) },
    { id: "first-build/waiting", label: "Editor: the first build waits for its turn", render: () => page("waiting", managerRoutes()) },
    {
      id: "first-build/building",
      label: "Editor: the first build is running, log behind a button",
      render: () => page("building", managerRoutes({ deployments: RUNNING })),
    },
    {
      id: "first-build/failed",
      label: "Editor: the first build failed, with Try again, the settings and the log",
      readyWhen: '[data-testid="try-again"]',
      render: () => page("failed", managerRoutes({ deployments: FAILED })),
    },
    {
      id: "first-build/branch",
      label: "A branch that was on GitHub before the repo was connected",
      readyWhen: '[aria-label="Choose a branch"]',
      render: () => <BranchFromBefore />,
    },
    {
      id: "first-build/load-failed",
      label: "Editor: the project record failed to load",
      render: () => page("none", managerRoutes({ projectResponse: fail(500, "The server did not answer.") })),
    },
  ],
}
