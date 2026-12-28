"use client"

/**
 * What a project's or a branch's link shows while there is no finished build.
 *
 * The server says which state it is (`server/serve/shown.ts`), and the page
 * hears it when that changes, so everybody who can open the link sees the build
 * wait, run and fail, and then the prototype, without a reload.
 *
 * **The actions are gated, the page is not.** Editors and admins also get the
 * log, the reason of a failure, Try again and the repository settings. The
 * requests behind those are made for them alone, because the server refuses
 * them to others. Until the page knows who is reading, a state that looks
 * different for them shows a loader.
 *
 * There is no button to build with. A push builds, and Try again repeats a
 * build that failed (X35).
 *
 * No "Back to projects" button (Mo, 2026-09-10). The wordmark in the header
 * already goes there, on every full-page surface.
 */

import { useEffect, useState, type ReactNode } from "react"
import { Plug, RotateCw, ScrollText, Settings } from "lucide-react"
import { AppHeader, Callout, EmptyState, ProjectLoader } from "@/components/blocks"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { FirstBuildState } from "../../../server/serve/shown-key"
import { AccountMenu } from "../../account-menu"
import { asSentence, type DeploymentView } from "../../build-log-utils"
import { clearUrlParams } from "../../github-access-flow"
import { GithubAppUnreachableBanner } from "../../github-app-unreachable-banner"
import { canManageProjects } from "../../instance-role"
import { LoadFailure } from "../../load-failure"
import { useCurrentUser } from "../../use-current-user"
import { DeploymentDetailDialog } from "../deployment-detail-dialog"
import { loadDeployments } from "../deployments-panel"
import { RepoSettingsDialog } from "../repo-settings-dialog"
import { useFollowLaptop } from "../follow-laptop"
import { LaptopNotice } from "../laptop-notice"
import { useBuildAccess } from "../use-build-access"
import { useBuildControls } from "../use-build-controls"
import { useFollowLink, useShown } from "../use-follow-link"
import { useProjectDetail } from "../use-project-detail"
import { VersionMenu } from "../version-menu"
import { useWorkingVersions } from "../working-versions"
import type { ProjectSummary } from "./project-request"

export function FirstBuild({
  project,
  state,
  branch,
  initialDeploymentId = null,
}: {
  project: ProjectSummary
  state: FirstBuildState
  /** The branch whose link is open. Absent for the project's own link. */
  branch?: string
  /** `?deployment={id}`, the link in the email about a failed build. */
  initialDeploymentId?: string | null
}) {
  const { user, loading } = useCurrentUser()
  const canManage = canManageProjects(user?.role)
  const [menuOpen, setMenuOpen] = useState(false)
  const list = useWorkingVersions(project.id, menuOpen)
  const { shown, laptop } = useShown(project.id, branch)
  useFollowLink(`first-build:${state}`, shown)
  const laptopLine = useFollowLaptop(project.slug, branch, laptop)

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <AppHeader href="/">
        {/* Somebody without an account has no unpushed work here, and sees no branches. */}
        {user && list ? (
          <LaptopNotice line={laptopLine} side="bottom" className="flex min-w-0">
            <VersionMenu slug={project.slug} list={list} current={branch ?? null} onOpenChange={setMenuOpen} />
          </LaptopNotice>
        ) : null}
        <AccountMenu size="icon" />
      </AppHeader>

      {canManage ? (
        <ManagedFirstBuild project={project} state={state} branch={branch} />
      ) : loading && (state === "failed" || state === "none") ? (
        <PageLoader />
      ) : (
        <StateMessage state={state} branch={branch} />
      )}
      {!loading && canManage && initialDeploymentId ? (
        <LinkedDeployment projectId={project.id} deploymentId={initialDeploymentId} branch={branch} />
      ) : null}
    </div>
  )
}

/** One loader for both waits (who is reading, then what was built), so a manager sees no change between them. */
function PageLoader() {
  return <ProjectLoader size={80} label="Loading" className="flex-1 pb-20" />
}

/**
 * The deployment a link named, open over the page. The page itself is about
 * the newest one, which after a second failure is not the one in the email.
 */
function LinkedDeployment({ projectId, deploymentId, branch }: { projectId: string; deploymentId: string; branch?: string }) {
  const [deployment, setDeployment] = useState<DeploymentView | null>(null)
  useEffect(() => {
    let cancelled = false
    loadDeployments(projectId, deploymentId, branch)
      .then((list) => {
        if (!cancelled) setDeployment(list.find((d) => d.id === deploymentId) ?? null)
      })
      .catch(() => {
        // The page underneath still shows the newest build and its log.
      })
    return () => {
      cancelled = true
    }
  }, [projectId, deploymentId, branch])

  return (
    <DeploymentDetailDialog
      deployment={deployment}
      isLive={false}
      onClose={() => {
        setDeployment(null)
        clearUrlParams("deployment")
      }}
    />
  )
}

/** What the state is, for everyone. A build that waits or runs shows the loader, with `children` under it. */
function StateMessage({ state, branch, children }: { state: FirstBuildState; branch?: string; children?: ReactNode }) {
  switch (state) {
    case "waiting":
    case "building":
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 pb-20">
          <ProjectLoader size={80} />
          <p className="max-w-md text-center text-sm text-muted-foreground">
            {state === "waiting" ? "The first build is waiting for its turn." : "The first build is running."} The
            prototype opens here when it is ready.
          </p>
          {children ? <div className="flex items-center gap-2">{children}</div> : null}
        </div>
      )
    case "failed":
      return <PageMessage tone="failure" title="The build failed" description="The next push builds it again." />
    case "none":
      return (
        <PageMessage title="Not built yet" description={branch ? `The next push to ${branch} builds it.` : undefined}>
          {children}
        </PageMessage>
      )
  }
}

/** The same page for an editor or an admin. It remembers open settings while the state changes. */
function ManagedFirstBuild({ project, state, branch }: { project: ProjectSummary; state: FirstBuildState; branch?: string }) {
  const { detail, error } = useProjectDetail(project.id)
  const [settingsOpen, setSettingsOpen] = useState(
    () => typeof window !== "undefined" && new URLSearchParams(window.location.search).has("repo"),
  )
  const closeSettings = () => {
    setSettingsOpen(false)
    clearUrlParams("repo")
  }
  const repo = detail?.repoConfig ?? null

  function body(): ReactNode {
    if (state === "none") {
      if (error !== null) {
        return (
          <div className="flex flex-1 items-center justify-center p-8">
            <LoadFailure title="Couldn't load the project" description={error} />
          </div>
        )
      }
      if (detail === null) return <PageLoader />
      if (repo === null) {
        return (
          <PageMessage title="Not built yet" description="Connect a repository, and every push is built.">
            {/* A plain link, not a router push: the Add dialog on the dashboard reads `?connect=` when it loads. */}
            <Button asChild size="sm">
              <a href={`/?connect=${encodeURIComponent(project.id)}`}>
                <Plug />
                Connect a repository
              </a>
            </Button>
          </PageMessage>
        )
      }
      return <NothingPushed branch={branch ?? repo.branch} />
    }
    // Another state is another build, so its log and its errors start again.
    return (
      <WatchedBuild
        key={state}
        projectId={project.id}
        state={state}
        branch={branch}
        onOpenSettings={() => setSettingsOpen(true)}
      />
    )
  }

  return (
    <>
      {body()}
      <RepoSettingsDialog
        projectId={project.id}
        slug={project.slug}
        open={settingsOpen}
        onClose={closeSettings}
        onSaved={closeSettings}
      />
    </>
  )
}

function NothingPushed({ branch }: { branch: string }) {
  const access = useBuildAccess()
  return (
    <PageMessage
      title="Not built yet"
      description={`The next push to ${branch} builds it.`}
      notice={!access.loading && !access.buildsEnabled ? <GithubAppUnreachableBanner /> : null}
    />
  )
}

function WatchedBuild({
  projectId,
  state,
  branch,
  onOpenSettings,
}: {
  projectId: string
  state: Exclude<FirstBuildState, "none">
  branch?: string
  onOpenSettings: () => void
}) {
  const access = useBuildAccess()
  const build = useBuildControls({ projectId, branch, hasRepo: true, canManage: true, buildsEnabled: access.buildsEnabled })
  const log = build.log && state !== "waiting" ? <BuildLogButton log={build.log} /> : null

  if (state !== "failed") return <StateMessage state={state}>{log}</StateMessage>
  if (!build.loaded || access.loading) return <PageLoader />
  return (
    <PageMessage
      tone="failure"
      title="The build failed"
      description={`${asSentence(build.deployment?.failureReason ?? "The build did not finish")} The log has the details.`}
      notice={build.error ? <Callout tone="destructive">{build.error}</Callout> : null}
    >
      <Button
        size="sm"
        onClick={() => void build.startBuild()}
        disabled={Boolean(build.blocked)}
        busy={build.starting}
        title={build.blocked ?? undefined}
        data-testid="try-again"
      >
        {build.starting ? null : <RotateCw />}
        Try again
      </Button>
      <Button variant="outline" size="sm" onClick={onOpenSettings}>
        <Settings />
        Repository settings
      </Button>
      {log}
    </PageMessage>
  )
}

/**
 * The page's one message, centred, with an action row. `notice` sits above
 * the actions.
 */
function PageMessage({
  title,
  description,
  tone,
  notice,
  children,
}: {
  title: string
  description?: string
  tone?: "empty" | "failure"
  notice?: ReactNode
  children?: ReactNode
}) {
  return (
    /* `description` rather than a child: children are the ACTION slot, and
       the block spaces title/description tightly and then the action row
       apart from both. Passing the sentence as a child put it on the same
       line as the buttons. */
    <EmptyState size="sm" frame="page" tone={tone} title={title} description={description} className="[&>p]:max-w-xl [&>p]:text-balance">
      <div className="flex w-full max-w-2xl flex-col items-center gap-4">
        {notice ? <div className="w-full">{notice}</div> : null}
        {children ? <div className="flex items-center gap-2">{children}</div> : null}
      </div>
    </EmptyState>
  )
}

/**
 * The build's log, behind an outline button on the action row that opens it
 * in a modal (Mo, 2026-09-11). Outline, not primary: Try again is the
 * action on the failed screen, and the log is what you read before taking
 * it. The modal reads `log` on every render, so it keeps up with a build
 * that is still writing while it is open. Same `pre` as the deployment
 * detail dialog, so a log looks the same in both places it can be read.
 */
function BuildLogButton({ log }: { log: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)} data-testid="build-log-button">
        <ScrollText />
        Build log
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="2xl" data-testid="build-log-dialog">
          <DialogHeader>
            <DialogTitle>Build log</DialogTitle>
            <DialogDescription>Everything the build printed, newest at the bottom.</DialogDescription>
          </DialogHeader>
          <pre className="max-h-96 overflow-auto rounded-md border border-border bg-muted p-2 text-left font-mono text-code whitespace-pre-wrap break-words text-foreground">
            {log}
          </pre>
          <DialogFooter>
            <Button size="sm" onClick={() => setOpen(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
