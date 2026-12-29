"use client"

import { useState } from "react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { GITHUB_APP_SETUP_INTRO, GithubAccessSetupStep } from "../github-app-setup-card"
import { ProjectRepoPanel } from "../project-repo-panel"

/**
 * Repository settings, over the review route: the review screen and the page
 * a project shows before it has ever deployed.
 */
export function RepoSettingsDialog({
  projectId,
  slug,
  open,
  onClose,
  onSaved,
}: {
  projectId: string
  slug: string
  open: boolean
  onClose: () => void
  /** Called after a save, instead of leaving the saved form open. */
  onSaved?: () => void
}) {
  /** The App-setup step, its own view inside the dialog (Mo, 2026-08-29). */
  const [githubAccess, setGithubAccess] = useState(false)
  const close = () => {
    setGithubAccess(false)
    onClose()
  }
  /* Come back with this dialog open, not to a bare page. */
  const returnPath = `/projects/${slug}?repo=1`

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent size="lg">
        {githubAccess ? (
          <>
            <DialogHeader>
              <DialogTitle>Set up GitHub access</DialogTitle>
              <DialogDescription>{GITHUB_APP_SETUP_INTRO}</DialogDescription>
            </DialogHeader>
            <GithubAccessSetupStep onBack={() => setGithubAccess(false)} onClose={close} returnTo={returnPath} />
          </>
        ) : (
          <>
            <DialogHeader>
              {/* "Repository settings", not "Repo: {name}" (Mo, 2026-08-29):
                  the reader is already inside this project, and the colon
                  form read as if a repo were named after it. */}
              <DialogTitle>Repository settings</DialogTitle>
            </DialogHeader>
            <ProjectRepoPanel
              projectId={projectId}
              onClose={close}
              returnPath={returnPath}
              onSetUpGithub={() => setGithubAccess(true)}
              onConnected={onSaved}
            />
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
