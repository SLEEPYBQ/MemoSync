import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { reconcileServerExpectedUses, ReplyMarkdown, WorkingMemorySelectionError } from "./MemoryPreviewMessage"
import { runMountedRaceSuite } from "../../test-utils/runMountedRaceSuite"

runMountedRaceSuite("archived working-memory rows and audit controls", new URL("./MemoryPreviewMessage.browser.ts", import.meta.url))
runMountedRaceSuite("working-memory confirmation disclosure and receipt", new URL("./MemoryConfirmation.browser.ts", import.meta.url))

describe("ReplyMarkdown", () => {
  test("renders Markdown without losing memory citation chips", () => {
    const html = renderToStaticMarkup(
      <ReplyMarkdown text={"**重点**\n\n- [M-76]\n- 普通条目"} />,
    )

    expect(html).toContain("<strong>重点</strong>")
    expect(html).toContain("<ul>")
    expect(html).toContain("[M-76]")
    expect(html).not.toContain("memosync-memory:")
  })
})

describe("working-memory failure recovery", () => {
  test("shows an explicit error and retry control instead of a successful empty-selection message", () => {
    const html = renderToStaticMarkup(<WorkingMemorySelectionError error="Working-memory selection failed." onRetry={() => {}} />)
    expect(html).toContain('role="alert"')
    expect(html).toContain("Working-memory selection failed.")
    expect(html).toContain("Retry selection")
    expect(html).toContain("Choose items from the memory pool")
    expect(html).not.toContain("working memory is empty")
  })
})

describe("reconcileServerExpectedUses", () => {
  test("ignores stale server snapshots for locally planned rows but applies newer server revisions", () => {
    const allowedIds = new Set(["M-01", "M-02"])
    const lastServerUses = new Map<string, string>()
    const planTokens = new Map<string, number>()

    // Initial server snapshot seeds M-01.
    expect(reconcileServerExpectedUses({
      uses: [{ id: "M-01", expectedUse: "Initial server guidance." }],
      allowedIds,
      authoritativeDecision: false,
      lastServerUses,
      planTokens,
    })).toEqual({
      toApply: [{ id: "M-01", text: "Initial server guidance." }],
      supersededPlans: new Set(),
    })

    // Screen A manually plans M-02 (token 1) and revises M-01 locally (token -1).
    planTokens.set("M-01", -1)
    planTokens.set("M-02", 1)

    // Re-rendering with the same server snapshot does not clobber Screen A's local guidance.
    expect(reconcileServerExpectedUses({
      uses: [{ id: "M-01", expectedUse: "Initial server guidance." }],
      allowedIds,
      authoritativeDecision: false,
      lastServerUses,
      planTokens,
    })).toEqual({
      toApply: [],
      supersededPlans: new Set(),
    })

    // Screen B revises both M-01 and M-02: the newer broadcast supersedes Screen A's tokens.
    expect(reconcileServerExpectedUses({
      uses: [
        { id: "M-01", expectedUse: "Screen B revised M-01." },
        { id: "M-02", expectedUse: "Screen B revised M-02." },
      ],
      allowedIds,
      authoritativeDecision: false,
      lastServerUses,
      planTokens,
    })).toEqual({
      toApply: [
        { id: "M-01", text: "Screen B revised M-01." },
        { id: "M-02", text: "Screen B revised M-02." },
      ],
      supersededPlans: new Set(["M-01", "M-02"]),
    })
    expect(planTokens.get("M-02")).toBe(-1)

    // If Screen B later reverts M-01 back to the original wording, it still applies.
    expect(reconcileServerExpectedUses({
      uses: [{ id: "M-01", expectedUse: "Initial server guidance." }],
      allowedIds,
      authoritativeDecision: false,
      lastServerUses,
      planTokens,
    })).toEqual({
      toApply: [{ id: "M-01", text: "Initial server guidance." }],
      supersededPlans: new Set(["M-01"]),
    })
  })
})
