// @vitest-environment jsdom

/** Where the Inspect tab says an element is. */

import { afterEach, describe, expect, it } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import type { InspectionData } from "@/types/bridge"
import { ViewerInspectorPanel } from "../inspector-panel"

const ELEMENT = {
  tagName: "a",
  selector: "a.button",
  classes: [],
  rect: { x: 0, y: 0, width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10 },
  styles: [],
  tokens: [],
  boxModel: {
    margin: { top: 0, right: 0, bottom: 0, left: 0 },
    border: { top: 0, right: 0, bottom: 0, left: 0 },
    padding: { top: 0, right: 0, bottom: 0, left: 0 },
    content: { width: 10, height: 10 },
  },
  pageSourceFile: "src/pages/overview.tsx",
} as unknown as InspectionData

const show = (inspection: InspectionData): void => void render(<ViewerInspectorPanel inspection={inspection} active repo={null} />)

describe("the element's place in the code", () => {
  afterEach(cleanup)

  it("is the element's own file and line, also when the page is another file", () => {
    show({ ...ELEMENT, authoredAt: { file: "src/components/Button.tsx", line: 62, column: 6 } })
    expect(screen.getByText("src/components/Button.tsx:62")).toBeTruthy()
    expect(screen.queryByText("src/pages/overview.tsx")).toBeNull()
  })
  it("is the page's file when the element's own is not known", () => {
    show(ELEMENT)
    expect(screen.getByText("src/pages/overview.tsx")).toBeTruthy()
  })
})
