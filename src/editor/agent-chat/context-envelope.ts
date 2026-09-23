/**
 * The lines of the per-turn context envelope: which page the user is on and
 * what they have selected. Shared by both chat runtimes (the Claude Agent SDK
 * lane and the neutral loop), which each wrap these lines in their own
 * random-tagged block. Pure: no I/O, no randomness.
 */

import type { ChatPageSnapshot, ChatSelectionSnapshot } from './types'

/** At most this many text fields are named for one selection. */
const MAX_TEXT_FIELDS = 3
/** Each field's text is cut to this many characters. */
const MAX_TEXT_CHARS = 80

/**
 * The visible text of a selection, for the envelope's `text=` field.
 *
 * This is what tells two copies of one mapped element apart. A `.map()` in
 * source renders every item from ONE source position, and on a site that
 * repeats a section layout two pages can produce byte-identical selectors, so
 * `at=` and `selector=` both collide. The label ("LinkedIn", "Read
 * Principles") does not (modesigns, 2026-09-22).
 *
 * Returns undefined when the selection has no text.
 */
export function selectionTextOf(
  fields: ReadonlyArray<{ value: string }> | undefined,
): string | undefined {
  if (!fields) return undefined
  const seen = new Set<string>()
  const values: string[] = []
  for (const field of fields) {
    const value = field.value.replace(/\s+/g, ' ').trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    values.push(
      value.length > MAX_TEXT_CHARS ? `${value.slice(0, MAX_TEXT_CHARS)}…` : value,
    )
    if (values.length === MAX_TEXT_FIELDS) break
  }
  return values.length > 0 ? values.join(' / ') : undefined
}

export function buildContextLines(
  selection: ChatSelectionSnapshot | undefined,
  page: ChatPageSnapshot | undefined,
): string[] {
  const lines: string[] = []
  if (page) {
    const parts: string[] = []
    if (page.route) parts.push(`route=${JSON.stringify(page.route)}`)
    if (page.framework) parts.push(`framework=${JSON.stringify(page.framework)}`)
    if (page.title) parts.push(`title=${JSON.stringify(page.title)}`)
    if (parts.length > 0) lines.push(`Page: ${parts.join(', ')}`)
  }
  if (selection) {
    const parts: string[] = []
    if (selection.text) parts.push(`text=${JSON.stringify(selection.text)}`)
    if (selection.componentName)
      parts.push(`component=${JSON.stringify(selection.componentName)}`)
    if (selection.componentFile)
      parts.push(`file=${JSON.stringify(selection.componentFile)}`)
    if (selection.editTarget) {
      parts.push(
        `at=${JSON.stringify(
          `${selection.editTarget.file}:${selection.editTarget.line}:${selection.editTarget.column}`,
        )}`,
      )
    }
    parts.push(`selector=${JSON.stringify(selection.selector)}`)
    lines.push(`Selection: ${parts.join(', ')}`)
  }
  return lines
}
