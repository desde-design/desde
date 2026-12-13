import { describe, expect, it } from "vitest"
import { projectMetaLine } from "./project-meta-line"

const hoursAgo = (n: number) => new Date(Date.now() - n * 60 * 60 * 1000).toISOString()
const live = { status: "deployed" as const, createdAt: hoursAgo(3) }

describe("projectMetaLine", () => {
  it("is what it always was when no deployment has failed", () => {
    for (const latestFailure of [undefined, null]) {
      expect(projectMetaLine({ activeDeployment: live, latestFailure })).toBe("Deployed 3h ago")
      expect(projectMetaLine({ activeDeployment: null, latestFailure })).toBe("Never deployed")
      expect(projectMetaLine({ latestFailure })).toBe("Never deployed")
      expect(
        projectMetaLine({ activeDeployment: { status: "building", createdAt: hoursAgo(0) }, latestFailure }),
      ).toBe("Building now")
      expect(
        projectMetaLine({ activeDeployment: { status: "failed", createdAt: hoursAgo(1) }, latestFailure }),
      ).toBe("Failed 1h ago")
    }
  })

  it("says the latest deployment failed, over the live version's date", () => {
    expect(
      projectMetaLine({
        activeDeployment: live,
        latestFailure: { deploymentId: "d2", liveVersionCreatedAt: live.createdAt },
      }),
    ).toBe("Latest deployment failed")
  })

  it("says the first one failed when nothing is live", () => {
    expect(
      projectMetaLine({
        activeDeployment: null,
        latestFailure: { deploymentId: "d1", liveVersionCreatedAt: null },
      }),
    ).toBe("First deployment failed")
  })
})
