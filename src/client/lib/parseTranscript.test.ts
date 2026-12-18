import { describe, expect, test } from "bun:test"
import { processTranscriptMessages } from "./parseTranscript"
import { hasOpenMemoryPreparationStep } from "./memoryPreparation"

test("retained Stop text hydrates immediately before the interruption in the transcript", () => {
  const messages = processTranscriptMessages([
    { kind: "interrupted", _id: "stop", createdAt: 100, assistantText: "  Partial\ntext  " },
    { kind: "interrupted", _id: "other-stop", createdAt: 200 },
  ])
  expect(messages.map((message) => message.kind)).toEqual(["assistant_text", "interrupted", "interrupted"])
  expect(messages[0]).toMatchObject({ id: "stop:assistant", text: "  Partial\ntext  " })
  expect(messages[1]?.id).toBe("stop")
})
import { getLatestToolIds } from "../app/derived"
import type { TranscriptEntry } from "../../shared/types"

function entry(partial: Omit<TranscriptEntry, "_id" | "createdAt">): TranscriptEntry {
  return {
    _id: crypto.randomUUID(),
    createdAt: Date.now(),
    ...partial,
  } as TranscriptEntry
}

describe("processTranscriptMessages", () => {
  test("folds confirmation mode, current-revision reasons and exact automatic selection", () => {
    const result = processTranscriptMessages([
      entry({ kind: "memory_preview", previewId: "p", confirmationMode: "every_turn", memories: [{ id: "M-1", content: "Old", scope: "personal" }] }),
      entry({ kind: "memory_preview_relevance", previewId: "p", revision: 0, relevant: [], confirmationReasons: [{ id: "M-1", reason: "first", version: 1 }] }),
      entry({ kind: "memory_preview_update", previewId: "p", revision: 1, confirmationMode: "on_change", memories: [{ id: "M-2", content: "New", scope: "personal" }] }),
      entry({ kind: "memory_preview_relevance", previewId: "p", revision: 1, relevant: [{ id: "M-2", why: "Relevant" }], confirmationReasons: [{ id: "M-2", reason: "changed", version: 2, previousVersion: 1 }], expectedUses: [{ id: "M-2", expectedUse: "Apply it." }] }),
      entry({ kind: "memory_preview_relevance", previewId: "p", revision: 0, relevant: [], confirmationReasons: [{ id: "M-1", reason: "first", version: 1 }] }),
      entry({ kind: "memory_preview_decision", previewId: "p", decision: "go_on", auto: true, autoReason: "confirmed", selectedIds: ["M-2"], expectedUses: [{ id: "M-2", expectedUse: "Apply it." }] }),
    ])
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      confirmationMode: "on_change", confirmationReasons: [{ id: "M-2", reason: "changed", version: 2, previousVersion: 1 }],
      decisionAuto: true, decisionAutoReason: "confirmed", decisionSelectedIds: ["M-2"], decisionExpectedUses: [{ id: "M-2", expectedUse: "Apply it." }],
    })
  })
  test("hydrates a memory expiry receipt as one row", () => {
    const result = processTranscriptMessages([entry({ kind: "memory_expired", ids: ["M-1", "M-2"], turn: 2 })])
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ kind: "memory_expired", ids: ["M-1", "M-2"], turn: 2 })
  })
  test("hydrates team update ids and turn", () => {
    const result = processTranscriptMessages([entry({ kind: "memory_team_updated", added: ["M-1"], changed: ["M-2"], removed: ["M-3"], turn: 2 })])
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ kind: "memory_team_updated", added: ["M-1"], changed: ["M-2"], removed: ["M-3"], turn: 2 })
  })

  test("suppresses only corrected trace recaps and restores them on withdrawal", () => {
    const trace = entry({ kind: "memory_trace", turn: 1, labels: [{ id: "M-1", label: "violated" }], summary: "Synthetic audit recap." })
    const correction = entry({ kind: "memory_trace_correction", turn: 1, memoryId: "M-1", label: "not_applicable" })
    const unrelated = entry({ kind: "memory_trace_correction", turn: 1, memoryId: "M-2", label: "operational" })
    const withdrawal = entry({ kind: "memory_trace_correction", turn: 1, memoryId: "M-1", label: null })
    expect(processTranscriptMessages([trace])[0]).toMatchObject({ summary: "Synthetic audit recap." })
    expect(processTranscriptMessages([trace, unrelated])[0]).toMatchObject({ summary: "Synthetic audit recap." })
    expect(processTranscriptMessages([trace, correction])[0]).toMatchObject({ summary: undefined, labels: [{ userLabel: "not_applicable" }] })
    expect(processTranscriptMessages([trace, correction, withdrawal])[0]).toMatchObject({ summary: "Synthetic audit recap." })
  })

  test("folds corrections into the matching turn, last wins and withdrawal clears", () => {
    const trace = (turn: number) => entry({ kind: "memory_trace", turn, labels: [{ id: "M-1", label: "violated" }] })
    const correction = (turn: number, label: "operational" | "not_applicable" | null, note?: string) =>
      entry({ kind: "memory_trace_correction", turn, memoryId: "M-1", label, note })
    const records = [trace(1), trace(2), correction(1, "operational"), correction(2, "not_applicable", "No image"), correction(1, null)]
    const result = processTranscriptMessages(records)
    expect(result).toHaveLength(2)
    expect(result[0]).toMatchObject({ kind: "memory_trace", labels: [{ id: "M-1", label: "violated" }] })
    expect(result[1]).toMatchObject({ kind: "memory_trace", labels: [{ userLabel: "not_applicable", userNote: "No image" }] })
    expect((result[0] as Extract<typeof result[number], { kind: "memory_trace" }>).labels[0]!.userLabel).toBeUndefined()
  })
  test("corrections in one turn do not affect other memory ids", () => {
    const result = processTranscriptMessages([
      entry({ kind: "memory_trace", turn: 1, labels: [{ id: "M-1", label: "violated" }, { id: "M-2", label: "operational" }] }),
      entry({ kind: "memory_trace_correction", turn: 1, memoryId: "M-1", label: "not_applicable", note: "No image" }),
      entry({ kind: "memory_trace_correction", turn: 1, memoryId: "M-3", label: "violated" }),
    ])
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ labels: [{ id: "M-1", userLabel: "not_applicable", userNote: "No image" }, { id: "M-2", label: "operational" }] })
    expect((result[0] as Extract<typeof result[number], { kind: "memory_trace" }>).labels[1]!.userLabel).toBeUndefined()
  })
  test("keeps late automatic memory cards with their producing turns after hydration", () => {
    const entries = [
      entry({ kind: "user_prompt", content: "First task" }),
      entry({ kind: "assistant_text", text: "First answer" }),
      entry({ kind: "user_prompt", content: "Second task" }),
      entry({ kind: "assistant_text", text: "Second answer" }),
      entry({ kind: "user_prompt", content: "Third task" }),
      entry({ kind: "memory_candidates", turn: 2, candidates: [{ id: "M-2", auto: true }] }),
      entry({ kind: "memory_candidates", turn: 1, candidates: [{ id: "M-1", auto: true }] }),
    ]
    const originalIds = entries.map(e => e._id)
    const hydrated = processTranscriptMessages(entries)
    expect(hydrated.map(message => message.kind === "user_prompt" ? message.content
      : message.kind === "assistant_text" ? message.text
      : message.kind === "memory_candidates" ? message.candidates[0]!.id : message.kind))
      .toEqual(["First task", "First answer", "M-1", "Second task", "Second answer", "M-2", "Third task"])
    expect(entries.map(e => e._id)).toEqual(originalIds)
    expect(processTranscriptMessages(entries)).toEqual(hydrated)
  })

  test("folds legacy duplicate tool starts while preserving later reuse after completion", () => {
    const call = () => entry({ kind: "tool_call", tool: { kind: "tool", toolKind: "unknown_tool", toolName: "propose_memory", toolId: "call-1", input: {} } })
    const result = () => entry({ kind: "tool_result", toolId: "call-1", content: "ok", isError: false })
    const messages = processTranscriptMessages([call(), call(), result(), call(), result()])
    const tools = messages.filter(message => message.kind === "tool")
    expect(tools).toHaveLength(2)
    expect(tools.every(tool => tool.rawResult === "ok")).toBe(true)
    const recovered = processTranscriptMessages([call(), entry({ kind: "user_prompt", content: "Next turn" }), call(), result()])
    expect(recovered.filter(message => message.kind === "tool")).toHaveLength(2)
  })

  test("preserves working-memory selection failure separately from an empty successful result", () => {
    const preview = entry({ kind: "memory_preview", previewId: "failed-w", memories: [{ id: "M-1", content: "Use cents", scope: "project" }], relevancePending: true })
    const failed = processTranscriptMessages([
      preview,
      entry({ kind: "memory_preview_relevance", previewId: "failed-w", relevant: [], expectedUses: [], error: "Working-memory selection failed." }),
    ])
    expect(failed[0]).toMatchObject({ kind: "memory_preview", selectionError: "Working-memory selection failed.", relevant: [] })
    const recovered = processTranscriptMessages([
      preview,
      entry({ kind: "memory_preview_update", previewId: "failed-w", revision: 1, memories: [{ id: "M-1", content: "Use cents", scope: "project" }], relevancePending: true }),
      entry({ kind: "memory_preview_relevance", previewId: "failed-w", revision: 1, relevant: [{ id: "M-1", why: "Charging money" }], expectedUses: [{ id: "M-1", expectedUse: "Charge integer cents." }] }),
      entry({ kind: "memory_preview_relevance", previewId: "failed-w", revision: 0, relevant: [], error: "Late failure from the old selection" }),
    ])
    expect(recovered[0]).toMatchObject({ kind: "memory_preview", relevant: [{ id: "M-1", why: "Charging money" }], selectionError: undefined })
  })

  test("preserves the durable opening-Board owner on every Long-term parent", () => {
    const openingReviewId = "opening-review-1"
    const messages = processTranscriptMessages([
      entry({ kind: "memory_proposals", proposalsId: "p-1", openingReviewId, turn: 1, candidates: [] }),
      entry({ kind: "memory_transfer", transferId: "t-1", openingReviewId, turn: 1, suggestions: [] }),
      entry({ kind: "memory_checkup", checkupId: "c-1", openingReviewId, turn: 1 }),
    ])

    expect(messages.map((message) => (
      "openingReviewId" in message ? message.openingReviewId : undefined
    ))).toEqual([openingReviewId, openingReviewId, openingReviewId])
  })
  test("hydrates tool results onto prior tool calls", () => {
    const messages = processTranscriptMessages([
      entry({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "bash",
          toolName: "Bash",
          toolId: "tool-1",
          input: { command: "pwd" },
        },
      }),
      entry({
        kind: "tool_result",
        toolId: "tool-1",
        content: "/Users/jake/Projects/kanna\n",
      }),
    ])

    expect(messages).toHaveLength(1)
    expect(messages[0]?.kind).toBe("tool")
    if (messages[0]?.kind !== "tool") throw new Error("unexpected message")
    expect(messages[0].result).toBe("/Users/jake/Projects/kanna\n")
  })

  test("hydrates ask-user-question results with typed answers", () => {
    const messages = processTranscriptMessages([
      entry({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "ask_user_question",
          toolName: "AskUserQuestion",
          toolId: "tool-2",
          input: {
            questions: [{ question: "Provider?" }],
          },
        },
      }),
      entry({
        kind: "tool_result",
        toolId: "tool-2",
        content: { answers: { "Provider?": ["Codex"] } },
      }),
    ])

    expect(messages[0]?.kind).toBe("tool")
    if (messages[0]?.kind !== "tool") throw new Error("unexpected message")
    expect(messages[0].result).toEqual({ answers: { "Provider?": ["Codex"] } })
  })

  test("hydrates discarded prompt tool results", () => {
    const messages = processTranscriptMessages([
      entry({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "exit_plan_mode",
          toolName: "ExitPlanMode",
          toolId: "tool-3",
          input: {
            plan: "## Plan",
          },
        },
      }),
      entry({
        kind: "tool_result",
        toolId: "tool-3",
        content: { discarded: true },
      }),
    ])

    expect(messages[0]?.kind).toBe("tool")
    if (messages[0]?.kind !== "tool") throw new Error("unexpected message")
    expect(messages[0].result).toEqual({ discarded: true })
  })

  test("preserves attachments on hydrated user prompts", () => {
    const messages = processTranscriptMessages([
      entry({
        kind: "user_prompt",
        content: "Please inspect these.",
        attachments: [{
          id: "file-1",
          kind: "file",
          displayName: "spec.pdf",
          absolutePath: "/tmp/project/.kanna/uploads/spec.pdf",
          relativePath: "./.kanna/uploads/spec.pdf",
          contentUrl: "/api/projects/project-1/uploads/spec.pdf/content",
          mimeType: "application/pdf",
          size: 1234,
        }],
      }),
    ])

    expect(messages[0]?.kind).toBe("user_prompt")
    if (messages[0]?.kind !== "user_prompt") throw new Error("unexpected message")
    expect(messages[0].attachments).toHaveLength(1)
    expect(messages[0].attachments?.[0]?.relativePath).toBe("./.kanna/uploads/spec.pdf")
  })

  test("preserves context window update entries", () => {
    const messages = processTranscriptMessages([
      entry({
        kind: "context_window_updated",
        usage: {
          usedTokens: 126,
          totalProcessedTokens: 11_839,
          maxTokens: 258_400,
          compactsAutomatically: true,
        },
      }),
    ])

    expect(messages[0]?.kind).toBe("context_window_updated")
    if (messages[0]?.kind !== "context_window_updated") throw new Error("unexpected message")
    expect(messages[0].usage.maxTokens).toBe(258_400)
    expect(messages[0].usage.compactsAutomatically).toBe(true)
  })

  test("preserves failed memory trace terminal metadata", () => {
    const messages = processTranscriptMessages([
      entry({
        kind: "memory_trace",
        labels: [],
        status: "failed",
        errorClass: "TypeError",
        dropped: 2,
        turn: 4,
      }),
    ])

    expect(messages[0]).toMatchObject({
      kind: "memory_trace",
      labels: [],
      status: "failed",
      errorClass: "TypeError",
      dropped: 2,
      turn: 4,
    })
  })

  test("preserves an automatic Transfer landing target version when folding streamed results", () => {
    const transferId = "transfer-1"
    const messages = processTranscriptMessages([
      entry({ kind: "memory_transfer", transferId, turn: 2, pending: true, suggestions: [] }),
      entry({
        kind: "memory_transfer_result",
        transferId,
        done: true,
        suggestions: [{
          sourceId: "M-09",
          sourceContent: "Use pnpm in Alpha Shop",
          sourceScope: "project",
          sourceVersion: 7,
          sourceLabel: "Alpha Shop",
          rule: "Use the selected package manager consistently",
          content: "Use pnpm in this project",
          abstractionLevel: "contextual",
          suggestedScope: "project",
          landing: {
            route: "reinforces",
            targetId: "M-02",
            targetContent: "Use pnpm",
            targetVersion: 3,
          },
        }],
      }),
    ])

    const transfer = messages.find((message) => message.kind === "memory_transfer")
    expect(transfer).toMatchObject({
      kind: "memory_transfer",
      pending: false,
      suggestions: [{ landing: { targetId: "M-02", targetVersion: 3 } }],
    })
  })

  test("keeps a reparked Transfer card visible as scanning during invalidated recomputation", () => {
    const transferId = "transfer-recompute"
    const messages = processTranscriptMessages([
      // Step-one-held transfer cards are appended only after detection has
      // already finished, so their parent row may omit `pending` entirely.
      entry({ kind: "memory_transfer", transferId, turn: 2, suggestions: [] }),
      entry({ kind: "memory_transfer_result", transferId, done: false, suggestions: [] }),
    ])

    const transfer = messages.find((message) => message.kind === "memory_transfer")
    expect(transfer).toMatchObject({
      kind: "memory_transfer",
      pending: true,
      suggestions: [],
      decision: undefined,
    })
  })

  test("clears the Transfer spinner when cancelled before a final result", () => {
    const transferId = "cancelled-scan"
    const messages = processTranscriptMessages([
      entry({ kind: "memory_transfer", transferId, turn: 2, pending: true, suggestions: [] }),
      entry({ kind: "memory_transfer_result", transferId, done: false, suggestions: [] }),
      entry({ kind: "memory_transfer_decision", transferId, decision: "cancelled" }),
    ])

    expect(messages.find((message) => message.kind === "memory_transfer")).toMatchObject({
      pending: false,
      decision: "cancelled",
    })
  })

  test("preserves structured Claude ask-user-question results when a later echoed tool result arrives", () => {
    const messages = processTranscriptMessages([
      entry({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "ask_user_question",
          toolName: "AskUserQuestion",
          toolId: "tool-3",
          input: {
            questions: [{ question: "Provider?" }],
          },
        },
      }),
      entry({
        kind: "tool_result",
        toolId: "tool-3",
        content: { answers: { "Provider?": ["Codex"] } },
      }),
      entry({
        kind: "tool_result",
        toolId: "tool-3",
        content: "User has answered your questions: \"Provider?\"=\"Codex\".",
        debugRaw: JSON.stringify({
          type: "user",
          tool_use_result: {
            questions: [{ question: "Provider?" }],
            answers: { "Provider?": "Codex" },
          },
        }),
      }),
    ])

    expect(messages[0]?.kind).toBe("tool")
    if (messages[0]?.kind !== "tool") throw new Error("unexpected message")
    expect(messages[0].result).toEqual({ answers: { "Provider?": ["Codex"] } })
  })

  test("folds a reopened memory review into the same parents and ignores stale relevance", () => {
    const proposalsId = "proposals-1"
    const checkupId = "checkup-1"
    const previewId = "preview-1"
    const messages = processTranscriptMessages([
      entry({ kind: "memory_proposals", proposalsId, turn: 1, pending: true, candidates: [] }),
      entry({ kind: "memory_proposals_result", proposalsId, candidates: [{ id: "M-02" }] }),
      entry({ kind: "memory_proposals_decision", proposalsId, decision: "skipped" }),
      entry({ kind: "memory_checkup", checkupId, turn: 1, pending: true }),
      entry({
        kind: "memory_checkup_result",
        checkupId,
        suggestions: [{ kind: "staleness", memoryId: "M-01", reason: "possibly old" }],
      }),
      entry({ kind: "memory_checkup_decision", checkupId, decision: "skipped" }),
      entry({
        kind: "memory_preview",
        previewId,
        turn: 1,
        memories: [{ id: "M-01", content: "old set", scope: "personal" }],
      }),
      entry({ kind: "memory_preview_relevance", previewId, revision: 0, relevant: [{ id: "M-01", why: "old" }] }),
      entry({ kind: "memory_preparation_reset", previewId, revision: 1, from: "proposals", proposalsId, checkupId }),
      entry({ kind: "memory_proposals_decision", proposalsId, decision: "reviewed" }),
      entry({ kind: "memory_preparation_reset", previewId, revision: 1, from: "checkup", proposalsId, checkupId }),
      entry({ kind: "memory_checkup_result", checkupId, suggestions: [] }),
      entry({
        kind: "memory_preview_update",
        previewId,
        revision: 1,
        memories: [
          { id: "M-01", content: "old set", scope: "personal" },
          { id: "M-02", content: "newly accepted", scope: "project" },
        ],
        relevancePending: true,
      }),
      // A late answer from revision 0 must not annotate revision 1.
      entry({
        kind: "memory_preview_relevance",
        previewId,
        revision: 0,
        relevant: [{ id: "M-01", why: "stale" }],
        expectedUses: [{ id: "M-01", expectedUse: "Ignore this stale plan." }],
      }),
      entry({
        kind: "memory_preview_relevance",
        previewId,
        revision: 1,
        relevant: [{ id: "M-02", why: "current" }],
        expectedUses: [{ id: "M-02", expectedUse: "Apply the newly accepted memory." }],
      }),
    ])

    const proposals = messages.find((message) => message.kind === "memory_proposals")
    const checkup = messages.find((message) => message.kind === "memory_checkup")
    const preview = messages.find((message) => message.kind === "memory_preview")
    expect(proposals).toMatchObject({ decision: "reviewed", pending: false, candidates: [{ id: "M-02" }] })
    expect(checkup).toMatchObject({ pending: false, waiting: false, suggestions: [] })
    expect(preview).toMatchObject({
      refreshing: false,
      refreshVersion: 1,
      relevancePending: true,
      relevant: [{ id: "M-02", why: "current" }],
      expectedUses: [{ id: "M-02", expectedUse: "Apply the newly accepted memory." }],
    })
    if (preview?.kind !== "memory_preview") throw new Error("unexpected preview")
    expect(preview.memories.map((memory) => memory.id)).toEqual(["M-01", "M-02"])
  })

  test("hydrates Checkup failed lanes with the matching parent", () => {
    const messages = processTranscriptMessages([
      entry({ kind: "memory_checkup", checkupId: "c-failed", turn: 2, pending: true }),
      entry({
        kind: "memory_checkup_result",
        checkupId: "c-failed",
        suggestions: [],
        failedKinds: ["conflict", "staleness"],
      }),
      entry({ kind: "memory_checkup_decision", checkupId: "c-failed", decision: "failed" }),
    ])

    expect(messages).toContainEqual(expect.objectContaining({
      kind: "memory_checkup",
      checkupId: "c-failed",
      pending: false,
      suggestions: [],
      failedKinds: ["conflict", "staleness"],
      decision: "failed",
    }))
  })

  test("a Step 1 reopen leaves Step 2 waiting instead of replaying its old pending skeleton", () => {
    const messages = processTranscriptMessages([
      entry({ kind: "memory_proposals", proposalsId: "p-1", turn: 1, candidates: [{ id: "M-02" }] }),
      entry({ kind: "memory_proposals_decision", proposalsId: "p-1", decision: "skipped" }),
      entry({ kind: "memory_checkup", checkupId: "c-1", turn: 1, pending: true }),
      entry({ kind: "memory_checkup_result", checkupId: "c-1", suggestions: [] }),
      entry({
        kind: "memory_preview",
        previewId: "v-1",
        turn: 1,
        memories: [{ id: "M-01", content: "seed", scope: "personal" }],
      }),
      entry({
        kind: "memory_preparation_reset",
        previewId: "v-1",
        revision: 1,
        from: "proposals",
        proposalsId: "p-1",
        checkupId: "c-1",
      }),
    ])

    const checkup = messages.find((message) => message.kind === "memory_checkup")
    expect(checkup).toMatchObject({ pending: false, waiting: true, suggestions: undefined })
  })
})

describe("getLatestToolIds", () => {
  test("returns the latest unresolved special tool ids", () => {
    const messages = processTranscriptMessages([
      entry({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "ask_user_question",
          toolName: "AskUserQuestion",
          toolId: "tool-1",
          input: {
            questions: [{ question: "Provider?" }],
          },
        },
      }),
      entry({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "todo_write",
          toolName: "TodoWrite",
          toolId: "tool-2",
          input: {
            todos: [{ content: "Implement adapter", status: "in_progress", activeForm: "Implementing adapter" }],
          },
        },
      }),
    ])

    expect(getLatestToolIds(messages)).toEqual({
      AskUserQuestion: messages[0]?.kind === "tool" ? messages[0].id : null,
      ExitPlanMode: null,
      TodoWrite: messages[1]?.kind === "tool" ? messages[1].id : null,
    })
  })

  test("ignores discarded special tools when choosing the latest active id", () => {
    const messages = processTranscriptMessages([
      entry({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "ask_user_question",
          toolName: "AskUserQuestion",
          toolId: "tool-1",
          input: {
            questions: [{ question: "Provider?" }],
          },
        },
      }),
      entry({
        kind: "tool_result",
        toolId: "tool-1",
        content: { discarded: true, answers: {} },
      }),
      entry({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "exit_plan_mode",
          toolName: "ExitPlanMode",
          toolId: "tool-2",
          input: {
            plan: "## Plan",
          },
        },
      }),
      entry({
        kind: "tool_result",
        toolId: "tool-2",
        content: { discarded: true },
      }),
    ])

    expect(getLatestToolIds(messages)).toEqual({
      AskUserQuestion: null,
      ExitPlanMode: null,
      TodoWrite: null,
    })
  })

  test("a failed decision settles a pending preparation card instead of leaving it running", () => {
    const proposals = processTranscriptMessages([
      entry({ kind: "memory_proposals", proposalsId: "p-1", turn: 1, pending: true, candidates: [] }),
      entry({ kind: "memory_proposals_decision", proposalsId: "p-1", decision: "failed" }),
    ])
    expect(proposals[0]).toMatchObject({ kind: "memory_proposals", decision: "failed", pending: false })
    expect(hasOpenMemoryPreparationStep(proposals)).toBe(false)

    // A Transfer search that was already visible settles the same way: the
    // shell never remains a permanent scanning skeleton.
    const transfers = processTranscriptMessages([
      entry({ kind: "memory_transfer", transferId: "t-1", turn: 1, pending: true, suggestions: [] }),
      entry({ kind: "memory_transfer_decision", transferId: "t-1", decision: "failed" }),
    ])
    expect(transfers[0]).toMatchObject({ kind: "memory_transfer", decision: "failed", pending: false })
    expect(hasOpenMemoryPreparationStep(transfers)).toBe(false)
  })
})
