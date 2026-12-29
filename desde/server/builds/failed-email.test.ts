import { describe, expect, it } from "vitest"
import { InMemoryStorage } from "../shared/storage/in-memory-storage"
import type { InstanceRole, ProjectAccess } from "../shared/storage/types"
import { upsertTestUser } from "../__tests__/user-fixtures"
import {
  deploymentFailedEmail,
  deploymentFailureRecipient,
  type DeploymentFailedEmailInput,
} from "./failed-email"

function input(over: Partial<DeploymentFailedEmailInput> = {}): DeploymentFailedEmailInput {
  return {
    deploymentId: "dep-1",
    projectName: "Checkout redesign",
    projectSlug: "checkout",
    failedStep: "Install",
    failureReason: "Install failed",
    commitMessage: "Add payment step",
    commitSha: "0123456789abcdef",
    branch: null,
    mainBranch: "main",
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
    expect(deploymentFailedEmail(input()).subject).toBe("Build failed: Checkout redesign")
  })

  it("strips control characters from the subject", () => {
    const { subject } = deploymentFailedEmail(input({ projectName: "A\r\nBcc: x@y.com\u0007" }))
    expect(subject).toBe("Build failed: A Bcc: x@y.com")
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
    [null, null, "The build failed."],
  ])("says what failed: step %s, reason %s", (failedStep, failureReason, expected) => {
    const body = text(deploymentFailedEmail(input({ failedStep, failureReason })).html)
    expect(body.startsWith(`${expected} Version:`)).toBe(true)
  })

  it("names the version by commit message, then short commit id, then not at all", () => {
    expect(text(deploymentFailedEmail(input()).html)).toContain('Version: &quot;Add payment step&quot;')
    expect(text(deploymentFailedEmail(input({ commitMessage: null })).html)).toContain("Version: 0123456 ")
    expect(text(deploymentFailedEmail(input({ commitMessage: null, commitSha: null })).html)).not.toContain("Version:")
  })

  it("names the branch, and leaves the line out for an upload", () => {
    expect(text(deploymentFailedEmail(input({ branch: "a<b" })).html)).toContain("Branch: a&lt;b")
    expect(text(deploymentFailedEmail(input()).html)).not.toContain("Branch:")
  })

  it("says what is live", () => {
    expect(text(deploymentFailedEmail(input()).html)).toContain("The last build that worked is still shown.")
    expect(text(deploymentFailedEmail(input({ hasLiveVersion: false })).html)).toContain("Nothing is built yet.")
  })

  it("links to that deployment's details", () => {
    const { html } = deploymentFailedEmail(input({ projectSlug: "a b", deploymentId: "d&1" }))
    expect(html).toContain('href="https://viewer.example.com/projects/a%20b?deployment=d%261"')
    expect(text(html)).toContain("See the log")
  })

  it("links to the page of the branch that failed, and to the project for its main branch", () => {
    const link = (branch: string) => deploymentFailedEmail(input({ projectSlug: "shop", branch, mainBranch: "main", deploymentId: "d1" })).html
    expect(link("feat/new cart")).toContain('href="https://viewer.example.com/projects/shop/feat/new%20cart?deployment=d1"')
    expect(link("main")).toContain('href="https://viewer.example.com/projects/shop?deployment=d1"')
  })

  it("escapes every value it is given", () => {
    const evil = `<img src=x onerror="alert(1)">`
    const { html } = deploymentFailedEmail(
      input({ projectName: evil, failedStep: evil, failureReason: evil, commitMessage: evil, projectSlug: evil, deploymentId: evil }),
    )
    expect(html).not.toContain("<img src=x")
    expect(html).not.toContain("onerror=\"")
  })

  it("offers no unsubscribe link", () => {
    const { html } = deploymentFailedEmail(input())
    expect(html.toLowerCase()).not.toContain("unsubscribe")
  })
})

describe("who gets the failed deployment email", () => {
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
    const recipientFor = async (startedByUserId: string | null) => {
      const d = await storage.createDeployment({ projectId: project.id, startedByUserId })
      return (await deploymentFailureRecipient(storage, d, project))?.email ?? null
    }
    return { storage, user, admin, admin2, operator, project, recipientFor }
  }

  it("the person who started the deployment, when they are an Admin or Editor who can open the project", async () => {
    const { user, admin, recipientFor } = await seed()
    const editor = await user("ed@x.com", "editor")
    expect(await recipientFor(editor.id)).toBe("ed@x.com")
    expect(await recipientFor(admin.id)).toBe("admin@x.com")
  })

  it("nobody, when a Viewer started the deployment, because a Viewer cannot fix it", async () => {
    const { user, recipientFor } = await seed()
    expect(await recipientFor((await user("v@x.com", "viewer")).id)).toBeNull()
  })

  it("nobody, when the person who started the deployment has been removed", async () => {
    const { storage, user, recipientFor } = await seed()
    const editor = await user("ed@x.com", "editor")
    await storage.setUserStatus(editor.id, "removed")
    expect(await recipientFor(editor.id)).toBeNull()
  })

  it("nobody, when the person who started the deployment cannot open the project, until they are invited to it", async () => {
    const { storage, user, project, recipientFor } = await seed("invited")
    const editor = await user("ed@x.com", "editor")
    expect(await recipientFor(editor.id)).toBeNull()
    await storage.addProjectMember({ projectId: project.id, userId: editor.id })
    expect(await recipientFor(editor.id)).toBe("ed@x.com")
  })

  it("nobody, when no account is recorded as starting the deployment, or that account no longer exists", async () => {
    const { recipientFor } = await seed()
    expect(await recipientFor(null)).toBeNull()
    expect(await recipientFor("no-such-user")).toBeNull()
  })

  it("nobody, when the built-in local account started the deployment, because its address cannot receive mail", async () => {
    const { operator, recipientFor } = await seed()
    expect(await recipientFor(operator.id)).toBeNull()
  })

  it("goes by the role the person has when the email is sent, not when the deployment started", async () => {
    const { storage, user, recipientFor } = await seed()
    const editor = await user("ed@x.com", "editor")
    await storage.updateUserRole(editor.id, "viewer")
    expect(await recipientFor(editor.id)).toBeNull()
  })
})
