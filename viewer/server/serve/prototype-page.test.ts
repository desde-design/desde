import { describe, expect, it } from "vitest"
import { linkNotValidPageHtml } from "../api/auth-confirm-page"
import { memoryWaitPage } from "./memory-wait"
import { prototypePageHtml } from "./prototype-page"

const stylesOf = (html: string): string[] => (/<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "").split("\n").filter(Boolean)

describe("a page in the prototype's place", () => {
  it("has the look of the sign-in pages, from the same styles", () => {
    const own = stylesOf(prototypePageHtml({ title: "Stopped", text: "It stopped." }))
    expect(own.length).toBeGreaterThan(3)
    expect(stylesOf(linkNotValidPageHtml())).toEqual(expect.arrayContaining(own))
  })

  it("has one heading, and never lets a reason become markup", () => {
    const page = prototypePageHtml({ title: "Stopped", text: 'It uses <b>nothing</b> & "x".' })
    expect(page).toContain("<title>Stopped</title>")
    expect(page).toContain("<h1>Stopped</h1>")
    expect(page).toContain("<p>It uses &lt;b&gt;nothing&lt;/b&gt; &amp; &quot;x&quot;.</p>")
  })

  it("loads nothing from the prototype's own address, where Desde's files aren't", () => {
    for (const page of [prototypePageHtml({ title: "Stopped", text: "" }), prototypePageHtml(memoryWaitPage({ used: 1, budget: 2, inUseMs: 120_000 }, 5))]) {
      expect([...page.matchAll(/(?:src|href)="([^"]*)"|url\(([^)]*)\)/g)].map((m) => m[1] ?? m[2])).toEqual(
        expect.arrayContaining([expect.stringMatching(/^https:\/\/fonts\./)]),
      )
      expect(page).not.toMatch(/(?:src|href)="\/|url\("?\//)
    }
  })
})
