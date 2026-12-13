import { expect, test } from "bun:test"
import {
  auditFix,
  citationQuote,
  correctionKey,
  feedbackFor,
  toolOutcomes,
  resumeCommand,
} from "./memoryFeedback"

const base = { _id: "event", createdAt: 1 }

test("only a matching resolution settles an interrupt and corrections carry no new memory", () => {
  const entry = {
    ...base,
    kind: "memory_interrupt" as const,
    interruptId: "i",
    memoryId: "M-01",
    workingSet: [
      { id: "M-01", cited: true },
      { id: "M-02", cited: false },
    ],
  }
  expect(resumeCommand("c", entry, " ", [], false)).toBeNull()
  expect(resumeCommand("c", entry, " cents ", ["M-01", "M-02"], true)).toEqual({
    type: "chat.resumeInterrupted",
    chatId: "c",
    interruptId: "i",
    correction: "cents",
    selectedIds: ["M-01"],
    enforce: true,
  })
  expect(
    feedbackFor([
      entry,
      { ...base, kind: "memory_interrupt_resolution", interruptId: "other", selectedIds: [] },
    ]).resolutions.has("i"),
  ).toBe(false)
  const line = `First [M-01] ${"x".repeat(330)} then 12 dollars. [M-01]`
  const quote = citationQuote(line, "M-01", line.lastIndexOf("[M-01]"))
  expect(quote).toContain("then 12 dollars. [M-01]")
  expect(quote).not.toContain("First")
  expect(citationQuote(line, "M-02", line.lastIndexOf("[M-01]"))).toBeUndefined()
})

test("audit failures settle pending, user corrections and undo stay turn scoped", () => {
  const c = {
    ...base,
    kind: "memory_trace_correction" as const,
    memoryId: "M-02",
    turn: 3,
    label: "not_applicable" as const,
  }
  const item = { id: "M-02", label: "violated" as const, cause: "not_followed" as const }
  const state = feedbackFor([{ ...base, kind: "memory_trace", turn: 3, status: "failed", labels: [] }, c])
  expect(state.settled.has(3)).toBe(true)
  expect(state.corrections.get(correctionKey(3, item.id))?.label).toBe("not_applicable")
  expect(auditFix(item, c)).toBeUndefined()
  expect(auditFix({ ...item, correctionAllowed: false })).toBeUndefined()
  expect(auditFix({ ...item, cause: "memory_conflict" })).toBe("draft")
  expect(auditFix(item)).toBe("enforce")
  const undo = feedbackFor([c, { ...c, turn: 4, label: "injected_without_effect" }, { ...c, label: null }])
  expect(undo.corrections.has(correctionKey(3, item.id))).toBe(false)
  expect(undo.corrections.get(correctionKey(4, item.id))?.label).toBe("injected_without_effect")
})

test("record only an exact returned permission option and tool id", () => {
  const call = {
    ...base,
    kind: "tool_call" as const,
    tool: {
      kind: "tool",
      toolId: "t",
      input: {
        questions: [
          { header: "Execution approval", question: "Check sample?", id: "q", options: [{ label: "Deny" }] },
        ],
      },
    },
  }
  const result = {
    ...base,
    _id: "r",
    kind: "tool_result" as const,
    toolId: "t",
    content: { answers: { q: ["Deny"] } },
  }
  expect(toolOutcomes([call, result]).receipts.get("event")).toBe("Deny")
  expect(toolOutcomes([call, { ...result, toolId: "wrong" }]).receipts.size).toBe(0)
  expect(toolOutcomes([call, { ...result, content: { answers: { q: ["Allow"] } } }]).receipts.size).toBe(0)
  expect(toolOutcomes([call, { ...base, kind: "user_prompt", content: "next" }, result]).receipts.size).toBe(
    0,
  )
  const payload = { ...result, content: "denied", isError: true }
  expect(toolOutcomes([call, payload]).results.get(call._id)?.isError).toBe(true)
  expect(toolOutcomes([call, { ...base, kind: "user_prompt", content: "next" }, payload]).results.size).toBe(
    0,
  )
})
