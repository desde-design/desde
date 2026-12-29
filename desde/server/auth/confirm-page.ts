/**
 * The interstitial a one-time sign-in link opens — invite (`dsi_`) and
 * sign-in link (`dss_`) alike.
 *
 * ## Why a link no longer redeems itself on the GET
 *
 * `GET /auth/invite/<token>` used to claim the token and mint a session on
 * the spot. That makes the link a credential any GET can spend, and a GET is
 * exactly what a link gets from things that were never the recipient: Slack
 * and iMessage unfurl pasted URLs, Outlook/Gmail security scanners fetch
 * every link in a message before delivery, and corporate mail gateways
 * rewrite-and-prefetch as a matter of policy. Each of those burns a
 * single-use token, and the person then clicks a link that is already dead —
 * with no way to tell that from an expired or revoked one, because every
 * failure deliberately collapses to the same `/denied` redirect.
 *
 * So the GET is now inert: it renders this page and touches no storage. The
 * REDEMPTION is the `POST` the page's one button performs, which no scanner
 * or unfurler issues.
 *
 * ## What the page may and may not say
 *
 * The GET verifies the token's FORMAT only (`parseOneTimeToken`), never its
 * existence. A page that differed for a live token and a random well-formed
 * one would be exactly the oracle the redemption route's uniform `/denied`
 * redirect exists to close — an anonymous caller could sort real links from
 * dead ones without spending either. So the body is a constant apart from the
 * form's `action`, which has to carry the token because that is where the
 * POST goes.
 *
 * A token that is not even well-formed gets the not-valid page below. That is
 * not a leak: the format check is a pure function of the string the caller
 * already holds, so it tells them nothing they did not know before they sent
 * it.
 *
 * ## No script, no auto-submit
 *
 * The button is a plain `<form method="post">` submit. An auto-submitting page
 * would put the redemption back on the navigation and undo the whole point; a
 * JS-driven button would break for anyone whose mail client opens links in a
 * stripped-down browser view. All three pages are inert HTML.
 *
 * ## Why the design system is copied here rather than imported
 *
 * These pages are served by Express, not Next, so there is no Tailwind build
 * behind them and no theme token to reach for. The colours, the font and the
 * sizes are in `../html-page.ts`, shared with the other pages the server
 * writes. The illustration, the wordmark and the button are here, a
 * hand-written copy of what the real sign-in page renders.
 * `desde/app/signin/page.tsx` is the original; keep the two in step by eye.
 *
 * Two assets cannot be copied, only served, so they come from their own
 * routes (`auth/page-assets.ts`): the portal illustration and the Chillax
 * face the wordmark is set in. Either one failing to load degrades to a page
 * that still reads correctly.
 */

import { escapeHtml, htmlPage, tone } from "../shared/html-page"
import { CATS_SVG_URL, PORTAL_SVG_URL, WORDMARK_FONT_URL } from "./page-assets"

/** What only these pages have: the illustration, the wordmark and the button. */
const STYLES = `@font-face{font-family:"Chillax";src:url("${WORDMARK_FONT_URL}") format("woff2");font-weight:200 700;font-style:normal;font-display:swap;}
.illustration{width:160px;height:160px;flex-shrink:0;}
.wordmark{font-family:"Chillax","DM Sans",sans-serif;font-size:19px;font-weight:500;letter-spacing:-0.025em;${tone("color", "primary")}}
form{margin:8px 0 0;}
button{display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 12px;border:1px solid transparent;border-radius:6px;font:inherit;font-size:12px;font-weight:400;${tone("background", "primary")}${tone("color", "primaryForeground")}cursor:pointer;transition:opacity .15s;}
button:hover{opacity:.8;}
button:active{transform:translateY(1px);}
`

/**
 * The shell all three pages share: illustration, wordmark, then centred copy
 * with no card (Mo, 2026-09-01).
 *
 * These pages carry one statement each, so a card would be a box drawn round
 * the only thing on screen. The real sign-in page keeps its card because it
 * holds a form with several methods in it; these do not. That is the whole
 * difference, and it is why the two surfaces stopped matching here on purpose.
 *
 * `noindex` because these URLs carry a credential in their path and must
 * never reach a search index; the route sends `Cache-Control: no-store`
 * alongside for the same reason.
 */
function pageShell(title: string, illustrationUrl: string, bodyHtml: string): string {
  return htmlPage({
    title,
    head: `<meta name="robots" content="noindex">`,
    styles: STYLES,
    above: `<img class="illustration" src="${illustrationUrl}" alt="">
<span class="wordmark">Desde</span>
`,
    copy: bodyHtml,
  })
}

/**
 * The confirmation page. `actionPath` is where the button posts — the SAME
 * path the browser is already on, so the token stays in the URL and nothing
 * else has to carry it.
 */
export function signInConfirmPageHtml(actionPath: string): string {
  const action = escapeHtml(actionPath)
  return pageShell(
    "Continue signing in",
    // The portal, not the cats: this is not an error. The reader is at the
    // door and about to go through it.
    PORTAL_SVG_URL,
    // The title no longer names the product: the wordmark is directly above
    // it, and copy is not where the reader learns what they are looking at.
    `  <h1>Continue signing in</h1>
  <p>This link signs you in when you press the button.</p>
  <form method="post" action="${action}">
    <button type="submit">Sign in</button>
  </form>`,
  )
}

/**
 * What a token that is not even well-formed gets. Says nothing about whether
 * any particular link exists — see this file's doc comment.
 */
export function linkNotValidPageHtml(): string {
  return pageShell(
    "Link not valid",
    CATS_SVG_URL,
    `  <h1>This link isn't valid</h1>
  <p>Ask whoever sent it for a new one.</p>`,
  )
}

/**
 * Fix wave 7, item 4. What the confirmation page's own form submit lands on
 * when `requireDocumentNavigation` (auth/routes.ts) refuses it — chiefly a
 * browser old enough to send no Fetch Metadata headers at all (Safari before
 * 16.4), where a bare JSON 403 would render as unreadable text with no
 * indication anything can be done about it.
 *
 * No form: unlike `linkNotValidPageHtml`, this is not a dead end because the
 * TOKEN was bad — it never got read. There is nothing to retry from this
 * page itself, only from a different browser, so the copy says that plainly
 * and echoes no token back.
 */
export function navigationRequiredPageHtml(): string {
  // "Headers" was our dialect, not the reader's, and "finish signing in" said
  // itself twice. The cause in their terms is the browser, and the action is
  // to open the same link somewhere else.
  return pageShell(
    "Can't finish signing in",
    CATS_SVG_URL,
    `  <h1>Can't finish signing in</h1>
  <p>This browser didn't send the information needed to sign you in safely. Open the link in an up-to-date browser and try again.</p>`,
  )
}
