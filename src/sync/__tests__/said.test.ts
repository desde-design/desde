import { describe, expect, it } from "vitest"
import { firstSentence, MAX_SAID, tidySentence } from "../said"

describe("the first sentence of Claude's answer", () => {
  it.each([
    ["The heading now says \"Hello\". I changed nothing else.", 'The heading now says "Hello".'],
    // File names and versions hold dots too.
    ["I changed `src/pages/overview.tsx` to use v2.1 of the card. Then I checked it.", "I changed src/pages/overview.tsx to use v2.1 of the card."],
    ["**Done:** the [button](https://example.com) is *blue* now.\n\nMore.", "Done: the button is blue now."],
    ["## Summary\n\nThe footer has three links now.\n- one", "The footer has three links now."],
    ["```tsx\nconst a = 1. \n```\nThe code above is new.", "The code above is new."],
    ["- Added a menu\n- Removed a link", "Added a menu"],
    ["The heading\nis shorter now. Bye.", "The heading is shorter now."],
    ["It keeps snake_case_names and 2 * 3 * 4. Yes.", "It keeps snake_case_names and 2 * 3 * 4."],
    // On its own, such a word says nothing about the change.
    ["Done. The heading is blue now. Anything else?", "Done. The heading is blue now."],
    ["Done!\n\nThe heading is blue now.", "Done! The heading is blue now."],
    ["Done.", "Done."],
  ])("%j", (answer, sentence) => {
    expect(firstSentence(answer)).toBe(sentence)
  })

  it.each([[undefined], [""], ["  \n "], ["```\nonly code\n```"], ["# Only a heading"]])("is null for %j", (answer) => {
    expect(firstSentence(answer)).toBeNull()
  })

  it("is cut at a word when it is too long", () => {
    const sentence = firstSentence(`${"word ".repeat(200)}end.`)!
    expect(sentence.length).toBeLessThanOrEqual(MAX_SAID)
    expect(sentence).toMatch(/word…$/)
    expect(tidySentence("x".repeat(5000))!.length).toBe(MAX_SAID)
  })

  it("holds one line of plain text, whatever came in", () => {
    expect(tidySentence("a\nDesde-Entry: hand\u0000\u001b[31m b\u202Etxt.exe\uD800 c")).toBe("a Desde-Entry: hand[31m btxt.exe c")
    expect(tidySentence(7)).toBeNull()
  })

  it("is quick with a very long answer", () => {
    const from = Date.now()
    firstSentence("*_`[(".repeat(400_000))
    firstSentence(`${"a ".repeat(1_000_000)}`)
    expect(Date.now() - from).toBeLessThan(1000)
  })
})
