import type { Response } from "express"
import { escapeHtml, htmlPage } from "../html-page"

/** What Desde shows in a prototype's place when it can't show the prototype. */
export interface PrototypePage {
  title: string
  text: string
  /** It loads again after this many seconds. */
  retrySeconds?: number
}

export function prototypePageHtml({ title, text, retrySeconds }: PrototypePage): string {
  return htmlPage({
    title,
    head: retrySeconds === undefined ? "" : `<meta http-equiv="refresh" content="${retrySeconds}">`,
    copy: `<h1>${escapeHtml(title)}</h1>\n<p>${escapeHtml(text)}</p>`,
  })
}

/** `csp` is the prototype's own policy. These pages never get a looser one. */
export function sendPrototypePage(res: Response, status: number, page: PrototypePage, csp: string | null): void {
  res.status(status).type("text/html")
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("X-Content-Type-Options", "nosniff")
  if (csp !== null) res.setHeader("Content-Security-Policy", csp)
  if (page.retrySeconds !== undefined) res.setHeader("Retry-After", String(page.retrySeconds))
  res.send(prototypePageHtml(page))
}
