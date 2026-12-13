// buildMemoryRecord — fold the chat transcript into the sidebar Memory Record:
// per turn, the monitoring column of the paper's 2×N table re-presented along
// time. Six stages mirror the transcript stations one-to-one (Memory
// Candidates / Suggested Transfers / Saved Memory Changes / Injected Memory
// Set / Reported Memory Use / Memory Use Audit); a stage row exists exactly
// when its transcript entry exists, so the record can never claim more than
// the conversation shows. Pure derivation over already-streamed hydrated
// messages — no extra fetching, no model calls of its own.
import type { HydratedTranscriptMessage, MemoryCheckupKind, MemoryProposalsDecisionEntry, MemoryTransferDecisionEntry } from "../../shared/types"

export type AuditVerdict = "operational" | "injected_without_effect" | "violated" | "not_applicable"

export function countAuditVerdicts(labels: ReadonlyArray<{ label: AuditVerdict; userLabel?: AuditVerdict }>) {
  const counts: Record<AuditVerdict, number> = { operational: 0, injected_without_effect: 0, violated: 0, not_applicable: 0 }
  for (const label of labels) counts[label.userLabel ?? label.label] += 1
  return counts
}

export interface RecordCandidatesStage {
  entryId: string
  pending?: boolean
  decision?: MemoryProposalsDecisionEntry["decision"]
  /** Content resolves from the memory store at render time (the transcript
   *  persists candidate ids alone — snapshot content only on old rows). */
  items: Array<{ id: string; content?: string; scope?: string }>
}

export interface RecordTransfersStage {
  entryId: string
  pending?: boolean
  decision?: MemoryTransferDecisionEntry["decision"]
  items: Array<{ sourceId: string; sourceLabel: string; content: string }>
}

export interface RecordCheckupStage {
  entryId: string
  pending?: boolean
  decision?: "handled" | "skipped" | "cancelled" | "expired" | "empty" | "failed"
  failedKinds?: MemoryCheckupKind[]
  items: Array<{ kind: string; memoryId: string; otherMemoryId?: string; reason: string }>
}

export interface RecordInjectedStage {
  entryId: string
  /** Only the ids that actually injected. */
  items: Array<{ id: string; content: string; scope: string }>
}

export interface RecordReportedStage {
  /** memoryId → citation count, insertion-ordered by first mention. */
  counts: Map<string, number>
}

export interface RecordAuditStage {
  entryId: string
  status?: "ok" | "failed" | "discarded" | "pending" | "empty"
  labels: Array<{ id: string; label: AuditVerdict; userLabel?: AuditVerdict; userNote?: string; note?: string; quote?: string; toolId?: string; missing?: string }>
}

export interface MemoryRecordTurn {
  turn: number
  /** The audit pass's one-sentence recap — lands only after the turn settles. */
  summary?: string
  /** The injection gate's outcome, when one was recorded. */
  decision?: "go_on" | "dismiss" | "without_memory" | "expired"
  candidates?: RecordCandidatesStage
  transfers?: RecordTransfersStage
  checkup?: RecordCheckupStage
  injected?: RecordInjectedStage
  reported?: RecordReportedStage
  audit?: RecordAuditStage
  /** Per-memory interrupt (2026-08-19 C3): the user stopped this turn over one memory. */
  interrupted?: { memoryId: string }
}

export interface MemoryRecord {
  /** Ascending by turn; only turns with memory activity appear. */
  turns: MemoryRecordTurn[]
}

const CITATION_RE = /\[(M-\d+)\]/g

export function turnPulse(turn: MemoryRecordTurn): "violated" | "shaped" | "quiet" {
  // A user interrupt IS a human violated verdict (2026-08-19 C3).
  if (turn.interrupted) return "violated"
  let shaped = false
  for (const label of turn.audit?.labels ?? []) {
    if ((label.userLabel ?? label.label) === "violated") return "violated"
    if ((label.userLabel ?? label.label) === "operational") shaped = true
  }
  return shaped ? "shaped" : "quiet"
}

/** Distinct memory ids represented by the injected/audit monitoring rows. */
export function memoryRecordMonitorIds(record: MemoryRecord): string[] {
  const ids = new Set<string>()
  for (const turn of record.turns) {
    for (const item of turn.injected?.items ?? []) ids.add(item.id)
    for (const label of turn.audit?.labels ?? []) ids.add(label.id)
  }
  return [...ids]
}

export function buildMemoryRecord(
  messages: HydratedTranscriptMessage[],
  liveStreamingText: string | null = null,
): MemoryRecord {
  const turnsByNumber = new Map<number, MemoryRecordTurn>()
  // Match AgentCoordinator: each dispatched user_prompt advances the turn.
  // Queued rows are not transcript prompts until dispatched. Memory stages
  // can arrive late and must never change this assistant-text cursor.
  let currentTurn = 0

  const turnOf = (turn: number): MemoryRecordTurn => {
    let t = turnsByNumber.get(turn)
    if (!t) {
      t = { turn }
      turnsByNumber.set(turn, t)
    }
    return t
  }

  const recordReportedCitations = (turnNumber: number, text: string) => {
    for (const match of text.matchAll(CITATION_RE)) {
      const id = match[1]
      if (!id) continue
      const turn = turnOf(turnNumber)
      if (!turn.reported) turn.reported = { counts: new Map() }
      turn.reported.counts.set(id, (turn.reported.counts.get(id) ?? 0) + 1)
    }
  }

  for (const message of messages) {
    if (message.kind === "user_prompt") currentTurn += 1
    // Automatic control hides quiet audits in chat only. Their verdicts must
    // still populate the Memory Record, including pending/empty/error states.
    if (message.hidden && message.kind !== "memory_trace") continue
    switch (message.kind) {
      case "memory_proposals": {
        if (message.turn === undefined) break
        const t = turnOf(message.turn)
        t.candidates = {
          entryId: message.id,
          pending: message.pending,
          decision: message.decision,
          items: message.candidates.map((c) => ({ id: c.id, content: c.content, scope: c.scope })),
        }
        break
      }
      case "memory_transfer": {
        if (message.turn === undefined) break
        const t = turnOf(message.turn)
        t.transfers = {
          entryId: message.id,
          pending: message.pending,
          decision: message.decision,
          items: message.suggestions.map((s) => ({
            sourceId: s.sourceId,
            sourceLabel: s.sourceLabel,
            content: s.content ?? s.sourceContent,
          })),
        }
        break
      }
      case "memory_checkup": {
        if (message.turn === undefined) break
        const t = turnOf(message.turn)
        t.checkup = {
          entryId: message.id,
          pending: message.pending || message.waiting,
          decision: message.decision,
          failedKinds: message.failedKinds,
          items: (message.suggestions ?? []).map((s) => ({
            kind: s.kind,
            memoryId: s.memoryId,
            otherMemoryId: s.otherMemoryId,
            reason: s.reason,
          })),
        }
        break
      }
      case "memory_preview": {
        if (message.turn === undefined) break
        const t = turnOf(message.turn)
        t.decision = message.decision
        // Dismissed / without-memory / expired gates injected nothing; an
        // An explicit selection narrows go_on to the selected subset.
        const selected = message.decisionSelectedIds ? new Set(message.decisionSelectedIds) : null
        const injected = message.decision === "go_on"
          ? message.memories.filter((m) => (selected ? selected.has(m.id) : true))
          : []
        if (message.decision === "go_on") {
          t.injected = {
            entryId: message.id,
            items: injected.map((m) => ({ id: m.id, content: m.content, scope: m.scope })),
          }
        }
        break
      }
      case "assistant_text": {
        if (currentTurn === 0) break
        recordReportedCitations(currentTurn, message.text)
        break
      }
      case "memory_interrupt": {
        if (message.turn === undefined) break
        const t = turnOf(message.turn)
        t.interrupted = { memoryId: message.memoryId }
        break
      }
      case "memory_trace": {
        if (message.turn === undefined) break
        const t = turnOf(message.turn)
        t.summary = message.summary
        t.audit = {
          entryId: message.id,
          status: message.status,
          labels: message.labels
            .filter((l): l is typeof l & { label: AuditVerdict } =>
              l.label === "operational" || l.label === "injected_without_effect" || l.label === "violated" || l.label === "not_applicable")
            .map((l) => ({ id: l.id, label: l.label, userLabel: l.userLabel, userNote: l.userNote, note: l.note, quote: l.quote, toolId: l.toolId, missing: l.missing })),
        }
        break
      }
      default:
        break
    }
  }


  if (currentTurn > 0 && liveStreamingText) {
    recordReportedCitations(currentTurn, liveStreamingText)
  }

  return { turns: [...turnsByNumber.values()].sort((a, b) => a.turn - b.turn) }
}
