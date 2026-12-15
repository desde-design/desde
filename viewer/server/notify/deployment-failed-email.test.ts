import { describe, expect, it } from "vitest"
import { InMemoryStorage } from "../storage/in-memory-storage"
import type { InstanceRole, ProjectAccess } from "../storage/types"
import { upsertTestUser } from "../__tests__/user-fixtures"
import {
  deploymentFailedEmail,
  deploymentFailureRecipients,
  type DeploymentFailedEmailInput,
} from "./deployment-failed-email"

function input(over: Partial<DeploymentFailedEmailInput> = {}): DeploymentFailedEmailInput {
  return {
    deploymentId: "dep-1",
    projectName: "Checkout redesign",
    projectSlug: "checkout",
    failedStep: "Install",
    failureReason: "Install failed",
    commitMessage: "Add payment step",
    commitSha: "0123456789abcdef",
    hasLiveVersion: true,
    baseUrl: "https://viewer.example.com",
    ...over,
  }
}

/** The email as a reader sees it: tags out, entities left alone. */
function text(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
}

describe("deploymentFailedEmail", () => {
  it("names the project in the subject", () => {
    expect(deploymentFailedEmail(input()).subject).toBe("Deployment failed: Checkout redesign")
  })

  it("strips control characters from the subject", () => {
    const { subject } = deploymentFailedEmail(input({ projectName: "A\r\nBcc: x@y.com\u0007" }))
    expect(subject).toBe("Deployment failed: A Bcc: x@y.com")
  })

  it.each([
    // The reason only repeats the step, so it is left out.
    ["Install", "Install failed", "The install step failed."],
    ["Clone", "Clone failed", "The clone step failed."],
    ["Install", "Install timed out", "The install step failed. Install timed out."],
    [
      "Publish",
      "Build output has no index.html at its root",
      "The publish step failed. Build output has no index.html at its root.",
    ],
    // Already a sentence: no second period.
    ["Publish", "This build needs a server. Add one.", "The publish step failed. This build needs a server. Add one."],
    [null, "Build failed unexpectedly", "Build failed unexpectedly."],
    [null, null, "The deployment failed."],
  ])("says what failed: step %s, reason %s", (failedStep, failureReason, expected) => {
    const body = text(deploymentFailedEmail(input({ failedStep, failureReason })).html)
    expect(body.startsWith(`${expected} Version:`)).toBe(true)
  })

  it("names the version by commit message, then short commit id, then not at all", () => {
    expect(text(deploymentFailedEmail(input()).html)).toContain('Version: &quot;Add payment step&quot;')
    expect(text(deploymentFailedEmail(input({ commitMessage: null })).html)).toContain("Version: 0123456 ")
    expect(text(deploymentFailedEmail(input({ commitMessage: null, commitSha: null })).html)).not.toContain("Version:")
  })

  it("says what is live", () => {
    expect(text(deploymentFailedEmail(input()).html)).toContain("The previous version is still live.")
    expect(text(deploymentFailedEmail(input({ hasLiveVersion: false })).html)).toContain("Nothing is live yet.")
  })

  it("links to that deployment's details", () => {
    const { html } = deploymentFailedEmail(input({ projectSlug: "a b", deploymentId: "d&1" }))
    expect(html).toContain('href="https://viewer.example.com/review/a%20b?deployment=d%261"')
    expect(text(html)).toContain("See the log")
  })

  it("escapes every value it is given", () => {
    const evil = `<img src=x onerror="alert(1)">`
    const { html } = deploymentFailedEmail(
      input({ projectName: evil, failedStep: evil, failureReason: evil, commitMessage: evil, projectSlug: evil, deploymentId: evil }),
    )
    expect(html).not.toContain("<img src=x")
    expect(html).not.toContain("onerror=\"")
  })

  it("offers no unsubscribe link and uses no em dash", () => {
    const { subject, html } = deploymentFailedEmail(input())
    expect(html.toLowerCase()).not.toContain("unsubscribe")
    expect(subject + html).not.toContain("—")
  })
})

describe("deploymentFailureRecipients", () => {
  async function seed(access: ProjectAccess = "all-members") {
    const storage = new InMemoryStorage()
    const user = (email: string, role: InstanceRole, providerUserId = email) =>
      upsertTestUser(storage, { provider: "github", providerUserId, email, displayName: email, avatarUrl: "", role })
    const admin = await user("admin@x.com", "admin")
    const admin2 = await user("admin2@x.com", "admin")
    const goneAdmin = await user("gone@x.com", "admin")
    await storage.setUserStatus(goneAdmin.id, "removed")
    const operator = await user("operator@localhost", "admin", "local-operator")
    const project = await storage.createProject({ slug: "p", name: "P", access })
    const to = async (startedByUserId: string | null) => {
      const d = await storage.createDeployment({ projectId: project.id, startedByUserId })
      return (await deploymentFailureRecipients(storage, d, project)).map((u) => u.email)
    }
    return { storage, user, admin, admin2, operator, project, to }
  }
  const ADMINS = ["admin@x.com", "admin2@x.com"]

  it("the starter alone, when that is an Editor or an Admin who can open it", async () => {
    const { user, admin, to } = await seed()
    const editor = await user("ed@x.com", "editor")
    expect(await to(editor.id)).toEqual(["ed@x.com"])
    expect(await to(admin.id)).toEqual(["admin@x.com"])
  })

  it("every active Admin when the starter is a Viewer", async () => {
    const { user, to } = await seed()
    expect(await to((await user("v@x.com", "viewer")).id)).toEqual(ADMINS)
  })

  it("every active Admin when the starter was removed", async () => {
    const { storage, user, to } = await seed()
    const editor = await user("ed@x.com", "editor")
    await storage.setUserStatus(editor.id, "removed")
    expect(await to(editor.id)).toEqual(ADMINS)
  })

  it("every active Admin when the starter cannot open an invited project, and the starter once invited", async () => {
    const { storage, user, project, to } = await seed("invited")
    const editor = await user("ed@x.com", "editor")
    expect(await to(editor.id)).toEqual(ADMINS)
    await storage.addProjectMember({ projectId: project.id, userId: editor.id })
    expect(await to(editor.id)).toEqual(["ed@x.com"])
  })

  it("every active Admin when nobody is known to have started it, or the account is gone", async () => {
    const { to } = await seed()
    expect(await to(null)).toEqual(ADMINS)
    expect(await to("no-such-user")).toEqual(ADMINS)
  })

  it("never the built-in local account, as starter or as Admin", async () => {
    const { operator, to } = await seed()
    expect(await to(operator.id)).toEqual(ADMINS)
  })

  it("uses the role the starter has NOW", async () => {
    const { storage, user, to } = await seed()
    const editor = await user("ed@x.com", "editor")
    await storage.updateUserRole(editor.id, "viewer")
    expect(await to(editor.id)).toEqual(ADMINS)
  })
})
