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

  it("shows the loading cat only while something loads, and never where a policy could block it", () => {
    const starting = { title: "Starting", text: "", retry: { seconds: 2 }, isLoading: true }
    const cat = /<img src="data:image\/webp;base64,UklGR[^"]{10000,}" width="80" height="80" alt="">/
    expect(prototypePageHtml(starting)).toMatch(cat)
    expect(prototypePageHtml(starting, { scripts: false })).not.toContain("<img")
    expect(prototypePageHtml({ ...starting, isLoading: false })).not.toContain("<img")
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
