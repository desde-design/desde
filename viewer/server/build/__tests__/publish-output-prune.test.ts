import { describe, expect, it, vi } from "vitest"
import type { RetentionStorage } from "../retention"
import { pruneSupersededDeploymentAssets } from "../publish-output"

/** A project with no repo that opens `d-active`. `listed` is what the listing answers. */
const storageWith = (listed: Promise<unknown>) =>
  ({
    listDeployments: () => listed,
    getProject: async () => ({ activeDeploymentId: "d-active", repoConfig: null }),
    listProjectBranches: async () => [],
  }) as unknown as RetentionStorage
const row = (id: string, over: object = {}) => ({ id, branch: null, status: "deployed", activatedAt: "2026-09-12T00:00:00.000Z", ...over })

describe("pruneSupersededDeploymentAssets", () => {
  /**
   * Codex round 32. A loopback listener pinned to a superseded deployment
   * outlived its assets until the idle reap, holding one of a container's
   * twenty fixed ports each; the hook is how the registry closes it first.
   */
  it("awaits beforeRemove for each stale deployment before deleting its assets", async () => {
    const ids = ["d-active", "d2", "d3", "d4", "d5", "d-stale-a", "d-stale-b"]
    const storage = storageWith(Promise.resolve(ids.map((id) => row(id))))
    const calls: string[] = []
    const assets = {
      deleteDeployment: vi.fn(async (id: string) => {
        calls.push(`delete:${id}`)
      }),
    }
    await pruneSupersededDeploymentAssets(storage, assets, "p1", async (id) => {
      calls.push(`before:${id}`)
    })
    expect(calls).toEqual(["before:d-stale-a", "delete:d-stale-a", "before:d-stale-b", "delete:d-stale-b"])
  })

  it("leaves a building row alone, however far past the retention window it sits (codex round 54)", async () => {
    const rows = [
      ...["d-active", "d2", "d3", "d4", "d5"].map((id) => row(id)),
      row("d-building", { status: "building", activatedAt: null }),
      // Marked deployed but not yet activated: the same build one write later (codex round 55).
      row("d-activating", { activatedAt: null }),
      row("d-stale"),
    ]
    const storage = storageWith(Promise.resolve(rows))
    const before: string[] = []
    const assets = { deleteDeployment: vi.fn().mockResolvedValue(undefined) }
    await pruneSupersededDeploymentAssets(storage, assets, "p1", async (id) => {
      before.push(id)
    })
    expect(before).toEqual(["d-stale"])
    expect(assets.deleteDeployment.mock.calls.map(([id]) => id)).toEqual(["d-stale"])
  })

  it("a rejecting beforeRemove skips that deployment's delete and continues the sweep", async () => {
    const ids = ["d-active", "d2", "d3", "d4", "d5", "d-stale-a", "d-stale-b"]
    const storage = storageWith(Promise.resolve(ids.map((id) => row(id))))
    const assets = { deleteDeployment: vi.fn().mockResolvedValue(undefined) }
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      await pruneSupersededDeploymentAssets(storage, assets, "p1", async (id) => {
        if (id === "d-stale-a") throw new Error("listener would not close")
      })
      expect(assets.deleteDeployment.mock.calls.map(([id]) => id)).toEqual(["d-stale-b"])
      expect(error).toHaveBeenCalledTimes(1)
    } finally {
      error.mockRestore()
    }
  })

  it("resolves, and deletes nothing, when the deployment listing rejects", async () => {
    // Codex round 11. Both callers run this after the deployment is marked
    // active; a rejection here used to fail the activation they had just
    // recorded.
    const storage = storageWith(Promise.reject(new Error("db locked")))
    const assets = { deleteDeployment: vi.fn().mockResolvedValue(undefined) }
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      await expect(pruneSupersededDeploymentAssets(storage, assets, "p1")).resolves.toBeUndefined()
      expect(assets.deleteDeployment).not.toHaveBeenCalled()
      expect(error).toHaveBeenCalledTimes(1)
    } finally {
      error.mockRestore()
    }
  })
})
