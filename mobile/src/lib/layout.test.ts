import { describe, expect, test } from "bun:test"
import { horizontalContentInset, splitSidebarWidth, usesSplitLayout } from "./layout"

describe("window layout", () => {
  test("keeps the outer Duo display and ordinary phones in one column", () => {
    expect(usesSplitLayout(466)).toBe(false)
    expect(usesSplitLayout(390)).toBe(false)
    expect(usesSplitLayout(678)).toBe(false)
    expect(usesSplitLayout(669)).toBe(false)
  })

  test("splits the inner Duo display and other wide windows", () => {
    expect(usesSplitLayout(951)).toBe(true)
  })

  test("sizes the sidebar from the current window", () => {
    expect(splitSidebarWidth(669)).toBe(280)
    expect(splitSidebarWidth(951)).toBe(340)
  })

  test("applies each safe-area edge on its own", () => {
    expect(horizontalContentInset({ left: 0, right: 84 }, 16)).toEqual({
      paddingLeft: 16,
      paddingRight: 100,
    })
  })
})
