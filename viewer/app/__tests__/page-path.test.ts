import { describe, expect, it } from "vitest"
import { pagePath } from "../project/page-path"

describe("pagePath", () => {
  it("shows the path in the prototype, not its address", () => {
    expect(pagePath("http://demo.apps.desde.localhost:3100/workspaces?tab=all#top")).toBe("/workspaces?tab=all#top")
  })
  it("never shows the key that opens the prototype", () => {
    expect(pagePath("http://wv-abc.apps.desde.localhost:3100/?~c=the-key")).toBe("/")
    expect(pagePath("http://wv-abc.apps.desde.localhost:3100/a?tab=all&~c=the-key")).toBe("/a?tab=all")
    expect(pagePath("https://desde.example.com/p/demo/~c/the.key/a")).toBe("/a")
  })
  it("leaves out the part of the path that belongs to Desde", () => {
    expect(pagePath("https://desde.example.com/p/demo/a/b")).toBe("/a/b")
    expect(pagePath("https://desde.example.com/p/demo")).toBe("/")
  })
  it("leaves the prototype's own query as it wrote it", () => {
    expect(pagePath("http://demo.test/?q=a%20b&flag")).toBe("/?q=a%20b&flag")
  })
  it("shows nothing for an address it can't read", () => {
    expect(pagePath("about:srcdoc")).toBeNull()
    expect(pagePath("nonsense")).toBeNull()
  })
})
