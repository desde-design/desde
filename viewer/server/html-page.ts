/**
 * The look of the pages that the server writes itself: signing in, and what
 * shows in a prototype's place while there is none.
 *
 * Express sends these, not Next, so there is no Tailwind build behind them.
 * The values are a copy of the app's own, by hand. Everything they need is in
 * the page itself, because a prototype's address serves none of Desde's files.
 */

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

/**
 * The theme's light palette, as literals.
 *
 * Every value is the resolved sRGB of the token of the same name under
 * `[data-theme="teal"]` in `src/styles/globals.css` — the theme the shipped
 * app hard-codes. Each is declared twice at the point of use: hex first for
 * anything predating `oklch()`, then the oklch the token actually carries.
 * Dark mode is deliberately absent (it is not designed yet), so these pages
 * are light in both schemes, exactly like the app.
 */
const PALETTE = {
  background: ["#fbfaf7", "oklch(0.986 0.004 92)"],
  foreground: ["#0c0a09", "oklch(0.147 0.004 49.25)"],
  mutedForeground: ["#79716b", "oklch(0.553 0.013 58.071)"],
  primary: ["#00918a", "oklch(0.575 0.135 190)"],
  primaryForeground: ["#f7fdfd", "oklch(0.99 0.006 190)"],
} as const

/** `color: <hex>; color: <oklch>;` — the fallback pair, as a declaration. */
export function tone(property: string, token: keyof typeof PALETTE): string {
  const [hex, oklch] = PALETTE[token]
  return `${property}:${hex};${property}:${oklch};`
}

/**
 * Sizes come from the product's named type ramp, which is anchored on 13px:
 * `text-sm` is 12, `text-base` 13, `text-lg` 15, `text-2xl` 19. The body
 * weight of 300 is copied from the app rather than invented.
 */
const STYLES = `*{box-sizing:border-box;}
body{margin:0;${tone("background", "background")}${tone("color", "foreground")}font-family:"DM Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-weight:300;-webkit-font-smoothing:antialiased;}
main{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:24px;padding:32px 32px 96px;text-align:center;}
.copy{display:flex;flex-direction:column;align-items:center;gap:8px;max-width:384px;}
h1{margin:0;font-size:15px;font-weight:400;line-height:1.4;}
p{margin:0;font-size:13px;line-height:1.5;${tone("color", "mutedForeground")}}`

export interface HtmlPage {
  title: string
  /** Markup. The caller escapes what it didn't write itself. */
  copy: string
  /** Markup above the copy. */
  above?: string
  head?: string
  styles?: string
}

/**
 * One statement in the middle of the page, with no card.
 *
 * DM Sans comes from Google Fonts by `<link>`, which is exactly how the app
 * itself loads it (`viewer/app/layout.tsx` explains why `next/font` was
 * turned down). An instance with no outbound network falls through to the
 * system sans, same as the app.
 */
export function htmlPage({ title, copy, above = "", head = "", styles = "" }: HtmlPage): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">${head}<title>${escapeHtml(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:opsz,wght@9..40,300..500&display=swap" rel="stylesheet">
<style>
${STYLES}
${styles}</style></head>
<body><main>
${above}<div class="copy">
${copy}
</div>
</main></body></html>`
}
