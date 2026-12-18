import { expect, test } from "bun:test"
import { memoryRecord, findEvidence, transferReceiptKey } from "./memoryRecord"
import { isPastExpiry, restoreMemoryPatch } from "./memoryRequests"
import { answerPayload, executionInfo } from "./questionForm"
import type { TranscriptEntry } from "../types"
const row = { _id: "t", createdAt: 1 }
test("record shows the selected uses and latest human verdict without inflating pending audit", () => {
  const rows = memoryRecord([
    {
      ...row,
      kind: "memory_preview",
      previewId: "p",
      turn: 3,
      memories: [{ id: "M-02", content: "Synthetic", scope: "project" }],
    },
    {
      ...row,
      kind: "memory_preview_decision",
      previewId: "p",
      decision: "go_on",
      selectedIds: ["M-02"],
      expectedUses: [
        { id: "M-02", expectedUse: "Exact" },
        { id: "M-03", expectedUse: "Other" },
      ],
    },
    { ...row, kind: "memory_trace", turn: 3, status: "pending", labels: [] },
    { ...row, kind: "memory_trace", turn: 3, labels: [{ id: "M-02", label: "injected_without_effect" }] },
    { ...row, kind: "memory_trace_correction", turn: 3, memoryId: "M-02", label: "not_applicable" },
  ]).rows
  expect(rows.map((x) => x.notes)).toEqual([
    [{ id: "M-02", text: "Not applicable" }],
    [{ id: "M-02", text: "Exact" }],
  ])
})
test("evidence never borrows the same tool ID or quoted words from a different prompt", () => {
  const item = { id: "M-01", label: "operational" as const, toolId: "tool", quote: "cents" }
  const rows: TranscriptEntry[] = [
    { ...row, kind: "tool_result", toolId: "tool", content: "old cents" },
    { ...row, kind: "user_prompt", content: "next" },
    { ...row, _id: "trace", kind: "memory_trace", labels: [item] },
  ]
  expect(findEvidence(rows, "trace", item)).toBeUndefined()
  rows.splice(2, 0, { ...row, kind: "tool_result", toolId: "tool", content: "new cents" })
  expect(findEvidence(rows, "trace", item)?.text).toBe("new cents")
})
test("multi-part prompts preserve option labels and full question keys, never free text for approvals", () => {
  const prompt = 'Allow once?\n{"command":"echo example","cwd":"/demo"}'
  const q = [
    { id: "first", question: "Choose", multiSelect: true, options: [{ label: "A" }, { label: "B" }] },
    { header: "Execution approval", question: prompt, options: [{ label: "Deny" }] },
  ]
  const first = { picks: ["A", "B"], text: "" }
  expect(answerPayload(q, [first, { picks: [], text: "allow" }])).toBeNull()
  expect(answerPayload(q, [first, { picks: ["Deny"], text: "" }])?.answers).toEqual({
    first: ["A", "B"],
    [prompt]: ["Deny"],
  })
  expect(executionInfo(prompt).raw).toBe(prompt.slice(prompt.indexOf("\n") + 1))
})

test("execution follows dispatched prompts through a recovery without a new preview", () => {
  const rows = memoryRecord([
    { ...row, _id: "first", kind: "user_prompt", hidden: true, content: "" },
    { ...row, _id: "second", kind: "user_prompt", hidden: true, content: "" },
    { ...row, _id: "review", kind: "memory_preview", previewId: "p", turn: 2, memories: [] },
    { ...row, _id: "partial", kind: "interrupted", assistantText: "Partial [M-02]" },
    { ...row, _id: "stop", kind: "memory_interrupt", interruptId: "resume", memoryId: "M-02", workingSet: [] },
    { ...row, _id: "resume", kind: "user_prompt", hidden: true, content: "" },
    { ...row, _id: "resolution", kind: "memory_interrupt_resolution", interruptId: "resume", selectedIds: ["M-02"] },
    { ...row, _id: "late", kind: "memory_trace", turn: 1, labels: [] },
    { ...row, _id: "corrected", kind: "assistant_text", text: "Corrected [M-02]" },
  ]).rows
  expect(rows.map(({ key, turn }) => [key, turn])).toEqual([
    ["corrected", 3], ["late", 1], ["resolution", 3], ["stop", 2], ["partial", 2],
  ])
})

test("late audit locates turn 1 evidence even after queued turn 2 starts and never borrows from turn 2", () => {
  const item = { id: "M-02", label: "operational" as const, toolId: "tool-1", quote: "cents.ts" }
  const transcript: TranscriptEntry[] = [
    { ...row, _id: "p1", kind: "user_prompt", content: "Turn 1" },
    {
      ...row,
      _id: "call-1",
      kind: "tool_call",
      tool: { kind: "tool", toolKind: "write_file", toolId: "tool-1", toolName: "Write", input: { file_path: "src/cents.ts" } },
    },
    { ...row, _id: "res-1", kind: "tool_result", toolId: "tool-1", content: "Saved." },
    { ...row, _id: "p2", kind: "user_prompt", content: "Turn 2" },
    { ...row, _id: "res-2", kind: "tool_result", toolId: "tool-1", content: "turn 2 unrelated cents.ts" },
    { ...row, _id: "trace-1", kind: "memory_trace", turn: 1, labels: [item] },
  ]
  const record: TranscriptEntry[] = [
    { ...row, _id: "p1", kind: "user_prompt", hidden: true, content: "" },
    { ...row, _id: "p2", kind: "user_prompt", hidden: true, content: "" },
    { ...row, _id: "trace-1", kind: "memory_trace", turn: 1, labels: [item] },
  ]

  // Matches the tool_call request containing cents.ts rather than the "Saved." tool_result or turn 2's output.
  expect(findEvidence(transcript, "trace-1", item, record)).toEqual({
    id: "call-1",
    text: JSON.stringify({ file_path: "src/cents.ts" }, null, 2),
    source: "Tool request · Write",
  })

  // If turn 1 is not loaded in the transcript window, never fall back to turn 2.
  const onlyTurn2 = transcript.slice(3)
  expect(findEvidence(onlyTurn2, "trace-1", item, record)).toBeUndefined()

  // If the excerpt is absent from both tool request and result, leave it unverified.
  expect(
    findEvidence(transcript, "trace-1", { ...item, quote: "missing-excerpt" }, record),
  ).toBeUndefined()
})

test("expired memory restore explicitly extends or clears past expiry and transfer receipts isolate per stage", () => {
  const now = Date.parse("2026-12-18T12:00:00.000Z")
  const past = "2026-12-17T12:00:00.000Z"
  const future = "2026-12-25T12:00:00.000Z"
  expect(isPastExpiry(past, now)).toBe(true)
  expect(isPastExpiry(future, now)).toBe(false)
  expect(isPastExpiry(null, now)).toBe(false)
  expect(restoreMemoryPatch({ expiresAt: past }, "extend", now)).toEqual({
    status: "active",
    expiresAt: future,
  })
  expect(restoreMemoryPatch({ expiresAt: past }, "forever", now)).toEqual({
    status: "active",
    expiresAt: null,
  })
  expect(restoreMemoryPatch({ expiresAt: future }, "extend", now)).toEqual({
    status: "active",
  })
  expect(transferReceiptKey("http://a", "c1", "tr1", "M-1:1:x")).not.toBe(
    transferReceiptKey("http://a", "c1", "tr2", "M-1:1:x"),
  )
})
