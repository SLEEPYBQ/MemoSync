import type {
  TranscriptEntry,
  AssistantTextEntry,
  InterruptedEntry,
  MemoryPreviewDecisionEntry,
  MemoryProposalsDecisionEntry,
  MemoryTransferDecisionEntry,
  MemoryCheckupDecisionEntry,
  MemoryTraceEntry,
  ToolCallEntry,
  ToolResultEntry,
  AuditItem,
  MemoryInterruptEntry,
  MemoryResolution,
} from "../types"
import type { MemoryGateState } from "./chatState"
import { feedbackFor, correctionKey, verdictNames } from "./memoryFeedback"
export type RecordRow = {
  key: string
  stage: "Evolution" | "Selection" | "Execution" | "Impact"
  turn?: number
  label: string
  ids: string[]
  notes?: { id?: string; text: string }[]
  audit?: MemoryTraceEntry
}
export function memoryRecord(entries: TranscriptEntry[]) {
  const history = feedbackFor(entries)
  const rows: RecordRow[] = []
  const turns = new Map<string, number>()
  const scopes = new Map<string, string>()
  const stopped = new Map<string, string>()
  let turn: number | undefined
  let dispatched = 0
  for (const e of entries) {
    // A recovery skips preparation. Count its prompt even when the host
    // redacts that boundary, without letting late reviews move the cursor.
    if (e.kind === "user_prompt") {
      dispatched++
      continue
    }
    // This discriminated wire subset is also present alongside the legacy UnknownEntry.
    if (
      "turn" in e &&
      typeof e.turn === "number" &&
      ["memory_proposals", "memory_transfer", "memory_checkup", "memory_preview"].includes(e.kind)
    )
      turn = e.turn
    const add = (stage: RecordRow["stage"], label: string, ids: string[] = [], notes?: string[]) =>
      rows.push({
        key: e._id,
        stage,
        turn: stage === "Execution" && dispatched ? dispatched : turn,
        label,
        ids,
        notes: notes?.map((text) => ({ text })),
      })
    if (e.kind === "memory_preview" || e.kind === "memory_preview_update") {
      const p = e as { previewId: string; memories?: { id: string; scope: string }[] }
      for (const m of p.memories ?? []) scopes.set(m.id, m.scope)
      if (e.kind === "memory_preview" && turn !== undefined) turns.set(p.previewId, turn)
    } else if (e.kind === "memory_preview_decision") {
      const d = e as MemoryPreviewDecisionEntry
      const ids = d.selectedIds ?? []
      rows.push({
        stage: "Selection",
        key: e._id,
        turn: turns.get(d.previewId) ?? turn,
        label:
          d.decision === "go_on"
            ? d.selectedIds
              ? `${ids.length} selected`
              : "Confirmed"
            : d.decision === "without_memory"
              ? "Without memory"
              : d.decision,
        ids,
        notes: d.expectedUses
          ?.filter((u) => ids.includes(u.id))
          .map((u) => ({ id: u.id, text: u.expectedUse })),
      })
    } else if (
      e.kind === "memory_proposals_decision" ||
      e.kind === "memory_transfer_decision" ||
      e.kind === "memory_checkup_decision"
    ) {
      const name =
        e.kind === "memory_proposals_decision"
          ? "Candidates"
          : e.kind === "memory_transfer_decision"
            ? "Transfer"
            : "Checkup"
      const decision = (e as { decision: string }).decision
      add(
        "Evolution",
        decision === "empty"
          ? { Candidates: "No candidates", Transfer: "No transfers", Checkup: "Nothing needs attention" }[
              name
            ]
          : `${name} · ${decision}`,
      )
    } else if (e.kind === "assistant_text" || e.kind === "interrupted") {
      if (e.hidden) continue
      const text = e.kind === "assistant_text" ? (e as AssistantTextEntry).text : (e as InterruptedEntry).assistantText
      if (!text) continue
      const ids = [...new Set(Array.from(text.matchAll(/\[(M-\d+)\]/g), (m) => m[1]!))]
      if (ids.length) add("Execution", e.kind === "interrupted" ? "Cited before stop" : "Cited in reply", ids)
    } else if (e.kind === "memory_interrupt") {
      const stop = e as MemoryInterruptEntry
      stopped.set(stop.interruptId, stop.memoryId)
      add("Execution", "Interrupted", [stop.memoryId], stop.quote ? [stop.quote] : [])
    } else if (e.kind === "memory_interrupt_resolution") {
      const r = e as MemoryResolution
      const enforcedId = r.enforced ? stopped.get(r.interruptId) : undefined
      rows.push({
        stage: "Execution",
        key: e._id,
        turn: dispatched || turn,
        label: `Resumed · ${r.selectedIds.length} retained`,
        ids: r.selectedIds,
        notes: [
          ...(r.enforced ? [{ id: enforcedId, text: "Enforced for this run" }] : []),
          ...(r.correction ? [{ text: r.correction }] : []),
        ],
      })
    } else if (e.kind === "memory_trace") {
      const t = e as MemoryTraceEntry
      if (t.status === "pending" && t.turn !== undefined && history.settled.has(t.turn)) continue
      const notes = t.labels.map((x) => ({
        id: x.id,
        text: verdictNames[history.corrections.get(correctionKey(t.turn, x.id))?.label ?? x.label],
      }))
      rows.push({
        key: e._id,
        stage: "Impact",
        turn: t.turn,
        label: t.status && t.status !== "ok" ? `Audit · ${t.status}` : "Memory use audit",
        ids: [],
        notes,
        audit: t,
      })
    }
  }
  return { rows: rows.reverse(), scopes }
}
export type Reopen = { from: "proposals" | "transfer" | "checkup"; stageId: string }
export function reopenTargets(entries: TranscriptEntry[], gates: MemoryGateState) {
  const targets = new Map<string, Reopen>()
  if (!gates.hasOpenGate) return targets
  const seen = new Set<string>()
  const checkup = [...gates.openCheckupsById.values()].some((x) => !x.superseded && !x.waiting)
  const transfer = [...gates.openTransfersById.values()].some((x) => !x.superseded)
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!
    if (["user_prompt", "assistant_text", "tool_call", "result", "interrupted"].includes(e.kind)) break
    if (
      e.kind !== "memory_proposals_decision" &&
      e.kind !== "memory_transfer_decision" &&
      e.kind !== "memory_checkup_decision"
    )
      continue
    const d = e as MemoryProposalsDecisionEntry | MemoryTransferDecisionEntry | MemoryCheckupDecisionEntry
    if (seen.has(d.kind)) continue
    seen.add(d.kind)
    if (!["reviewed", "skipped", "handled"].includes(d.decision)) continue
    if (
      d.kind === "memory_proposals_decision" &&
      !gates.openProposalsById.has(d.proposalsId) &&
      (gates.pendingPreviewId || checkup || transfer)
    )
      targets.set(d._id, { from: "proposals", stageId: d.proposalsId })
    if (
      d.kind === "memory_transfer_decision" &&
      !gates.openTransfersById.has(d.transferId) &&
      (gates.pendingPreviewId || checkup)
    )
      targets.set(d._id, { from: "transfer", stageId: d.transferId })
    if (
      d.kind === "memory_checkup_decision" &&
      !gates.openCheckupsById.has(d.checkupId) &&
      gates.pendingPreviewId
    )
      targets.set(d._id, { from: "checkup", stageId: d.checkupId })
  }
  return targets
}
export function transferReceiptKey(
  hostKey: string,
  chatId: string,
  transferId: string,
  suggestionKey: string,
) {
  return JSON.stringify([hostKey, chatId, transferId, suggestionKey])
}
function printable(value: unknown) {
  if (typeof value === "string") return value
  return JSON.stringify(value, null, 2) ?? ""
}
function normalizeQuote(value: string) {
  return value.replace(/[*_`~#>[\]()]/g, "").replace(/\s+/g, " ").trim().toLowerCase()
}
function turnSliceForTrace(
  entries: TranscriptEntry[],
  traceId: string,
  recordEntries?: TranscriptEntry[],
) {
  const source = recordEntries ?? entries
  const trace =
    source.find((e): e is MemoryTraceEntry => e._id === traceId && e.kind === "memory_trace") ??
    entries.find((e): e is MemoryTraceEntry => e._id === traceId && e.kind === "memory_trace")
  if (trace && typeof trace.turn === "number" && trace.turn >= 1) {
    const prompts = source.filter((e) => e.kind === "user_prompt")
    const targetPrompt = prompts[trace.turn - 1]
    if (!targetPrompt) return null
    const start = entries.findIndex((e) => e._id === targetPrompt._id)
    if (start < 0) return null
    const nextPrompt = entries.findIndex((e, index) => index > start && e.kind === "user_prompt")
    return entries.slice(start + 1, nextPrompt < 0 ? entries.length : nextPrompt)
  }
  const end = entries.findIndex((e) => e._id === traceId)
  if (end < 0) return null
  let start = -1
  for (let i = end - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (entry.kind === "user_prompt" && !("steered" in entry && entry.steered)) {
      start = i
      break
    }
  }
  return entries.slice(start + 1, end)
}
export function findEvidence(
  entries: TranscriptEntry[],
  traceId: string,
  item: AuditItem,
  recordEntries?: TranscriptEntry[],
) {
  const slice = turnSliceForTrace(entries, traceId, recordEntries)
  if (!slice) return
  const quote = item.quote
  const normalizedQuote = quote ? normalizeQuote(quote) : ""
  if (item.toolId) {
    const candidates: Array<{ id: string; text: string; source: string; kind: "call" | "result" }> = []
    for (let i = slice.length - 1; i >= 0; i--) {
      const e = slice[i]!
      if (e.hidden) continue
      if (e.kind === "tool_result") {
        const result = e as ToolResultEntry
        if (result.toolId !== item.toolId) continue
        const text = printable(result.content)
        if (text) {
          candidates.push({
            id: e._id,
            text,
            source: result.isError ? "Tool error" : "Tool result",
            kind: "result",
          })
        }
      } else if (e.kind === "tool_call") {
        const call = e as ToolCallEntry
        if ((call.tool.toolId ?? call._id) !== item.toolId) continue
        const primary = printable(call.tool.input ?? call.tool.rawInput ?? call.tool)
        const full = printable(call.tool)
        const text =
          quote &&
          !primary.includes(quote) &&
          !(normalizedQuote && normalizeQuote(primary).includes(normalizedQuote)) &&
          (full.includes(quote) || (normalizedQuote && normalizeQuote(full).includes(normalizedQuote)))
            ? full
            : primary
        if (text) {
          candidates.push({
            id: e._id,
            text,
            source: call.tool.toolName ? `Tool request · ${call.tool.toolName}` : "Tool request",
            kind: "call",
          })
        }
      }
    }
    if (!candidates.length) return
    if (quote) {
      const exact = candidates.find((candidate) => candidate.text.includes(quote))
      if (exact) return { id: exact.id, text: exact.text, source: exact.source }
      if (normalizedQuote) {
        const normalized = candidates.find((candidate) => normalizeQuote(candidate.text).includes(normalizedQuote))
        if (normalized) return { id: normalized.id, text: normalized.text, source: normalized.source }
      }
      return
    }
    const chosen = candidates.find((candidate) => candidate.kind === "result") ?? candidates[0]!
    return { id: chosen.id, text: chosen.text, source: chosen.source }
  }
  if (quote) {
    let normalizedMatch: { id: string; text: string; source: string } | undefined
    for (let i = slice.length - 1; i >= 0; i--) {
      const e = slice[i]!
      if (e.hidden || e.kind !== "assistant_text") continue
      const text = (e as AssistantTextEntry).text
      if (text.includes(quote)) return { id: e._id, text, source: "Assistant reply" }
      if (!normalizedMatch && normalizedQuote && normalizeQuote(text).includes(normalizedQuote)) {
        normalizedMatch = { id: e._id, text, source: "Assistant reply" }
      }
    }
    return normalizedMatch
  }
}
