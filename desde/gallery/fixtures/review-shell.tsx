"use client"

import { useEffect, useState } from "react"
import { FollowLaptopProvider } from "../../app/projects/follow-laptop"
import { ReviewShell, type ReviewShellProject } from "../../app/projects/[slug]/review-shell"
import type { SyncProblem } from "@/lib/sync-problem"
import type { WorkingVersionList, WorkingVersionSummary } from "../../app/projects/working-versions"
import type { LaptopState } from "../../server/drafts/service"
import { REVIEWER_IDENTITY_STORAGE_KEY } from "../../app/projects/reviewer-identity"
import {
  ME_SIGNED_OUT,
  SAMPLE_COMMENTS,
  SAMPLE_FAILED_BUILD_LOG,
  SAMPLE_FAILED_BUILD_STEPS,
  sampleRunningBuildSteps,
  sampleDeployment,
} from "../harness/fixture-data"
import { emitNamedEvent, hasOpenStream } from "../harness/fake-event-source"
import { Scenario } from "../harness/scenario"
import {
  fail,
  NETWORK_ERROR,
  ok,
  PENDING,
  type FetchOverrideResult,
} from "@/components/gallery/fetch-override"
import {
  clickLikeUser,
  findButtonByText,
  findByText,
  runDrivenInteraction,
  setNativeValue,
  waitForElement,
} from "@/components/gallery/dom-interaction"
import type { SurfaceEntry } from "@/components/gallery/types"

/**
 * The review screen — the product's main surface. A reviewer lands here from
 * a project link, leaves comments on the live prototype in the iframe, and
 * replies to threads other people left.
 *
 * `ReviewShell` fetches everything itself (the comment store, `/api/v1/auth/me`,
 * the participant directory) — it takes only one prop, `project`. Every
 * state below is either that prop, a `Scenario` route table, or a driven
 * click/type sequence; nothing here re-creates the component's own markup.
 *
 * ## The iframe points at a real file, not a 404
 *
 * `project.slug` is `"ai-gateway"`, matching `SAMPLE_PROJECTS[0]`, and
 * `desde/gallery/public/p/ai-gateway/index.html` is a tiny static page
 * this catalog ships — Vite serves the gallery's `public/` dir at the
 * site root, so the iframe's `/p/ai-gateway/` `src` resolves to it. Read
 * that file's own comment for why it exists: several states below need to
 * post a message that LOOKS like it came from inside that iframe.
 *
 * ## Reaching the bridge-only states honestly
 *
 * `use-viewer-bridge.ts` only trusts a message whose `event.source`
 * is literally `iframeRef.current.contentWindow` — a plain
 * `window.postMessage(...)` from this module's own script is silently
 * ignored, because `source` is always the CALLING realm, not whatever
 * object a method was invoked on. Most states below dodge this entirely by
 * clicking a rail row instead (that reaches the exact same `activeCommentId`
 * state a `COMMENT_PIN_CLICKED` message would). Only two things have no
 * click-driven alternative — a fresh comment draft
 * (`NEW_COMMENT_POSITION`), and the page route — and both are reached via
 * `fireFromIframe` below, which calls a function this iframe's OWN document
 * defines, so the message it posts genuinely originates from the iframe's
 * realm.
 */

const PROJECT_ID = "proj-gateway"

/**
 * Fallback mode, which is what a deployment that configures nothing gets: the
 * prototype is embedded from the shell's own `/p/{slug}/` prefix. That is what
 * makes the fake prototype at `gallery/public/p/ai-gateway/index.html` load
 * here, and every bridge-driven state below depends on it loading.
 */
const REVIEW_PROJECT: ReviewShellProject = {
  id: PROJECT_ID,
  slug: "ai-gateway",
  name: "AI Gateway",
  access: "invited",
  publicLinksEnabled: true,
  serveDomain: null,
  capability: null,
  shellOrigin: "http://localhost:3100",
  prototypeOrigin: null,
  mode: "fallback",
  serve: "static",
  range: null,
}

/**
 * The same project under prototype-origin isolation: the shell was reached on
 * `localhost`, so the prototype is served by a per-deployment listener on the
 * paired loopback address at its own ephemeral port.
 *
 * The iframe is the subject of this state, not the rail. Two attributes are
 * worth looking at, and neither is visible anywhere else in the catalog:
 * `src` is an absolute URL on a DIFFERENT origin from the shell, and
 * `sandbox` carries `allow-same-origin` — the token that is a full sandbox
 * escape on a same-origin frame and merely restores the frame's own origin on
 * a cross-origin one. The resolver proves the origins differ before it can
 * emit that token; this row is what makes the result reviewable.
 *
 * Nothing serves that port in the gallery, so the frame stays blank. That is
 * the honest picture: the attributes are the state, and faking a load would
 * mean pointing `src` back at the gallery's own origin, which is precisely
 * the case the resolver refuses.
 */
const LOOPBACK_REVIEW_PROJECT: ReviewShellProject = {
  ...REVIEW_PROJECT,
  prototypeOrigin: "http://127.0.0.1:45001",
  mode: "loopback",
}

/**
 * A server prototype on its own loopback origin whose process has crashed and
 * is past the restart budget, which is what makes the panel the honest answer
 * rather than an embedded frame.
 *
 * Shared by two states: the crash itself, and the live recovery from it. They
 * start identically on purpose, so the only difference a reviewer sees is what
 * the stream does next.
 */
const CRASHED_SERVER_PROJECT: ReviewShellProject = {
  ...REVIEW_PROJECT,
  prototypeOrigin: "http://127.0.0.1:45001",
  mode: "loopback",
  serve: "server",
  process: {
    state: "crashed",
    exitCode: 1,
    restarts: 3,
    reason: "The server kept exiting.",
    retryable: false,
    generation: 1,
  },
}

const COMMENTS_PATH = `/api/v1/projects/${PROJECT_ID}/comments`

/**
 * The process-state stream the review page follows, and the body one `origin`
 * event on it carries — the same shape the answer without a stream
 * answers with.
 *
 * `generation: 2` is what makes the recovery visible: the review page keys its
 * iframe on the generation, so a number the page has not seen before is a new
 * child and a new frame.
 */
/** The project's own page, or a branch's. */
const PROTOTYPE_ORIGIN_STREAM = /\/(latest|branches\/[^/]+)\/live$/

const RESTARTED_SERVER_BODY = {
  mode: "loopback",
  origin: "http://127.0.0.1:45001",
  serve: "server",
  process: {
    state: "running",
    port: 45001,
    since: "2026-09-11T09:14:00.000Z",
    generation: 2,
  },
  range: { from: 45000, to: 45019 },
}

const VERSIONS_STREAM = `/api/v1/projects/${PROJECT_ID}/live/branches`

const SAMPLE_VERSION: WorkingVersionSummary = {
  id: "abcdefghijkmnpqr",
  branch: "feature-x",
  owner: { id: "u-sam", name: "Sam" },
  uncommittedFiles: 3,
  unpushedCommits: 1,
  commitsToPull: 0,
  updatedAt: "2026-12-22T09:14:00.000Z",
  problems: [],
  process: { state: "running" },
  waitingForMemory: false,
  pausedFor: null,
  installFailed: null,
}

const OTHER_VERSIONS: WorkingVersionSummary[] = [
  {
    ...SAMPLE_VERSION,
    id: "bcdefghijkmnpqrs",
    branch: "checkout-redesign-with-a-long-branch-name",
    problems: [{ id: "p1", state: "conflict", files: ["src/pages/Checkout.tsx"], detail: "" }],
  },
  { ...SAMPLE_VERSION, id: "cdefghijkmnpqrst", branch: "main", commitsToPull: 2 },
]

const SYNC_PROBLEMS: [id: string, label: string, problem: SyncProblem][] = [
  ["conflict", "a sync conflict in one file", { state: "conflict", files: ["src/pages/Checkout.tsx"], detail: "" }],
  [
    "conflict-files",
    "a sync conflict in many files",
    {
      state: "conflict",
      files: [
        "src/pages/Checkout.tsx",
        "src/pages/Cart.tsx",
        "src/components/checkout/shipping/InternationalShippingAddressForm.tsx",
        "src/components/Price.tsx",
        "src/lib/totals.ts",
        "src/styles/checkout.css",
        "package.json",
      ],
      detail: "",
    },
  ],
  ["needs-choice", "sync waits for a choice", { state: "needs-choice", files: ["src/pages/Checkout.tsx"], detail: "" }],
  ["git-step", "sync is paused by a merge", { state: "paused", files: [], detail: "merge" }],
  ["too-large", "the last sync was too large", { state: "refused", files: [], detail: "remote: fatal: pack exceeds maximum allowed size" }],
  ["refused", "the last sync was refused for another reason", { state: "refused", files: [], detail: "remote: error: object 1a2b3c: badName" }],
  ["busy", "the last sync didn't finish", { state: "busy", files: [], detail: "" }],
  ["crashed", "the last sync failed", { state: "crashed", files: [], detail: "" }],
]

const hoursAgo = (hours: number): string => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString()

const VERSIONS: WorkingVersionList = {
  versions: [SAMPLE_VERSION, ...OTHER_VERSIONS],
  unavailable: null,
  main: { branch: "main", state: "built", pushedAt: hoursAgo(2) },
  branches: [
    { branch: "feature-x", state: "built", pushedAt: hoursAgo(5) },
    { branch: "new-footer", state: "built", pushedAt: hoursAgo(26) },
    { branch: "pricing-table", state: "building", pushedAt: hoursAgo(27) },
    { branch: "dark-header", state: "failed", pushedAt: hoursAgo(50) },
  ],
}

/** A pushed branch's page. The gallery's stand-in page takes the build's place. */
const BRANCH_PROJECT: ReviewShellProject = { ...REVIEW_PROJECT, branch: "new-footer" }

/** The project page with Sam's version in the frame. The gallery's stand-in page takes the version's place. */
const versionProject = (version: Partial<WorkingVersionSummary> = {}): ReviewShellProject => ({
  ...REVIEW_PROJECT,
  branch: SAMPLE_VERSION.branch,
  version: { ...SAMPLE_VERSION, ...version },
})

/** It ran when the page opened, so its older copy is still on screen. Opening the page of a paused one starts it. */
const pausedProject = (pausedFor: WorkingVersionSummary["pausedFor"]): ReviewShellProject => ({
  ...versionProject({ process: { state: "stopped" }, pausedFor }),
  process: { state: "running", port: 4321, since: "2026-12-22T09:14:00.000Z", generation: 1 },
})

const VERSION_PATH = `/api/v1/drafts/${SAMPLE_VERSION.id}`
/** Sends the versions once the screen is listening, then opens the menu when asked to. */
async function showVersions(list: WorkingVersionList, open: boolean, cancelled: () => boolean): Promise<void> {
  const send = async (): Promise<void> => {
    while (!hasOpenStream(VERSIONS_STREAM)) {
      if (cancelled()) return
      await new Promise((done) => setTimeout(done, 50))
    }
    emitNamedEvent(VERSIONS_STREAM, "versions", list)
  }
  await send()
  if (!open) return
  const button = await waitForElement(
    () => document.querySelector<HTMLElement>('[aria-label="Choose a branch"]'),
    { isCancelled: cancelled },
  )
  if (!button || cancelled()) return
  button.focus()
  button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  // The open menu asks again, to stay current.
  await send()
}

/** Sends where the reader's laptop is, the way the project's stream does. */
async function sendLaptop(laptop: LaptopState, cancelled: () => boolean): Promise<void> {
  const streaming = await waitForElement(() => (hasOpenStream(PROTOTYPE_ORIGIN_STREAM) ? document.body : null), {
    isCancelled: cancelled,
  })
  if (streaming && !cancelled()) emitNamedEvent(PROTOTYPE_ORIGIN_STREAM, "laptop", laptop)
}

/** The gallery has no router, so this opens the other branch when the page asks for it. */
function FollowedLaptop() {
  const [branch, setBranch] = useState("feature-x")
  return (
    <FollowLaptopProvider>
      <ReviewShellFixture
        project={{ ...REVIEW_PROJECT, branch }}
        routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
        run={async (cancelled) => {
          await showVersions(VERSIONS, false, cancelled)
          await sendLaptop({ page: "feature-x", isCheckedOut: true, on: "feature-x", changed: null, since: "" }, cancelled)
          await new Promise((done) => setTimeout(done, 50))
          await sendLaptop({ page: "feature-x", isCheckedOut: false, on: "new-footer", changed: { branch: "new-footer", at: 1 }, since: "" }, cancelled)
          setBranch("new-footer")
        }}
      />
    </FollowLaptopProvider>
  )
}

function LaptopElsewhere({ isCollapsed = false }: { isCollapsed?: boolean }) {
  return (
    <ReviewShellFixture
      project={BRANCH_PROJECT}
      routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
      run={async (cancelled) => {
        await showVersions(VERSIONS, false, cancelled)
        await sendLaptop(
          { page: "new-footer", isCheckedOut: false, on: "checkout-redesign-with-a-long-branch-name", changed: null, since: "" },
          cancelled,
        )
        if (!isCollapsed) return
        const collapse = await waitForElement(() => document.querySelector<HTMLElement>('[data-testid="collapse-rail"]'))
        if (collapse && !cancelled()) clickLikeUser(collapse)
      }}
    />
  )
}

/** Clicks a button by its text once it is there. */
async function press(cancelled: () => boolean, text: RegExp): Promise<void> {
  const button = await waitForElement(() => findButtonByText(text))
  if (button && !cancelled()) clickLikeUser(button)
}

/** What the fake prototype reports as its current page. */
const SAMPLE_ROUTE = {
  url: "/checkout/review",
  sourceFile: "src/pages/CheckoutReview.vue",
}

// `{ comments: [...] }`, not a bare array — `viewer-http-comment-store.ts`
// throws "response missing 'comments' array" otherwise, and the rail shows its
// load-error state instead of the one the fixture claims.
const COMMENTS_OK = ok({ comments: SAMPLE_COMMENTS })

const SAMPLE_VERSION_LOG = [
  "$ npm install",
  "added 812 packages in 19s",
  "$ npm run dev",
  'npm error Missing script: "dev"',
].join("\n")

const VERSION_ROUTES = {
  [COMMENTS_PATH]: COMMENTS_OK,
  [`${VERSION_PATH}/log`]: ok({ log: SAMPLE_VERSION_LOG }),
}

const HISTORY_PATH = `/api/v1/projects/${PROJECT_ID}/history`
const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const MANY_FILES = Array.from({ length: 62 }, (_, i) => `src/components/checkout/fields/AddressField${i + 1}.tsx`)
/** One of each kind, with the longest sentence there can be. */
const HISTORY = {
  versionId: SAMPLE_VERSION.id,
  entries: [
    { id: "c7", commitSha: "c7", kind: "claude", createdAt: minutesAgo(3), files: ["src/pages/Checkout.tsx", "src/components/OrderSummary.tsx", "public/visa.png"], said: "The order summary now stays in view while the form scrolls.", isStopped: false },
    { id: "c6", commitSha: "c6", kind: "claude", createdAt: minutesAgo(16), files: ["src/pages/Checkout.tsx"], said: null, isStopped: true },
    { id: "c5", commitSha: "c5", kind: "hand", createdAt: minutesAgo(48), files: ["src/styles/theme.css"], said: null, isStopped: false },
    { id: "c4", commitSha: "c4", kind: "claude", createdAt: minutesAgo(95), files: MANY_FILES, said: "I moved every address field into a component of its own, gave each one the same label, hint and error text, and changed the checkout, the account page and the address book so that all of them use the…", isStopped: false },
    { id: "c3", commitSha: "c3", kind: "hand-or-claude", createdAt: minutesAgo(180), files: ["src/lib/format-money.ts", "src/lib/format-date.ts"], said: null, isStopped: false },
    { id: "c2", commitSha: "c2", kind: "claude", createdAt: minutesAgo(1500), files: ["src/App.tsx"], said: null, isStopped: false },
    { id: "c1", commitSha: "c1", kind: "combined", createdAt: minutesAgo(2900), files: ["package.json", "package-lock.json", "src/App.tsx", "src/main.tsx", "vite.config.ts"], said: null, isStopped: false },
  ],
}
const line = (kind: "same" | "added" | "removed", text: string) => ({ kind, text })
const HISTORY_ROUTES = {
  ...VERSION_ROUTES,
  [HISTORY_PATH]: ok(HISTORY),
  [`${VERSION_PATH}/history/c7`]: ok({
    moreFiles: 0,
    files: [
      {
        ...{ path: "src/pages/Checkout.tsx", change: "changed", hidden: null },
        places: [
          {
            line: 18,
            lines: [
              line("same", "  return ("),
              line("same", '    <main className="checkout">'),
              line("removed", "      <OrderSummary items={items} />"),
              line("added", '      <OrderSummary items={items} isSticky className="checkout__summary" />'),
              line("same", "      <AddressForm />"),
              line("same", "      <PaymentForm />"),
            ],
          },
          { line: 64, lines: [line("same", "}"), line("removed", ""), line("same", "export default Checkout")] },
        ],
      },
      {
        ...{ path: "src/components/OrderSummary.tsx", change: "added", hidden: null },
        places: [
          {
            line: 1,
            lines: [
              line("added", "export function OrderSummary({ items, isSticky }: Props) {"),
              line("added", '  return <aside data-sticky={isSticky}>{items.length} items</aside>'),
              line("added", "}"),
            ],
          },
        ],
      },
      { path: "public/visa.png", change: "deleted", hidden: "binary", places: [] },
    ],
  }),
  [`${VERSION_PATH}/history/c4`]: ok({
    moreFiles: 12,
    files: MANY_FILES.slice(0, 50).map((path, i) => ({
      ...{ path, change: "added", hidden: i === 1 ? "cut" : i === 2 ? "too-large" : null },
      places: i === 2 ? [] : [{ line: 1, lines: Array.from({ length: i === 1 ? 60 : 3 }, (_, n) => line("added", `  <input name="address-${i + 1}-${n + 1}" />`)) }],
    })),
  }),
}

// ---- reaching the fake iframe's bridge stub -------------------------------

interface FakeBridgeMessage {
  source: "desde-bridge"
  type: string
  payload?: unknown
}

function findBridgeStub(
  iframe: HTMLIFrameElement,
): ((message: FakeBridgeMessage) => void) | null {
  const win = iframe.contentWindow as
    | (Window & { __desdeFireBridgeMessage?: (message: FakeBridgeMessage) => void })
    | null
  return typeof win?.__desdeFireBridgeMessage === "function"
    ? win.__desdeFireBridgeMessage
    : null
}

async function waitForBridgeStub(
  iframe: HTMLIFrameElement,
  timeoutMs = 3000,
): Promise<((message: FakeBridgeMessage) => void) | null> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const fn = findBridgeStub(iframe)
    if (fn) return fn
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  console.warn("[gallery] review-shell: the fake prototype's bridge stub never appeared")
  return null
}

/** Waits for the review iframe, then for its bridge stub, then fires one message. */
async function fireFromIframe(
  cancelled: () => boolean,
  message: FakeBridgeMessage,
): Promise<void> {
  const iframe = await waitForElement(() => document.querySelector<HTMLIFrameElement>("iframe"))
  if (cancelled() || !iframe) return
  const fire = await waitForBridgeStub(iframe)
  if (cancelled() || !fire) return
  fire(message)
}

const NEW_COMMENT_DRAFT = {
  anchorSelector: ".hero-cta",
  page: "/",
  anchorX: 240,
  anchorY: 160,
  elementRect: { x: 200, y: 140, width: 120, height: 40, top: 140, right: 320, bottom: 180, left: 200 },
}

// ---- driven interactions ---------------------------------------------------
// Each function below is the click/type sequence one state needs, kept as a
// named step so a compound state (open the popup, THEN click Reply) reads as
// two calls rather than one long inline effect.

/**
 * The rail row itself, NOT the `<li>` wrapping it.
 *
 * The row is a `<button>` INSIDE the `<li>`, and the click handler is on the
 * button. A synthetic click dispatched at the `<li>` bubbles upward, away from
 * the button, so it never reaches the handler — the row stays unselected and
 * every state that clicks one silently shows the unselected rail instead.
 * Caught by the registry sweep, which is the only thing that would have.
 */
function findCommentRow(pattern: RegExp): HTMLButtonElement | null {
  return findByText<HTMLButtonElement>('[data-testid^="comment-row-"]', pattern)
}

async function clickShowResolved(cancelled: () => boolean): Promise<void> {
  // A `Switch` since 2026-08-19, not a button with a label — so it is found
  // by test id and its state is read off Radix's `data-state`.
  const toggle = await waitForElement(() =>
    document.querySelector<HTMLButtonElement>('[data-testid="show-resolved"]'),
  )
  if (cancelled() || !toggle) return
  clickLikeUser(toggle)
}

async function clickCommentMode(cancelled: () => boolean): Promise<void> {
  // "Add comment", in the Comments panel's own header — it was "Comment" in a
  // page-wide `<header>` until the rail was rebuilt on 2026-08-19.
  const button = await waitForElement(() => findButtonByText(/^Add comment$/))
  if (cancelled() || !button) return
  clickLikeUser(button)
}

/** Clicks one of the rail's tabs by its visible label. */
async function clickTab(cancelled: () => boolean, label: RegExp): Promise<void> {
  const tab = await waitForElement(() =>
    findByText<HTMLButtonElement>('[role="tab"]', label),
  )
  if (cancelled() || !tab) return
  clickLikeUser(tab)
}

async function clickRow(cancelled: () => boolean, pattern: RegExp): Promise<void> {
  const row = await waitForElement(() => findCommentRow(pattern))
  if (cancelled() || !row) return
  clickLikeUser(row)
}

async function openReplyBox(cancelled: () => boolean): Promise<void> {
  await clickRow(cancelled, /spacing between the two cards/i)
  if (cancelled()) return
  const replyButton = await waitForElement(() => findButtonByText(/^Reply$/))
  if (cancelled() || !replyButton) return
  clickLikeUser(replyButton)
}

async function openResolvedThread(cancelled: () => boolean): Promise<void> {
  await clickShowResolved(cancelled)
  if (cancelled()) return
  await clickRow(cancelled, /Typo: "recieve"/)
}

async function clickAccess(cancelled: () => boolean): Promise<void> {
  // Behind the rail header's settings menu since 2026-08-19 — two clicks, not
  // one, and the menu has to mount in between.
  await openSettingsMenu(cancelled)
  if (cancelled()) return
  const item = await waitForElement(() =>
    document.querySelector<HTMLElement>('[data-testid="rail-settings-access"]'),
  )
  if (cancelled() || !item) return
  clickLikeUser(item)
}

async function clickRepo(cancelled: () => boolean): Promise<void> {
  await openSettingsMenu(cancelled)
  if (cancelled()) return
  const item = await waitForElement(() =>
    document.querySelector<HTMLElement>('[data-testid="rail-settings-repo"]'),
  )
  if (cancelled() || !item) return
  clickLikeUser(item)
}

async function openSettingsMenu(cancelled: () => boolean): Promise<void> {
  // The account menu IS the settings menu now — the rail's separate gear was
  // folded into it on 2026-08-25.
  const trigger = await waitForElement(() =>
    document.querySelector<HTMLButtonElement>('[data-testid="account-menu"]'),
  )
  if (cancelled() || !trigger) return
  clickLikeUser(trigger)
}

async function openComposer(cancelled: () => boolean): Promise<void> {
  await fireFromIframe(cancelled, {
    source: "desde-bridge",
    type: "NEW_COMMENT_POSITION",
    payload: NEW_COMMENT_DRAFT,
  })
}

async function typeMentionQuery(cancelled: () => boolean, query: string): Promise<void> {
  const textarea = await waitForElement(() =>
    document.querySelector<HTMLTextAreaElement>(
      'textarea[placeholder="Add a comment… (@ to mention)"]',
    ),
  )
  if (cancelled() || !textarea) return
  setNativeValue(textarea, `@${query}`)
}

async function openComposerWithMentionQuery(cancelled: () => boolean, query: string): Promise<void> {
  await openComposer(cancelled)
  if (cancelled()) return
  await typeMentionQuery(cancelled, query)
}

/**
 * What the bridge reports for one clicked element. Deliberately a BUSY
 * example — a component with a tree, a real box model, several style
 * categories including colours, and tokens from both sources — because the
 * Inspect panel's failure mode is cramping at 320px, and a sparse fixture would
 * never show it.
 */
const SAMPLE_INSPECTION = {
  tagName: "button",
  id: "checkout-submit",
  classes: ["btn", "btn-primary", "btn-lg", "w-full", "shadow-sm", "rounded-md"],
  rect: { x: 240, y: 412, width: 288, height: 44, top: 412, right: 528, bottom: 456, left: 240 },
  selector: "#checkout-submit",
  pageRoute: "/checkout/review",
  pageSourceFile: "src/pages/CheckoutReview.vue",
  component: {
    framework: "vue" as const,
    name: "KButton",
    file: "src/components/KButton.vue",
    line: 12,
    props: { appearance: "primary", size: "large", disabled: false },
  },
  componentTree: [
    { name: "CheckoutReview", file: "src/pages/CheckoutReview.vue" },
    { name: "OrderSummary", file: "src/components/OrderSummary.vue" },
    { name: "KButton", file: "src/components/KButton.vue" },
  ],
  boxModel: {
    width: 288,
    height: 44,
    margin: { top: 16, right: 0, bottom: 0, left: 0 },
    border: { top: 1, right: 1, bottom: 1, left: 1 },
    padding: { top: 10, right: 20, bottom: 10, left: 20 },
    content: { width: 246, height: 22 },
  },
  styles: [
    {
      name: "Layout",
      properties: [
        { name: "display", value: "inline-flex" },
        { name: "align-items", value: "center" },
        { name: "justify-content", value: "center" },
      ],
    },
    {
      name: "Typography",
      properties: [
        { name: "font-family", value: "DM Sans, sans-serif" },
        { name: "font-size", value: "13px" },
        { name: "font-weight", value: "500" },
        { name: "color", value: "oklch(0.99 0.006 190)" },
      ],
    },
    {
      name: "Background",
      properties: [
        { name: "background-color", value: "oklch(0.575 0.135 190)" },
        { name: "border-color", value: "#0f766e" },
        { name: "box-shadow", value: "0 4px 10px rgb(0 0 0 / 0.05)" },
      ],
    },
  ],
  tokens: [
    { name: "--primary", value: "oklch(0.575 0.135 190)", source: "element" as const },
    { name: "--primary-foreground", value: "oklch(0.99 0.006 190)", source: "element" as const },
    { name: "--radius", value: "0.5rem", source: "inherited" as const },
  ],
}

async function collapseRail(cancelled: () => boolean): Promise<void> {
  const button = await waitForElement(() =>
    document.querySelector<HTMLButtonElement>('[data-testid="collapse-rail"]'),
  )
  if (cancelled() || !button) return
  clickLikeUser(button)
}

async function collapseThenExpandRail(cancelled: () => boolean): Promise<void> {
  await collapseRail(cancelled)
  if (cancelled()) return
  const button = await waitForElement(() =>
    document.querySelector<HTMLButtonElement>('[data-testid="expand-rail"]'),
  )
  if (cancelled() || !button) return
  clickLikeUser(button)
}

export async function openDeploymentsTab(cancelled: () => boolean): Promise<void> {
  // The route arrives from `ReviewShellFixture`'s own default now.
  await clickTab(cancelled, /^Builds$/)
}

/** Open the Builds tab, then click a row to open its detail dialog. */
async function openDeploymentDetail(cancelled: () => boolean): Promise<void> {
  await clickTab(cancelled, /^Builds$/)
  if (cancelled()) return
  const row = await waitForElement(() =>
    document.querySelector<HTMLButtonElement>('[data-testid^="deployment-dep"]'),
  )
  if (cancelled() || !row) return
  clickLikeUser(row)
}

/** No ROUTE_CHANGED fired — the header's page line shows its placeholder. */
async function showHeaderWithNoRoute(cancelled: () => boolean): Promise<void> {
  await waitForElement(() => document.querySelector('[data-testid="rail-page-path"]'))
  if (cancelled()) return
}

async function openInspectTab(cancelled: () => boolean): Promise<void> {
  await clickTab(cancelled, /^Inspect$/)
}

/**
 * The one state that is about the STREAM rather than about a single answer:
 * a crashed server prototype whose process comes back, watched live.
 *
 * The review page follows `GET /projects/:id/latest/live` and
 * re-decides what to show from each `origin` event it receives. So this waits
 * for the crashed panel, waits for the shell's own stream to open, pauses long
 * enough for a person to read the panel, and then pushes one running body. The
 * frame that appears is the product's whole recovery path: no reload, no poll,
 * no refresh.
 */
async function flipCrashedProcessToRunning(cancelled: () => boolean): Promise<void> {
  const panel = await waitForElement(
    () => document.querySelector<HTMLElement>('[data-testid="prototype-crashed"]'),
    { isCancelled: cancelled },
  )
  if (cancelled() || !panel) return
  // The shell opens the stream from an effect, so it is not there at first
  // paint. `waitForElement` polls for an ELEMENT, so "the stream is open" is
  // expressed as one: the body once it is, `null` until then.
  const streaming = await waitForElement(
    () => (hasOpenStream(PROTOTYPE_ORIGIN_STREAM) ? document.body : null),
    { isCancelled: cancelled },
  )
  if (cancelled() || !streaming) return
  // Long enough that the swap reads as a change rather than as the state's
  // first paint. Short enough to leave the registry sweep, whose arrival wait
  // is 3s, most of its budget for a loaded machine.
  await new Promise((resolve) => setTimeout(resolve, 700))
  if (cancelled()) return
  emitNamedEvent(PROTOTYPE_ORIGIN_STREAM, "origin", RESTARTED_SERVER_BODY)
}

/**
 * Sends the failed-deployment event the server sends to every reader.
 * The live version's age is fixed at three days so the sentence is the one in
 * the spec.
 */
async function sendDeploymentFailure(cancelled: () => boolean): Promise<void> {
  const streaming = await waitForElement(
    () => (hasOpenStream(PROTOTYPE_ORIGIN_STREAM) ? document.body : null),
    { isCancelled: cancelled },
  )
  if (cancelled() || !streaming) return
  emitNamedEvent(PROTOTYPE_ORIGIN_STREAM, "deployment-failure", {
    deploymentId: "dep-failed",
    liveVersionCreatedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
  })
}

const FAILED_DEPLOYMENT_ROUTES = {
  [COMMENTS_PATH]: COMMENTS_OK,
  [`/api/v1/projects/${PROJECT_ID}/builds`]: ok({
    deployments: [
      sampleDeployment({
        id: "dep-failed",
        status: "failed",
        buildLog: SAMPLE_FAILED_BUILD_LOG,
        steps: SAMPLE_FAILED_BUILD_STEPS,
      }),
      sampleDeployment(),
    ],
  }),
}

async function openInspectTabWithSelection(cancelled: () => boolean): Promise<void> {
  await clickTab(cancelled, /^Inspect$/)
  if (cancelled()) return
  await fireFromIframe(cancelled, {
    source: "desde-bridge",
    type: "ELEMENT_INSPECTED",
    payload: SAMPLE_INSPECTION,
  })
}

// ---- the driven wrapper -----------------------------------------------------

/**
 * EXPORTED for `fixtures/build-panel.tsx` (2026-08-21). Mo's call: the build panel's
 * states should render inside the real review chrome, with the iframe shrunk,
 * rather than as isolated cards — "I rather the iframe area become thinner so
 * that all the viewer chrome is showing."
 *
 * A fixture importing another fixture is unusual and is the right trade here:
 * this wrapper carries the shell's project, its default route and the
 * one-wrapper rule that six states once bypassed. Copying it into a second
 * file would be copying exactly the thing that rule exists to prevent.
 */
export function ReviewShellFixture({
  project = REVIEW_PROJECT,
  routes,
  run,
  route = SAMPLE_ROUTE,
}: {
  project?: ReviewShellProject
  routes: Record<string, FetchOverrideResult | (() => FetchOverrideResult)>
  /**
   * The click/type sequence this state needs, if any. Optional: a state with
   * nothing to drive still mounts through here, so it gets the route below.
   * Every state going through ONE wrapper is the point — six of them rendered
   * `<Scenario>` directly and silently missed the route entirely.
   */
  run?: (cancelled: () => boolean) => Promise<void>
  /**
   * The page the prototype reports on load. Defaults to a real-looking one so
   * the header's page line shows a PATH rather than its "—" placeholder in
   * every state — the line is part of the header's design and a catalog that
   * never populates it cannot be used to review it. Pass `null` for the one
   * state that is specifically about not having a route yet.
   */
  route?: { url: string; sourceFile?: string } | null
}) {
  useEffect(() => {
    let cancelled = false
    // The route is kicked off WITHOUT being awaited. It is decoration for the
    // header, not a precondition for anything a state does — and awaiting it
    // would put `fireFromIframe`'s 3s wait for the iframe's bridge stub in
    // front of every interaction. In jsdom that stub never appears (the
    // iframe's document is not loaded), so awaiting it delayed every driven
    // state past its own `readyWhen` and failed the registry sweep.
    if (route) {
      runDrivenInteraction(() =>
        fireFromIframe(() => cancelled, {
          source: "desde-bridge",
          type: "ROUTE_CHANGED",
          payload: route,
        }),
      )
    }
    if (run) {
      runDrivenInteraction(async () => {
        await run(() => cancelled)
      })
    }
    return () => {
      cancelled = true
    }
    // `run` is a module-level function reference per state, stable across
    // renders — omitting it from deps avoids re-running the interaction on
    // every re-render this fixture causes (e.g. the composer's own typing).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <Scenario routes={routes}>
      <ReviewShell project={project} />
    </Scenario>
  )
}

/** The History tab, with the lines of the entry at `entry` open. */
function HistoryTab({ entry }: { entry?: number }) {
  return (
    <ReviewShellFixture
      project={versionProject()}
      routes={HISTORY_ROUTES}
      run={async (cancelled) => {
        await clickTab(cancelled, /^History$/)
        if (entry === undefined) return
        const row = await waitForElement(() => document.querySelectorAll<HTMLButtonElement>('[data-testid="history-entry"]')[entry] ?? null)
        if (row && !cancelled()) clickLikeUser(row)
      }}
    />
  )
}

/** Opens the public-link banner, then dismisses it. */
function DismissedPublicNotice() {
  useEffect(() => {
    let cancelled = false
    runDrivenInteraction(async () => {
      const button = await waitForElement(() =>
        document.querySelector<HTMLButtonElement>('[data-testid="dismiss-public-notice"]'),
      )
      if (cancelled || !button) return
      clickLikeUser(button)
    })
    return () => {
      cancelled = true
    }
  }, [])
  return (
    <ReviewShellFixture
      routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
      project={{ ...REVIEW_PROJECT, access: "public-link", publicLinksEnabled: true }}
    />
  )
}

export const REVIEW_SHELL_SURFACE: SurfaceEntry = {
  id: "review",
  title: "Review screen",
  kind: "page",
  sourceFile: "desde/app/projects/[slug]/review-shell.tsx",
  states: [
    {
      id: "review/rail-loading",
      label: "Comment rail — loading",
      render: () => (
        <ReviewShellFixture routes={{ [COMMENTS_PATH]: PENDING }} />
      ),
    },
    {
      id: "review/rail-error",
      label: "Comment rail — couldn't load",
      render: () => (
        <ReviewShellFixture routes={{ [COMMENTS_PATH]: fail(500, "internal error") }} />
      ),
    },
    {
      id: "review/rail-empty",
      label: "Comment rail: no comments",
      render: () => (
        <ReviewShellFixture routes={{ [COMMENTS_PATH]: ok({ comments: [] }) }} />
      ),
    },
    {
      id: "review/rail-populated",
      label: "Comment rail — populated (unresolved)",
      render: () => (
        <ReviewShellFixture routes={{ [COMMENTS_PATH]: COMMENTS_OK }} />
      ),
    },
    {
      // The iframe is the subject here, not the rail — see
      // `LOOPBACK_REVIEW_PROJECT` for what to look at and why the frame is
      // blank. `readyWhen` pins the two attributes the state exists for, so a
      // regression that quietly drops the isolated origin fails the registry
      // sweep instead of just looking the same.
      id: "review/loopback-embed",
      label: "Prototype embed — loopback origin, cross-origin sandbox",
      render: () => (
        <Scenario routes={{ [COMMENTS_PATH]: COMMENTS_OK }}>
          <ReviewShell project={LOOPBACK_REVIEW_PROJECT} />
        </Scenario>
      ),
      readyWhen: 'iframe[src^="http://127.0.0.1:45001/"][sandbox~="allow-same-origin"]',
    },
    {
      // A server prototype in path mode: the router can only proxy a
      // process when the review iframe sits at an origin's root, which path
      // mode never does. `decidePrototypeEmbed` shows this panel instead of
      // a frame that would just 409.
      id: "review/prototype-needs-origin",
      label: "Prototype embed — a server prototype needs an origin of its own",
      render: () => (
        <Scenario routes={{ [COMMENTS_PATH]: COMMENTS_OK }}>
          <ReviewShell project={{ ...REVIEW_PROJECT, mode: "fallback", serve: "server" }} />
        </Scenario>
      ),
      readyWhen: '[data-testid="prototype-needs-origin"]',
    },
    {
      // Every port in the configured range is already serving a review, so
      // there is no listener left to open for this one. The panel names the
      // count from the range the server reported. A STATIC prototype never
      // reaches this state: it still loads from the shell's own path prefix.
      id: "review/prototype-ports-exhausted",
      label: "Prototype embed — every prototype port is in use",
      render: () => (
        <Scenario routes={{ [COMMENTS_PATH]: COMMENTS_OK }}>
          <ReviewShell
            project={{
              ...REVIEW_PROJECT,
              serve: "server",
              originReason: "ports-exhausted",
              range: { from: 45000, to: 45019 },
            }}
          />
        </Scenario>
      ),
      readyWhen: '[data-testid="prototype-ports-exhausted"]',
    },
    {
      // The generic 503 (codex round 6, Fix 2): the listener registry
      // rejected ensure() for some reason other than exhausted ports (an
      // EADDRNOTAVAIL on an IPv4-only host trying ::1, say). A STATIC
      // prototype never reaches this state either, same as ports-exhausted.
      id: "review/prototype-listener-failed",
      label: "Prototype embed — the listener could not be opened",
      render: () => (
        <Scenario routes={{ [COMMENTS_PATH]: COMMENTS_OK }}>
          <ReviewShell
            project={{
              ...REVIEW_PROJECT,
              serve: "server",
              originReason: "listener-failed",
            }}
          />
        </Scenario>
      ),
      readyWhen: '[data-testid="prototype-listener-failed"]',
    },
    {
      // A server prototype ON its own loopback origin, whose process has
      // crashed. The manager-only server log and Rebuild button both render
      // (the default signed-in user, `ME_SIGNED_IN`, is an admin) — the log
      // comes from its own route, separate from the process status carried
      // on `project.process`.
      id: "review/prototype-crashed",
      label: "Prototype embed — the server crashed",
      render: () => (
        <Scenario
          routes={{
            [COMMENTS_PATH]: COMMENTS_OK,
            [`/api/v1/projects/${PROJECT_ID}/builds/dep-401/server-log`]: ok({
              log: "Error: listen EADDRINUSE",
              status: { state: "crashed", exitCode: 1, restarts: 3, reason: "The server kept exiting." },
            }),
          }}
        >
          <ReviewShell project={CRASHED_SERVER_PROJECT} />
        </Scenario>
      ),
      readyWhen: '[data-testid="prototype-crashed"] pre',
    },
    {
      // The recovery, watched live. The same crashed prototype as the state
      // above, except that its process comes back a moment later and the page
      // learns about it from the process-state stream rather than from a
      // reload. Open this one and watch: the crashed panel gives way to the
      // frame on its own.
      //
      // The frame stays blank afterwards — nothing serves that loopback port
      // in the gallery, same as `review/loopback-embed`. The state is the
      // SWAP, not what the prototype draws.
      id: "review/prototype-crash-recovery",
      label: "Prototype embed — a crashed server comes back, live",
      render: () => (
        <ReviewShellFixture
          routes={{
            [COMMENTS_PATH]: COMMENTS_OK,
            [`/api/v1/projects/${PROJECT_ID}/builds/dep-401/server-log`]: ok({
              log: "Error: listen EADDRINUSE",
            }),
          }}
          project={CRASHED_SERVER_PROJECT}
          run={(cancelled) => flipCrashedProcessToRunning(cancelled)}
        />
      ),
      readyWhen: 'iframe[src^="http://127.0.0.1:45001/"]',
    },
    {
      // The port-unreachable watchdog: a loopback prototype that never
      // loads (nothing serves the fake port either, same as
      // `review/loopback-embed`), with its wait shrunk from the real 8s to
      // 10ms through `watchdogMs` so the fixture does not have to actually
      // wait 8 seconds.
      id: "review/port-watchdog",
      label: "Port-unreachable watchdog — the loopback port never answers",
      render: () => (
        <Scenario
          routes={{
            [COMMENTS_PATH]: COMMENTS_OK,
            // The reachability probe (`review-shell.tsx`'s `probe` state)
            // fetches this exact URL — the loopback origin's root — and this
            // stub makes it REJECT, the same outcome a real refused
            // connection produces. That is the honest case this state
            // demonstrates: on the HOST machine, an unpublished Docker port
            // is refused almost instantly (not a hang), and — measured —
            // Chromium still fires the iframe's OWN `onLoad` for that failed
            // navigation's error page, which is exactly why the banner does
            // not key off `onLoad`/`prototypeLoaded` any more. The probe's
            // `fetch` is the only signal that tells "nothing answered" apart
            // from "the browser already gave up and rendered its own page",
            // and stubbing it with `NETWORK_ERROR` is what makes this state
            // an automated test of that wiring, not just a picture: the
            // registry sweep's `readyWhen` below only passes if
            // `review-shell.tsx` actually calls this fetch, actually reads
            // its rejection, and actually renders the banner because of it.
            //
            // The bridge asset, not the origin root: the probe names the
            // path the server reported, because the router answers that one
            // without ever starting a server prototype's process.
            "http://127.0.0.1:45001/__desde/bridge-gallery.js": NETWORK_ERROR,
          }}
        >
          <ReviewShell
            project={{
              ...REVIEW_PROJECT,
              prototypeOrigin: "http://127.0.0.1:45001",
              mode: "loopback",
              serve: "static",
              range: { from: 45000, to: 45010 },
              bridgeAssetPath: "__desde/bridge-gallery.js",
            }}
            watchdogMs={10}
          />
        </Scenario>
      ),
      readyWhen: '[data-testid="port-watchdog"]',
    },
    {
      // Folds two must-have states into one screenshot: the resolved row
      // (muted text + check icon) only shows once "Show resolved" is on, and
      // that same click is what the header's "Show resolved — active" badge
      // demonstrates too. Two states that differ by one boolean would just
      // be the same screenshot twice.
      id: "review/rail-populated-show-resolved",
      label: "Comment rail — Show resolved on (resolved row visible)",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => clickShowResolved(cancelled)}
        />
      ),
      readyWhen: '[data-testid="show-resolved"][data-state="checked"]',
    },
    {
      id: "review/header-effectively-public",
      label: "Public-link banner — dismissable, between the path and the tabs",
      render: () => (
        <ReviewShellFixture routes={{ [COMMENTS_PATH]: COMMENTS_OK }} project={{ ...REVIEW_PROJECT, access: "public-link", publicLinksEnabled: true }} />
      ),
      readyWhen: '[data-testid="public-notice"]',
    },
    {
      // Stored as "public-link", but the instance-wide kill switch is off, so
      // `canReadProject` (server/auth/authorize.ts) treats it exactly like
      // "all-members" and `effectivelyPublic` is false — no banner, sign-in
      // still required. The pair to the banner state above, and the only
      // thing that now tells the two apart: the "Public" badge that used to
      // be the difference was removed on 2026-08-25.
      id: "review/header-public-link-disabled-by-instance",
      label: "Public-link project, but the instance kill switch is off — no banner",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          project={{ ...REVIEW_PROJECT, access: "public-link", publicLinksEnabled: false }}
        />
      ),
      readyWhen: 'aside [role="tablist"]',
    },
    {
      id: "review/header-effectively-public-dismissed",
      label: "Public-link banner — dismissed, the rail closes back up",
      render: () => (
        <DismissedPublicNotice />
      ),
      // The banner is gone; this is what the rail looks like afterwards.
      readyWhen: 'aside [role="tablist"]',
    },
    {
      id: "review/deployment-failed-banner",
      label: "Failed-build banner",
      render: () => (
        <ReviewShellFixture routes={FAILED_DEPLOYMENT_ROUTES} run={(cancelled) => sendDeploymentFailure(cancelled)} />
      ),
      readyWhen: '[data-testid="deployment-failed-banner"]',
    },
    {
      // The most this column can hold: every reader of both is an Admin.
      id: "review/deployment-failed-banner-stacked",
      label: "Failed-build banner — under the public-link banner",
      render: () => (
        <ReviewShellFixture
          routes={FAILED_DEPLOYMENT_ROUTES}
          project={{ ...REVIEW_PROJECT, access: "public-link", publicLinksEnabled: true }}
          run={(cancelled) => sendDeploymentFailure(cancelled)}
        />
      ),
      readyWhen: '[data-testid="public-notice"] ~ [data-testid="deployment-failed-banner"]',
    },
    {
      id: "review/comment-mode-active",
      label: "Comments — Add comment armed",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => clickCommentMode(cancelled)}
        />
      ),
      readyWhen: '[data-testid="comment-mode"][aria-pressed="true"]',
    },
    {
      id: "review/row-selected",
      label: "Comment rail — row selected",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => clickRow(cancelled, /spacing between the two cards/i)}
        />
      ),
      readyWhen: '[data-testid^="comment-row-"][aria-current="true"]',
    },
    {
      id: "review/thread-popup-with-replies",
      label: "Popup — thread card, unresolved, with a reply",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => clickRow(cancelled, /The CTA copy reads a little flat/)}
        />
      ),
      readyWhen: 'button[title="Resolve"]',
    },
    {
      id: "review/thread-popup-resolved",
      label: "Popup — thread card, resolved",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => openResolvedThread(cancelled)}
        />
      ),
      readyWhen: 'button[title="Resolved"]',
    },
    {
      id: "review/reply-box-open",
      label: "Popup — reply textarea open",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => openReplyBox(cancelled)}
        />
      ),
      readyWhen: 'textarea[placeholder="Reply… (@ to mention)"]',
    },
    {
      id: "review/new-comment-composer",
      label: "Popup — new comment composer",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => openComposer(cancelled)}
        />
      ),
      readyWhen: 'textarea[placeholder="Add a comment… (@ to mention)"]',
      needsBrowser:
        "The message that opens this state must be posted from inside the prototype iframe's own realm, so the iframe's document has to have loaded — jsdom does not load it.",
    },
    {
      id: "review/mention-picker-matches",
      label: "Popup — @-mention picker, matches",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => openComposerWithMentionQuery(cancelled, "mo")}
        />
      ),
      readyWhen: '[class*="bg-popover"]',
      needsBrowser:
        "The message that opens this state must be posted from inside the prototype iframe's own realm, so the iframe's document has to have loaded — jsdom does not load it.",
    },
    {
      id: "review/mention-picker-no-matches",
      label: "Popup — @-mention picker, no matches",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => openComposerWithMentionQuery(cancelled, "zzzznotfound")}
        />
      ),
      readyWhen: '[class*="bg-popover"]',
      needsBrowser:
        "The message that opens this state must be posted from inside the prototype iframe's own realm, so the iframe's document has to have loaded — jsdom does not load it.",
    },
    {
      id: "review/identity-form",
      label: "Popup — \"Who's commenting?\" identity form",
      render: () => {
        // Cleared here (before mount, same as `setGalleryConfig`'s call
        // pattern elsewhere in this catalog) so a name typed and saved on a
        // PREVIOUS visit to this same state — the form's own "Save" button
        // writes to real localStorage — can never leave `identity` non-null
        // and silently swap this state to the composer instead.
        localStorage.removeItem(REVIEWER_IDENTITY_STORAGE_KEY)
        return (
          <ReviewShellFixture
            routes={{ [COMMENTS_PATH]: COMMENTS_OK, "/api/v1/auth/me": ok(ME_SIGNED_OUT) }}
            run={(cancelled) => openComposer(cancelled)}
          />
        )
      },
      readyWhen: "input#reviewer-name",
      needsBrowser:
        "The message that opens this state must be posted from inside the prototype iframe's own realm, so the iframe's document has to have loaded — jsdom does not load it.",
    },
    {
      // The detail a row opens. This is where a finished build's log lives
      // now: the tab itself no longer shows one, because a log is what you
      // read when something went wrong, not the first thing on the panel.
      id: "review/deployment-detail",
      label: "Build detail — opened from its row",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => openDeploymentDetail(cancelled)}
        />
      ),
      readyWhen: '[data-testid="deployment-detail"]',
      needsBrowser:
        "Reached by clicking a row on the Builds tab, which needs the tab's own list to have loaded first.",
    },
    {
      // A build that DIED, opened from its row. The step list is what makes
      // "failed at Install" readable without opening the log.
      id: "review/deployment-detail-failed",
      label: "Build detail — failed at Install",
      render: () => (
        <ReviewShellFixture
          routes={{
            [COMMENTS_PATH]: COMMENTS_OK,
            [`/api/v1/projects/${PROJECT_ID}/builds`]: ok({
              deployments: [
                sampleDeployment({
                  id: "dep-failed",
                  status: "failed",
                  buildLog: SAMPLE_FAILED_BUILD_LOG,
                  steps: SAMPLE_FAILED_BUILD_STEPS,
                }),
              ],
            }),
          }}
          run={(cancelled) => openDeploymentDetail(cancelled)}
        />
      ),
      readyWhen: '[data-testid="deployment-steps"]',
      needsBrowser:
        "Reached by clicking a row on the Builds tab, which needs the tab's own list to have loaded first.",
    },
    {
      // A build IN FLIGHT: two phases done, one spinning. The only state
      // where the running glyph shows, and the reason the step list is worth
      // having live rather than only after the fact.
      id: "review/deployment-detail-running",
      label: "Build detail — a build still running",
      render: () => (
        <ReviewShellFixture
          routes={{
            [COMMENTS_PATH]: COMMENTS_OK,
            [`/api/v1/projects/${PROJECT_ID}/builds`]: ok({
              deployments: [
                sampleDeployment({
                  id: "dep-running",
                  status: "building",
                  commitSha: null,
                  steps: sampleRunningBuildSteps(),
                }),
              ],
            }),
          }}
          run={(cancelled) => openDeploymentDetail(cancelled)}
        />
      ),
      readyWhen: '[data-testid="deployment-steps"] .animate-spin',
      needsBrowser:
        "Reached by clicking a row on the Builds tab, which needs the tab's own list to have loaded first.",
    },
    {
      // No steps at all: an uploaded bundle ran no phases, and neither did any
      // build from before the runner recorded them. The list is absent rather
      // than empty.
      id: "review/deployment-detail-no-steps",
      label: "Build detail — an upload, so no phases to show",
      render: () => (
        <ReviewShellFixture
          routes={{
            [COMMENTS_PATH]: COMMENTS_OK,
            [`/api/v1/projects/${PROJECT_ID}/builds`]: ok({
              deployments: [sampleDeployment({ id: "dep-upload", steps: null })],
            }),
          }}
          run={(cancelled) => openDeploymentDetail(cancelled)}
        />
      ),
      readyWhen: '[data-testid="deployment-detail"]',
      needsBrowser:
        "Reached by clicking a row on the Builds tab, which needs the tab's own list to have loaded first.",
    },
    {
      id: "review/deployments-tab",
      label: "Builds tab — the build list, newest first",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => openDeploymentsTab(cancelled)}
        />
      ),
      readyWhen: '[data-testid^="deployment-"]',
      needsBrowser:
        "The route this panel reports arrives as a ROUTE_CHANGED posted from inside the prototype iframe's own realm, so the iframe's document has to have loaded — jsdom does not load it.",
    },
    {
      id: "review/header-no-route",
      label: "Header — before the prototype reports a page",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          route={null}
          run={(cancelled) => showHeaderWithNoRoute(cancelled)}
        />
      ),
      readyWhen: '[data-testid="rail-page-path"]',
    },
    {
      id: "review/inspect-tab-empty",
      label: "Inspect tab — armed, nothing selected",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => openInspectTab(cancelled)}
        />
      ),
      readyWhen: '[role="tabpanel"]',
    },
    {
      id: "review/inspect-tab-populated",
      label: "Inspect tab — an element inspected",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => openInspectTabWithSelection(cancelled)}
        />
      ),
      readyWhen: '[role="tabpanel"] [data-slot="badge"]',
      needsBrowser:
        "ELEMENT_INSPECTED has to be posted from inside the prototype iframe's own realm, so the iframe's document has to have loaded — jsdom does not load it.",
    },
    {
      id: "review/rail-collapsed",
      label: "Rail collapsed — the prototype has the whole window",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => collapseRail(cancelled)}
        />
      ),
      readyWhen: '[data-testid="expand-rail"]',
    },
    {
      id: "review/rail-reopened",
      label: "Rail collapsed, then reopened — the tab you were on is still open",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => collapseThenExpandRail(cancelled)}
        />
      ),
      readyWhen: '[data-testid="collapse-rail"]',
    },
    {
      id: "review/versions-menu",
      label: "Branch menu open: several branches, and main twice",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) =>
            showVersions(VERSIONS, true, cancelled)
          }
        />
      ),
      readyWhen: '[role="menu"]',
    },
    {
      id: "review/versions-one",
      label: "Branch menu open: one branch",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => showVersions({ ...VERSIONS, versions: [SAMPLE_VERSION], branches: [] }, true, cancelled)}
        />
      ),
      readyWhen: '[role="menu"]',
    },
    {
      id: "review/versions-none",
      label: "Branch menu open: only the main branch",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => showVersions({ ...VERSIONS, versions: [], branches: [] }, true, cancelled)}
        />
      ),
      readyWhen: '[role="menu"]',
    },
    {
      id: "review/versions-unavailable",
      label: "Branch menu open: an uploaded project",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) =>
            showVersions(
              { versions: [], unavailable: "This project was uploaded, so it has no branches.", main: { branch: null, state: "built", pushedAt: hoursAgo(2) }, branches: [] },
              true,
              cancelled,
            )
          }
        />
      ),
      readyWhen: '[role="menu"]',
    },
    {
      id: "review/branch-open",
      label: "A pushed branch's page: its last build",
      render: () => (
        <ReviewShellFixture
          project={BRANCH_PROJECT}
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => showVersions({ ...VERSIONS, versions: [] }, false, cancelled)}
        />
      ),
      readyWhen: '[aria-label="Choose a branch"]',
    },
    {
      id: "review/laptop-followed",
      label: "The page went along with the laptop to another branch",
      render: () => <FollowedLaptop />,
      readyWhen: '[data-testid="laptop-notice"]',
    },
    {
      id: "review/laptop-note",
      label: "The laptop is on another branch than the page",
      render: () => <LaptopElsewhere />,
      readyWhen: '[data-testid="laptop-notice"]',
    },
    {
      id: "review/laptop-note-collapsed",
      label: "The laptop is on another branch, and the panel is collapsed",
      render: () => <LaptopElsewhere isCollapsed />,
      readyWhen: '[data-testid="laptop-notice"]',
    },
    {
      id: "review/version-open",
      label: "Unpushed work on screen",
      render: () => <ReviewShellFixture project={versionProject()} routes={VERSION_ROUTES} />,
    },
    {
      id: "review/history-tab",
      label: "History tab: one entry of each kind",
      render: () => <HistoryTab />,
      readyWhen: '[data-testid="history-entry"]',
    },
    {
      id: "review/history-lines",
      label: "History tab: the changed lines of an entry",
      render: () => <HistoryTab entry={0} />,
      readyWhen: '[data-testid="history-lines"] section',
    },
    {
      id: "review/history-many-files",
      label: "History tab: a long sentence and more files than it shows",
      render: () => <HistoryTab entry={3} />,
      readyWhen: '[data-testid="history-lines"] section',
    },
    {
      id: "review/history-empty",
      label: "History tab: no own changes on this branch",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK, [HISTORY_PATH]: ok({ versionId: null, entries: [] }) }}
          run={(cancelled) => clickTab(cancelled, /^History$/)}
        />
      ),
      readyWhen: '[data-slot="empty-state"]',
    },
    {
      id: "review/version-paused",
      label: "Unpushed work: paused, and the server doesn't know why",
      render: () => <ReviewShellFixture project={pausedProject(null)} routes={VERSION_ROUTES} />,
      readyWhen: '[data-testid="version-notice"]',
    },
    {
      id: "review/version-paused-unused",
      label: "Unpushed work: paused after 30 minutes",
      render: () => <ReviewShellFixture project={pausedProject({ unusedMs: 30 * 60_000 })} routes={VERSION_ROUTES} />,
      readyWhen: '[data-testid="version-notice"]',
    },
    {
      id: "review/version-paused-memory",
      label: "Unpushed work: paused for another prototype",
      render: () => <ReviewShellFixture project={pausedProject("memory")} routes={VERSION_ROUTES} />,
      readyWhen: '[data-testid="version-notice"]',
    },
    {
      id: "review/version-waiting",
      label: "Unpushed work: waiting for memory, while sync is paused",
      render: () => (
        <ReviewShellFixture
          project={versionProject({
            process: { state: "stopped" },
            waitingForMemory: true,
            problems: [{ id: "p1", state: "conflict", files: ["src/pages/Checkout.tsx"], detail: "" }],
          })}
          routes={VERSION_ROUTES}
        />
      ),
      readyWhen: '[data-testid="version-notice"]',
    },
    ...SYNC_PROBLEMS.map(([id, label, problem]) => ({
      id: `review/version-${id}`,
      label: `Unpushed work: ${label}`,
      render: () => <ReviewShellFixture project={versionProject({ problems: [{ id, ...problem }] })} routes={VERSION_ROUTES} />,
      readyWhen: '[data-testid="version-notice"]',
    })),
    {
      id: "review/version-install-failed",
      label: "Unpushed work: the last install failed",
      render: () => (
        <ReviewShellFixture
          project={versionProject({ installFailed: { showing: "2026-12-21T14:32:00.000Z" } })}
          routes={VERSION_ROUTES}
        />
      ),
      readyWhen: '[data-testid="version-notice"]',
    },
    {
      id: "review/version-log",
      label: "Unpushed work: it isn't running, log open",
      render: () => (
        <ReviewShellFixture
          project={versionProject({ process: { state: "crashed" } })}
          routes={VERSION_ROUTES}
          run={(cancelled) => press(cancelled, /^View log$/)}
        />
      ),
      readyWhen: '[role="dialog"] pre',
    },
    {
      id: "review/access-dialog",
      label: "Access dialog open",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => clickAccess(cancelled)}
        />
      ),
      readyWhen: '[data-slot="dialog-content"]',
    },
    {
      id: "review/repo-dialog",
      label: "Repo dialog open",
      render: () => (
        <ReviewShellFixture
          routes={{ [COMMENTS_PATH]: COMMENTS_OK }}
          run={(cancelled) => clickRepo(cancelled)}
        />
      ),
      readyWhen: '[data-slot="dialog-content"]',
    },
  ],
}
