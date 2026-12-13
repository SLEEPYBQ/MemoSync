import type {
  AskUserQuestionItem,
  AuditItem,
  MemoryInterruptEntry,
  MemoryResolution,
  MemoryTraceEntry,
  ToolCallEntry,
  ToolResultEntry,
  TraceCorrection,
  TranscriptEntry,
  Verdict,
} from "../types"

export const verdictNames: Record<Verdict, string> = {
  operational: "Applied",
  violated: "Violated",
  not_applicable: "Not applicable",
  injected_without_effect: "No visible effect",
}

export const correctionKey = (turn: number | undefined, id: string) => JSON.stringify([turn, id])

export function feedbackFor(entries: TranscriptEntry[]) {
  const corrections = new Map<string, TraceCorrection>()
  const resolutions = new Map<string, MemoryResolution>()
  const settled = new Set<number>()
  for (const entry of entries) {
    if (entry.kind === "memory_trace_correction") {
      const c = entry as TraceCorrection
      const key = correctionKey(c.turn, c.memoryId)
      if (c.label === null) corrections.delete(key)
      else corrections.set(key, c)
    } else if (entry.kind === "memory_interrupt_resolution") {
      const r = entry as MemoryResolution
      resolutions.set(r.interruptId, r)
    } else if (entry.kind === "memory_trace") {
      const t = entry as MemoryTraceEntry
      if (t.turn !== undefined && t.status !== "pending") settled.add(t.turn)
    }
  }
  return { corrections, resolutions, settled }
}

export type Feedback = ReturnType<typeof feedbackFor>

export function auditFix(item: AuditItem, correction?: TraceCorrection) {
  if (correction || item.label !== "violated" || item.correctionAllowed === false) return undefined
  return item.cause === "not_followed" ? "enforce" : item.cause === "memory_conflict" ? "draft" : undefined
}

export function resumeCommand(
  chatId: string,
  entry: MemoryInterruptEntry,
  text: string,
  removed: string[],
  enforce: boolean,
) {
  const correction = text.trim()
  if (!correction || (enforce && !entry.workingSet.some((w) => w.id === entry.memoryId))) return null
  const selectedIds = [
    ...new Set(
      entry.workingSet
        .map((w) => w.id)
        .filter((id) => (enforce && id === entry.memoryId) || !removed.includes(id)),
    ),
  ]
  return {
    type: "chat.resumeInterrupted" as const,
    chatId,
    interruptId: entry.interruptId,
    correction,
    selectedIds,
    ...(enforce ? { enforce: true } : {}),
  }
}

export function citationQuote(line: string, id: string, offset: number) {
  const token = `[${id}]`
  if (offset < 0 || !line.startsWith(token, offset)) return undefined
  const begin = Math.max(0, offset - 180, line.lastIndexOf("\n", offset) + 1)
  const end = line.indexOf("\n", offset)
  return line.slice(begin, Math.min(begin + 300, end < 0 ? line.length : end)).trim()
}

export function approvalReceipt(call: ToolCallEntry, result?: ToolResultEntry) {
  const question = (call.tool.input as { questions?: AskUserQuestionItem[] } | undefined)?.questions?.[0]
  if (
    question?.header?.trim() !== "Execution approval" ||
    !result ||
    result.isError ||
    result.toolId !== (call.tool.toolId ?? call._id)
  )
    return null
  const answers = (result.content as { answers?: Record<string, unknown> } | null)?.answers
  const choice = answers?.[question.id || question.question]
  return Array.isArray(choice) &&
    choice.length === 1 &&
    question.options?.some((opt) => opt.label === choice[0])
    ? String(choice[0])
    : null
}

export function toolOutcomes(rows: TranscriptEntry[]) {
  const calls = new Map<string, ToolCallEntry>()
  const receipts = new Map<string, string>()
  const results = new Map<string, ToolResultEntry>()
  for (const entry of rows) {
    if (entry.hidden) continue
    if (entry.kind === "user_prompt") calls.clear()
    if (entry.kind === "tool_call") {
      const call = entry as ToolCallEntry
      calls.set(call.tool.toolId ?? call._id, call)
    }
    if (entry.kind === "tool_result") {
      const result = entry as ToolResultEntry
      const call = calls.get(result.toolId)
      if (!call) continue
      calls.delete(result.toolId)
      const receipt = approvalReceipt(call, result)
      if (receipt) receipts.set(call._id, receipt)
      else if (
        !result.toolId.startsWith("approval:") &&
        !["exit_plan_mode", "ask_user_question"].includes(call.tool.toolKind ?? "")
      )
        results.set(call._id, result)
    }
  }
  return { receipts, results }
}
