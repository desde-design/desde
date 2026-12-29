/** As much of Claude's sentence as an entry in History keeps. */
export const MAX_SAID = 200

/** The first sentence is at the start, and an answer can be very long. */
const LOOK_AT = 4000

/** One line of plain text of at most `MAX_SAID` characters, or null. It is somebody else's text: a model's, or any client's. */
export function tidySentence(value: unknown): string | null {
  if (typeof value !== "string") return null
  const line = value
    .slice(0, LOOK_AT)
    .replace(/\s+/g, " ")
    // Control characters, halves of a pair, and the marks that turn the direction of text around.
    .replace(/[\p{Cc}\p{Cs}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, "")
    .trim()
  if (line === "") return null
  if (line.length <= MAX_SAID) return line
  let cut = ""
  for (const letter of line) {
    if (cut.length + letter.length > MAX_SAID - 1) break
    cut += letter
  }
  const space = cut.lastIndexOf(" ")
  return `${(space > MAX_SAID / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
}

function withoutMarkdown(text: string): string {
  return text
    .replace(/!?\[([^\][]*)\]\([^()\s]*\)/g, "$1")
    .replace(/`+([^`]+)`+/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|[\s(])[*_]{1,2}([^\s*_](?:[^*_]*[^\s*_])?)[*_]{1,2}(?=$|[\s).,:;!?])/g, "$1$2")
}

/** The paragraphs and list items of an answer. Leaves out headings, tables and code. */
function paragraphs(answer: string): string[] {
  const found: string[] = []
  let open = false
  let isCode = false
  for (const line of answer.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      isCode = !isCode
      open = false
      continue
    }
    if (isCode) continue
    if (/^\s*($|#{1,6}\s|\||([-*_]\s*){3,}$)/.test(line)) {
      open = false
      continue
    }
    const item = /^\s*(?:[-*+]|\d+[.)]|>)\s+(.*)$/.exec(line)
    if (item || !open) found.push(item?.[1] ?? line)
    else found[found.length - 1] += ` ${line}`
    open = true
  }
  return found
}

/**
 * What Claude says first about its turn. The rest of the answer never leaves
 * the local computer. "Done." alone says nothing, so the next sentence comes along.
 */
export function firstSentence(answer: string | undefined): string | null {
  const segmenter = new Intl.Segmenter("en", { granularity: "sentence" })
  const sentences: string[] = []
  for (const paragraph of paragraphs((answer ?? "").slice(0, LOOK_AT))) {
    const text = withoutMarkdown(paragraph).replace(/\s+/g, " ").trim()
    for (const { segment } of segmenter.segment(text)) {
      if (segment.trim() !== "") sentences.push(segment.trim())
    }
    if (sentences.length > 1) break
  }
  const [first, second] = sentences
  if (first === undefined) return null
  const isLeadIn = first.split(" ").length <= 2 && /[.!]$/.test(first)
  return tidySentence(isLeadIn && second !== undefined ? `${first} ${second}` : first)
}
