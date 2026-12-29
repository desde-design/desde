import { readFileSync } from "node:fs"
import type { Request, Response } from "express"
import { escapeHtml, htmlPage } from "../shared/html-page"

/** What Desde shows in a prototype's place when it can't show the prototype. */
export interface PrototypePage {
  title: string
  text: string
  /** It asks for the prototype again after each `seconds`, and shows them passing with `countdown`. */
  retry?: { seconds: number; countdown?: boolean }
  /** Something is loading, so the page shows the same cat as the rest of Desde. */
  isLoading?: boolean
}

let cat: string | null = null
/** In the page itself, because a prototype's address serves none of Desde's files. */
function loadingCat(): string {
  cat ??= readFileSync(new URL("../../../src/assets/loading-cat.webp", import.meta.url)).toString("base64")
  return `<img src="data:image/webp;base64,${cat}" width="80" height="80" alt="">\n`
}

/** Puts the cat where `ProjectLoader` has it just before, so it stays in place and only the text changes. */
const LOADING_STYLES = "main{justify-content:flex-start;gap:12px;padding-top:max(32px,calc(50vh - 56px));}\n"

/** On a request from a page that waits: it only asks whether there is something else to show. */
export const ASK_HEADER = "x-desde-ask"
/** The title of the page that is in the prototype's place now. */
export const PAGE_HEADER = "x-desde-page"

export const isAsking = (req: Request): boolean => req.get(ASK_HEADER) !== undefined

/** Tells a page that waits to load again. The prototype doesn't notice. */
export function answerReady(res: Response): void {
  res.status(204).setHeader("Cache-Control", "no-store")
  res.end()
}

/**
 * Loading the whole page for each try would make it flicker, so it asks, and
 * loads again only when the answer isn't this page. A server that is away
 * gives no answer, or one from a proxy in front of it, and the page stays.
 *
 * It goes by the clock: a browser slows the timers of a tab in the background.
 */
const retryScript = (title: string, seconds: number): string => `
const line = document.getElementById("retry")
let next = Date.now() + ${seconds * 1000}
let asking = false
async function ask() {
  try {
    const answer = await fetch(location.href, { headers: { "${ASK_HEADER}": "1" }, cache: "no-store" })
    const page = answer.headers.get("${PAGE_HEADER}")
    if (page === null ? answer.status < 500 : page !== ${JSON.stringify(title)}) location.reload()
  } catch {}
}
setInterval(async () => {
  if (asking) return
  const left = Math.min(${seconds}, Math.round((next - Date.now()) / 1000))
  if (line) line.textContent = left > 0 ? "Retrying in " + left + (left === 1 ? " second" : " seconds") : "Retrying"
  if (left > 0) return
  asking = true
  await ask()
  asking = false
  next = Date.now() + ${(seconds + 1) * 1000}
}, 1000)
`

/**
 * Without `scripts` the browser loads the whole page again for each try. That
 * is for a server with a security policy of its own, which may block them. It
 * may block the cat too, and each try would load that again.
 */
export function prototypePageHtml({ title, text, retry, isLoading }: PrototypePage, { scripts = true } = {}): string {
  const hasCat = isLoading === true && scripts
  const copy = [`<h1>${escapeHtml(title)}</h1>`, `<p>${escapeHtml(text)}</p>`]
  if (retry?.countdown) copy.push(`<p id="retry">Retrying ${scripts ? "in" : "every"} ${retry.seconds} seconds</p>`)
  if (retry && scripts) copy.push(`<script>${retryScript(title, retry.seconds)}</script>`)
  return htmlPage({
    title,
    head: retry && !scripts ? `<meta http-equiv="refresh" content="${retry.seconds}">` : "",
    styles: `${retry?.countdown ? "#retry{font-variant-numeric:tabular-nums;}\n" : ""}${hasCat ? LOADING_STYLES : ""}`,
    above: hasCat ? loadingCat() : "",
    copy: copy.join("\n"),
  })
}

/**
 * `csp` is the policy the prototype itself would get. These pages never get a
 * looser one. `ownPolicy` is `ViewerConfig.prototypeCsp`, which may replace it.
 */
export function sendPrototypePage(
  res: Response,
  status: number,
  page: PrototypePage,
  { csp, ownPolicy = null }: { csp: string | null; ownPolicy?: string | null },
): void {
  res.status(status).type("text/html")
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader(PAGE_HEADER, page.title)
  if (csp !== null) res.setHeader("Content-Security-Policy", csp)
  if (page.retry) res.setHeader("Retry-After", String(page.retry.seconds))
  // A page that asks reads only the headers.
  if (isAsking(res.req)) res.end()
  else res.send(prototypePageHtml(page, { scripts: ownPolicy === null || ownPolicy === "off" }))
}
