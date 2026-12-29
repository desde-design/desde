import { describe, expect, it } from "vitest"
import { addressOfPage, pagePath } from "../project/page-path"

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
})
