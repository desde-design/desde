import { describe, expect, it } from "vitest"
import { branchFromLink, branchHref } from "../../server/serve/branch-link"

describe("a branch's link", () => {
  it("is the branch's name, with its slashes, and nobody's name", () => {
    expect(branchHref("checkout", "main")).toBe("/project/checkout/main")
    expect(branchHref("checkout", "feat/New card")).toBe("/project/checkout/feat/New%20card")
  })

  it.each(["main", "feat/New card", "功能", "100%", "a%20b", "what?#now", "v1.2"])("opens %s again", (branch) => {
    const parts = branchHref("checkout", branch).split("/").slice(3)
    expect(branchFromLink(parts)).toBe(branch)
  })

  it("has no answer for a link that can't be read", () => {
    expect(branchFromLink(["%E0%A4%A"])).toBeNull()
  })
})
