import { useEffect } from "react"
import { emitNamedEvent } from "../harness/fake-event-source"
import type { DraftList } from "../../app/projects/drafts"
import { FirstBuild } from "../../app/projects/[slug]/first-build"
import type { ProjectSummary } from "../../app/projects/[slug]/project-request"
import type { PushedState } from "../../server/branches/pushed"
import type { BuiltBy, FirstBuildState } from "../../server/branches/shown-key"
import type { LocalState } from "../../server/drafts/service"
import { Scenario } from "../harness/scenario"
import {
  ME_SIGNED_IN,
  SAMPLE_BUILD_LOG,
  SAMPLE_FAILED_BUILD_LOG,
  SAMPLE_PROJECT,
  SAMPLE_REPO_CONFIG,
  SAMPLE_USER,
  sampleBuild,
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
  activeBuildId: null,
  access: "all-members",
}

/** An editor also gets the log, Try again and the settings. */
const ME_EDITOR = { ...ME_SIGNED_IN, user: { ...SAMPLE_USER, role: "editor" as const } }

/** Somebody who can only look. */
const ME_VIEWER = { ...ME_SIGNED_IN, user: { ...SAMPLE_USER, role: "viewer" as const } }

const GITHUB_CONFIGURED = ok({ configured: true, installations: [] })
const PROJECT_PATH = `/api/v1/projects/${UNBUILT.id}`
const BUILDS_PATH = `${PROJECT_PATH}/builds`

function project(hasRepo: boolean) {
  return ok({
    ...SAMPLE_PROJECT,
    id: UNBUILT.id,
    slug: UNBUILT.slug,
    name: UNBUILT.name,
    activeBuildId: null,
    activeBuild: null,
    ...(hasRepo ? { repoConfig: SAMPLE_REPO_CONFIG } : {}),
  })
}

function managerRoutes({
  hasRepo = true,
  builds = [] as ReturnType<typeof sampleBuild>[],
  projectResponse,
}: {
  hasRepo?: boolean
  builds?: ReturnType<typeof sampleBuild>[]
  projectResponse?: FetchOverrideResult
} = {}): Record<string, FetchOverrideResult> {
  return {
    "/api/v1/auth/me": ok(ME_EDITOR),
    "/api/v1/settings/github/installations": GITHUB_CONFIGURED,
    [PROJECT_PATH]: projectResponse ?? project(hasRepo),
    [BUILDS_PATH]: ok({ builds }),
  }
}

const READER_ROUTES = { "/api/v1/auth/me": ok(ME_VIEWER), "/api/v1/settings/github/installations": GITHUB_CONFIGURED }

function page(state: FirstBuildState, routes: Record<string, FetchOverrideResult>, branch?: string, builtBy?: BuiltBy) {
  setGalleryConfig({})
  return (
    <Scenario routes={routes}>
      <FirstBuild project={UNBUILT} state={state} branch={branch} builtBy={builtBy} />
    </Scenario>
  )
}

/** What the page of `feature-x` asks for when somebody opens it. */
const START_PATH = `${PROJECT_PATH}/branches/feature-x/build`
const ME_NOBODY = { ...ME_SIGNED_IN, user: null }

const VERSIONS_STREAM = `${PROJECT_PATH}/live/branches`
/** The project's own page, or a branch's. */
const PAGE_STREAM = /\/(latest|branches\/[^/]+)\/live$/
const HOUR = 60 * 60 * 1000
const pushed = (branch: string, state: PushedState, hours: number) => ({
  branch,
  state,
  pushedAt: new Date(Date.now() - hours * HOUR).toISOString(),
})

/** The page with its branch menu, which opens when `isMenuOpen` is set. */
function WithMenu({
  state,
  branch,
  isMenuOpen = false,
  notBuilt = 0,
  local,
}: {
  state: FirstBuildState
  branch?: string
  isMenuOpen?: boolean
  /** How many more branches there are, all without a build. */
  notBuilt?: number
  local?: LocalState
}) {
  useEffect(() => {
    let opened = false
    // The open menu asks for the list again, so it is sent for as long as somebody listens.
    const timer = setInterval(() => {
      if (local) emitNamedEvent(PAGE_STREAM, "local", local)
      emitNamedEvent(VERSIONS_STREAM, "drafts", {
        versions: [],
        unavailable: null,
        main: pushed("main", branch === undefined ? state : "built", 1),
        branches: [
          ...(branch === undefined ? [] : [pushed("checkout-redesign", "built", 3), pushed(branch, state, 30)]),
          ...Array.from({ length: notBuilt }, (_, i) => ({ branch: `feat/card-${i + 1}`, state: "none" as const, pushedAt: null })),
        ],
      } satisfies DraftList)
      const button = document.querySelector<HTMLElement>('[aria-label="Choose a branch"]')
      if (!isMenuOpen || opened || !button) return
      opened = true
      button.focus()
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    }, 50)
    return () => clearInterval(timer)
  }, [state, branch, isMenuOpen, notBuilt, local])
  return page(state, managerRoutes({ builds: { building: RUNNING, failed: FAILED, waiting: [], none: [] }[state] }), branch)
}

const ELSEWHERE: LocalState = { page: "feature-x", isCheckedOut: false, on: "checkout-redesign", changed: null, since: "" }

const RUNNING = [
  sampleBuild({
    id: "dep-420",
    status: "building",
    commitSha: null,
    commitMessage: null,
    buildLog: SAMPLE_BUILD_LOG.split("\n").slice(0, 6).join("\n"),
    steps: sampleRunningBuildSteps(),
  }),
]
const FAILED = [
  sampleBuild({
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
  sourceFile: "desde/app/projects/[slug]/first-build.tsx",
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
      render: () => page("building", managerRoutes({ builds: RUNNING })),
    },
    {
      id: "first-build/failed",
      label: "Editor: the first build failed, with Try again, the settings and the log",
      readyWhen: '[data-testid="try-again"]',
      render: () => page("failed", managerRoutes({ builds: FAILED })),
    },
    {
      id: "first-build/branch",
      label: "A branch that only the next push builds, because this server can't build now",
      readyWhen: '[aria-label="Choose a branch"]',
      render: () => <WithMenu state="none" branch="feature-x" />,
    },
    {
      id: "first-build/opening",
      label: "Somebody signed in opened a branch that isn't built yet",
      render: () => page("none", { ...READER_ROUTES, [START_PATH]: { pending: true } }, "feature-x", "opening"),
    },
    {
      id: "first-build/opening-failed",
      label: "The same, and the build didn't start",
      render: () => page("none", { ...READER_ROUTES, [START_PATH]: fail(500, "Could not start the build") }, "feature-x", "opening"),
    },
    {
      id: "first-build/sign-in",
      label: "The same branch, for somebody with only the public link",
      render: () => page("none", { "/api/v1/auth/me": ok(ME_NOBODY) }, "feature-x", "sign-in"),
    },
    {
      id: "first-build/menu-many",
      label: "Branch menu open: a repo with many branches, and a search field",
      readyWhen: '[role="menu"]',
      render: () => <WithMenu state="building" isMenuOpen notBuilt={30} />,
    },
    ...(["waiting", "building", "failed"] as const).map((state) => ({
      id: `first-build/menu-${state}`,
      label: `Branch menu open: the first build of main ${{ waiting: "waits", building: "runs", failed: "failed" }[state]}`,
      readyWhen: '[role="menu"]',
      render: () => <WithMenu state={state} isMenuOpen />,
    })),
    {
      id: "first-build/local-note",
      label: "The local computer is on another branch than the page",
      readyWhen: '[data-testid="local-notice"]',
      render: () => <WithMenu state="building" branch="feature-x" local={ELSEWHERE} />,
    },
    {
      id: "first-build/load-failed",
      label: "Editor: the project record failed to load",
      render: () => page("none", managerRoutes({ projectResponse: fail(500, "The server did not answer.") })),
    },
  ],
}
