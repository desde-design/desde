import { describe, expect, it } from "vitest"
import { addressOfPage, framePrefix, pageKeyInProject, pagePath } from "../projects/page-path"

describe("pagePath", () => {
  it("shows the path in the prototype, not its address", () => {
    expect(pagePath("http://demo.apps.desde.localhost:3100/workspaces?tab=all#top")).toBe("/workspaces?tab=all#top")
  })
  it("never shows the key that opens the prototype", () => {
    expect(pagePath("http://wv-abc.apps.desde.localhost:3100/?~c=the-key")).toBe("/")
    expect(pagePath("http://wv-abc.apps.desde.localhost:3100/a?tab=all&~c=the-key")).toBe("/a?tab=all")
    expect(pagePath("https://desde.example.com/p/demo/~c/the.key/a", "/p/demo/~c/the.key/")).toBe("/a")
  })
  it("leaves out the part of the path that belongs to Desde", () => {
    expect(pagePath("https://desde.example.com/p/demo/a/b", "/p/demo/")).toBe("/a/b")
    expect(pagePath("https://desde.example.com/p/demo", "https://desde.example.com/p/demo/")).toBe("/")
  })
  it("knows the key when the prototype wrote its query again", () => {
    expect(pagePath("http://wv-abc.apps.desde.localhost:3100/a?%7Ec=the-key&tab=all")).toBe("/a?tab=all")
  })
  it("keeps a page of the prototype's own that starts with /p/", () => {
    expect(pagePath("http://wv-abc.apps.desde.localhost:3100/p/shoes/red", "http://wv-abc.apps.desde.localhost:3100/?~c=the-key")).toBe("/p/shoes/red")
  })
  it("leaves the prototype's own query as it wrote it", () => {
    expect(pagePath("http://demo.test/?q=a%20b&flag")).toBe("/?q=a%20b&flag")
  })
  it("shows nothing for an address it can't read", () => {
    expect(pagePath("about:srcdoc")).toBeNull()
    expect(pagePath("nonsense")).toBeNull()
  })
})

describe("addressOfPage", () => {
  const FIRST = "http://wv-abc.apps.desde.localhost:3100/?~c=the-key"

  it("opens a page with the same key as the first page", () => {
    expect(addressOfPage(FIRST, "/workspaces?tab=all#top")).toBe(
      "http://wv-abc.apps.desde.localhost:3100/workspaces?~c=the-key&tab=all#top",
    )
    expect(addressOfPage(FIRST, "/")).toBe(FIRST)
  })
  it("needs no key where the first page has none", () => {
    expect(addressOfPage("http://127.0.0.1:3101/", "/a?q=1")).toBe("http://127.0.0.1:3101/a?q=1")
  })
  it("never leaves the prototype's own address, whatever page it says it is on", () => {
    expect(new URL(addressOfPage(FIRST, "//evil.example/a")).host).toBe("wv-abc.apps.desde.localhost:3100")
    expect(new URL(addressOfPage(FIRST, "/@evil.example")).host).toBe("wv-abc.apps.desde.localhost:3100")
  })
  it("keeps the part of a shared address that belongs to Desde", () => {
    expect(addressOfPage("https://desde.example.com/p/br-x/~c/the.key/", "/a/b?q=1#top")).toBe(
      "https://desde.example.com/p/br-x/~c/the.key/a/b?q=1#top",
    )
    expect(addressOfPage("/p/demo/", "/a?q=1")).toBe("/p/demo/a?q=1")
    expect(addressOfPage("/p/demo/", "/")).toBe("/p/demo/")
  })
  it("opens the first page when the page would be outside the prototype", () => {
    expect(addressOfPage("/p/demo/", "/../other/a")).toBe("/p/demo/")
    expect(addressOfPage("/p/demo/~c/the.key/", "/%2e%2e/%2e%2e/~c/x")).toBe("/p/demo/~c/the.key/")
  })
})

describe("the page a comment is on", () => {
  const SHARED = "https://desde.example.com/p/br-x/~c/the.key/a?q=1"
  it("is the same page on every branch and in every build", () => {
    expect(pageKeyInProject("/p/br-x/~c/the.key/a#top", "/p/br-x/~c/the.key/")).toBe("/a#top")
    expect(pageKeyInProject("/p/demo", "/p/demo/")).toBe("/")
    expect(framePrefix(SHARED, "/p/br-x/~c/the.key/")).toBe("/p/br-x/~c/the.key")
    expect(framePrefix("https://desde.example.com/p/demo", "/p/demo/")).toBe("/p/demo")
    // Before the frame said where it is.
    expect(framePrefix("", "https://desde.example.com/p/demo/")).toBe("/p/demo")
  })
  it("is the path itself where the prototype has its own address", () => {
    const first = "http://wv-abc.apps.desde.localhost:3100/?~c=the-key"
    expect(pageKeyInProject("/p/shoes/red", first)).toBe("/p/shoes/red")
    expect(framePrefix("http://wv-abc.apps.desde.localhost:3100/p/shoes/red", first)).toBe("")
  })
})
