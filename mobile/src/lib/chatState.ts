import type {
  ChatActivityStatus,
  ChatSnapshot,
  MemoryCheckupDecisionEntry,
  MemoryCheckupEntry,
  MemoryCheckupResultEntry,
  MemoryCheckupSuggestionSummary,
  MemoryPreparationResetEntry,
  MemoryPreviewDecisionEntry,
  MemoryPreviewEntry,
  MemoryPreviewRelevanceEntry,
  MemoryPreviewUpdateEntry,
  MemoryProposalsDecisionEntry,
  MemoryProposalsEntry,
  MemoryProposalsResultEntry,
  MemoryTransferDecisionEntry,
  MemoryTransferEntry,
  MemoryTransferResultEntry,
  MemoryTransferSuggestionSummary,
  ModelAccessSnapshot,
  ModelOptions,
  QueuedChatMessage,
  ToolCallEntry,
  ToolResultEntry,
  TranscriptEntry,
  UserPromptEntry,
} from "../types"

export function isActiveStatus(status: ChatActivityStatus | undefined): boolean {
  return (
    status === "running" ||
    status === "starting" ||
    status === "previewing_memory" ||
    status === "waiting_for_user"
  )
}

export type ProjectFilter = "all" | "waiting" | "unread"

export function filterProjectSections<
  T extends { status: ChatActivityStatus; unread: boolean },
  S extends { data: T[] },
>(sections: S[], filter: ProjectFilter): S[] {
  if (filter === "all") return sections
  return sections
    .map((section) => ({
      ...section,
      data: section.data.filter((row) =>
        filter === "waiting" ? row.status === "waiting_for_user" : row.unread,
      ),
    }))
    .filter((section) => section.data.length > 0)
}

export const FOLLOWING_TRANSCRIPT = { atEnd: true, interacting: false } as const

export function nextTranscriptPosition(
  current: { atEnd: boolean; interacting: boolean },
  phase: "begin" | "scroll" | "end",
  distanceFromEnd: number,
): { atEnd: boolean; interacting: boolean } {
  if (phase === "begin") return { ...current, interacting: true }
  // Only a gesture changes following intent. A shorter audit or a keyboard
  // resize can also move the viewport to the bottom without the reader asking.
  if (!current.interacting) return current
  return { atEnd: distanceFromEnd <= 32, interacting: phase !== "end" }
}

export function normalizedToolKind(entry: ToolCallEntry): string {
  if (entry.tool.toolKind) return entry.tool.toolKind
  const name = (entry.tool.toolName ?? "").toLowerCase()
  if (name === "askuserquestion") return "ask_user_question"
  if (name === "exitplanmode") return "exit_plan_mode"
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`).replace(/^_/, "")
}

export function isToolResultEntry(entry: TranscriptEntry): entry is ToolResultEntry {
  return entry.kind === "tool_result" && "toolId" in entry
}

// ---------------------------------------------------------------------------
// Composer model & connection selection recovery (Finding 1.3)
// ---------------------------------------------------------------------------

export const mobileEngines = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  devin: "Devin Local",
  omp: "OMP",
} as const
export type MobileEngine = keyof typeof mobileEngines
export function readyEngines(access: ModelAccessSnapshot | null) {
  return (Object.keys(mobileEngines) as MobileEngine[]).filter((id) => access?.engines[id]?.ready === true)
}

export interface ComposerModelSelection {
  provider?: string
  model?: string
  modelOptions?: ModelOptions
}

function hasModelOptions(options: ModelOptions | undefined): boolean {
  if (!options) return false
  return Boolean(
    options.connectionId ||
      options.claude ||
      options.codex ||
      options.pi ||
      (options.opencode && Object.keys(options.opencode).length > 0),
  )
}

export function modelCommandFields(selection: ComposerModelSelection | null): {
  provider?: string
  model?: string
  modelOptions?: ModelOptions
} {
  return {
    ...(selection?.provider ? { provider: selection.provider } : {}),
    ...(selection?.model ? { model: selection.model } : {}),
    ...(selection?.modelOptions ? { modelOptions: selection.modelOptions } : {}),
  }
}

export function commandCatalogModelSelection(snapshot: ChatSnapshot | null): ComposerModelSelection | null {
  const selection = snapshot?.runtime.commandCatalog?.selection
  const provider = snapshot?.runtime.provider ?? null
  if (!selection?.provider) return null
  const model = selection.model?.trim() || undefined
  if (!model && !hasModelOptions(selection.modelOptions)) return null
  if (provider && selection.provider !== provider) return null
  return {
    provider: selection.provider,
    ...(model ? { model } : {}),
    ...(selection.modelOptions ? { modelOptions: selection.modelOptions } : {}),
  }
}

export function latestSystemInitModelSelection(
  entries: TranscriptEntry[],
  provider: string | null,
): ComposerModelSelection | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as TranscriptEntry & { provider?: unknown; model?: unknown }
    if (entry.kind !== "system_init" || typeof entry.model !== "string" || !entry.model.trim()) continue
    if (typeof entry.provider !== "string" || (provider && entry.provider !== provider)) continue
    return { provider: entry.provider, model: entry.model }
  }
  return null
}

function selectionConnectionId(selection: ComposerModelSelection): string | undefined {
  const options = selection.modelOptions
  if (!selection.provider || !options) return undefined
  if (options.connectionId) return options.connectionId
  if (selection.provider === "claude") return options.claude?.connectionId
  if (selection.provider === "codex") return options.codex?.connectionId
  if (selection.provider === "pi") return options.pi?.connectionId
  return undefined
}

function stripDeletedConnectionFromOptions(options: ModelOptions | undefined): ModelOptions | undefined {
  if (!options) return undefined
  const next: ModelOptions = {}
  if (options.claude) {
    const { connectionId: _removed, ...rest } = options.claude
    if (Object.keys(rest).length > 0) next.claude = rest
  }
  if (options.codex) {
    const { connectionId: _removed, ...rest } = options.codex
    if (Object.keys(rest).length > 0) next.codex = rest
  }
  if (options.pi) {
    const { connectionId: _removed, ...rest } = options.pi
    if (Object.keys(rest).length > 0) next.pi = rest
  }
  if (options.opencode && Object.keys(options.opencode).length > 0) {
    next.opencode = options.opencode
  }
  return hasModelOptions(next) ? next : undefined
}

/**
 * Recover a remembered connection/model selection when the host edits or
 * deletes API connections:
 * - If the connection itself was deleted (`!connection`), strip `connectionId`
 *   and clear the connection-scoped `model` so the host uses its current
 *   engine setup instead of failing every send with `"connection-missing"`.
 * - If the connection still exists and its model list changed, pick a valid
 *   model still offered by that same connection.
 */
export function recoverConnectionModelSelection(
  selection: ComposerModelSelection | null,
  modelAccess: ModelAccessSnapshot | null,
): ComposerModelSelection | null {
  if (!selection?.provider || !modelAccess) return selection
  const connectionId = selectionConnectionId(selection)
  if (!connectionId) return selection
  const connection = modelAccess.connections.find((candidate) => candidate.id === connectionId)
  if (!connection) {
    const cleanedOptions = stripDeletedConnectionFromOptions(selection.modelOptions)
    return {
      provider: selection.provider,
      ...(cleanedOptions ? { modelOptions: cleanedOptions } : {}),
    }
  }
  if (!selection.model || connection.models.length === 0) return selection
  if (selection.provider === "pi" && connection.readOnly) return selection
  const requested = selection.model.replace(/\[1m\]$/, "")
  if (connection.models.some((model) => model.id === requested)) return selection
  const engineAccess = modelAccess.engines[selection.provider]?.setup?.access
  const configuredDefault =
    engineAccess?.mode === "connection" && engineAccess.connectionId === connectionId
      ? engineAccess.defaultModel
      : undefined
  const replacement = [configuredDefault, connection.models[0]?.id].find((candidate): candidate is string =>
    Boolean(candidate && connection.models.some((model) => model.id === candidate)),
  )
  return replacement ? { ...selection, model: replacement } : { ...selection, model: undefined }
}

// ---------------------------------------------------------------------------
// Post-approval planMode derivation from transcript (Finding 1.2)
// ---------------------------------------------------------------------------

function parseExitPlanDecision(content: unknown): boolean | null {
  let parsed: unknown = content
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return null
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const record = parsed as { confirmed?: unknown; discarded?: unknown }
  if (record.discarded === true) return false
  if (typeof record.confirmed === "boolean") return record.confirmed
  return null
}

/**
 * Derive whether an `exit_plan_mode` approval (`confirmed: true`) has occurred
 * without a subsequent non-prequeued `user_prompt` consuming it yet.
 *
 * On the host, approving a plan continues implementation in the same turn and
 * leaves `runtime.planMode === true` until the NEXT user turn starts. Reading
 * the persisted `tool_result` directly ensures approvals made on desktop or
 * before a mobile app restart still switch the next mobile prompt out of plan
 * mode.
 */
export function hasUnconsumedPlanApproval(
  entries: TranscriptEntry[],
  preApprovedQueuedIds: readonly string[] = [],
): boolean {
  const exitPlanToolIds = new Set<string>()
  for (const entry of entries) {
    if (entry.kind !== "tool_call") continue
    const toolEntry = entry as ToolCallEntry
    if (normalizedToolKind(toolEntry) === "exit_plan_mode") {
      exitPlanToolIds.add(toolEntry.tool.toolId ?? toolEntry._id)
    }
  }
  if (exitPlanToolIds.size === 0) return false

  let approved = false
  let remainingPreQueued: Set<string> | undefined

  for (const entry of entries) {
    if (isToolResultEntry(entry) && exitPlanToolIds.has(entry.toolId)) {
      const decision = parseExitPlanDecision(entry.content)
      if (decision === true) {
        approved = true
        remainingPreQueued = preApprovedQueuedIds.length ? new Set(preApprovedQueuedIds) : undefined
      } else if (decision === false) {
        approved = false
      }
      continue
    }
    if (approved && entry.kind === "user_prompt" && !entry.hidden) {
      if (remainingPreQueued?.delete(entry._id)) continue
      approved = false
    }
  }

  return approved
}

// ---------------------------------------------------------------------------
// Pending tool & memory-gate state derivation (Findings 2.1, 2.2, 2.3)
// ---------------------------------------------------------------------------

export interface OpenProposalsGate {
  proposalsId: string
  count: number
  candidateIds: string[]
  scanning: boolean
  superseded: boolean
}

export interface OpenTransferGate {
  transferId: string
  count: number
  scanning: boolean
  superseded: boolean
  suggestions: MemoryTransferSuggestionSummary[]
}

export interface OpenCheckupGate {
  checkupId: string
  count: number
  scanning: boolean
  waiting: boolean
  superseded: boolean
  suggestions: MemoryCheckupSuggestionSummary[]
}

export interface MemoryGateState {
  /** Preview id that the wire state proves is actively parked on the host. */
  pendingPreviewId: string | null
  /** Current-turn preview id whose host park was dropped/reopened or is no longer active. */
  supersededPreviewId: string | null
  supersededPreviewReason: "reopened" | "inactive" | null
  previewMemoriesById: Map<string, Array<{ id: string; content: string; scope: string }>>
  previewUpdates: Map<string, MemoryPreviewUpdateEntry>
  previewRelevance: Map<string, MemoryPreviewRelevanceEntry>
  openProposalsById: Map<string, OpenProposalsGate>
  openTransfersById: Map<string, OpenTransferGate>
  openCheckupsById: Map<string, OpenCheckupGate>
  hasOpenGate: boolean
  hasParkedGate: boolean
}

/**
 * Fold append-only memory preparation events (results, updates, decisions, and
 * reopen resets) and inspect only the current turn's pre-boot tail, mirroring
 * `src/client/lib/parseTranscript.ts` and `src/client/app/derived.ts`.
 *
 * Any undecided gate followed by `assistant_text`, `tool_call`, `result`,
 * `interrupted`, or a newer `user_prompt` is an orphaned historical entry and
 * is never treated as live.
 *
 * When host wire state is provided, a memory gate is interactive ONLY when the
 * wire state proves the host is still parked on it:
 * - A `memory_preparation_reset` for a preview drops the host's parked preview
 *   until a matching `memory_preview_update` (revision >= reset.revision) lands.
 * - Step-one gates (proposals / transfer / checkup) only park while the host
 *   holds `runtime.status === "previewing_memory"`.
 * - When `pendingMemoryPreviewId` is provided by the host (authoritative runtime
 *   state), a preview is parked if and only if `pendingMemoryPreviewId` matches
 *   it — keeping live cards active even when `lastTurnOutcome === "failed"`
 *   (`wireStatus === "failed"`) and deactivating orphaned cards immediately
 *   after a host restart (`pendingMemoryPreviewId === null`, `wireStatus === "idle"`).
 * - Against older hosts that omit `pendingMemoryPreviewId` (`undefined`), fall
 *   back to `wireStatus` allowing `"idle"`, `"previewing_memory"`, and `"failed"`
 *   (a current-turn failure always appends a post-preview `result` entry that
 *   stops the backward scan before reaching the preview).
 */
export function deriveMemoryGateState(
  entries: TranscriptEntry[],
  wireStatus?: ChatActivityStatus,
  pendingMemoryPreviewId?: string | null,
): MemoryGateState {
  const previewDecisions = new Map<string, string>()
  const previewMemoriesById = new Map<string, Array<{ id: string; content: string; scope: string }>>()
  const previewUpdates = new Map<string, MemoryPreviewUpdateEntry>()
  const previewRelevance = new Map<string, MemoryPreviewRelevanceEntry>()
  const previewRefreshing = new Set<string>()
  const previewRefreshVersions = new Map<string, number>()
  const proposalsDecisions = new Map<string, string>()
  const proposalsResults = new Map<string, Array<{ id: string }>>()
  const transferDecisions = new Map<string, string>()
  const transferResults = new Map<string, MemoryTransferSuggestionSummary[]>()
  const transferResultsDone = new Set<string>()
  const transferScanning = new Set<string>()
  const checkupDecisions = new Map<string, string>()
  const checkupResults = new Map<string, MemoryCheckupSuggestionSummary[]>()
  const checkupResetStates = new Map<string, "waiting" | "pending">()

  for (const entry of entries) {
    switch (entry.kind) {
      case "memory_preview": {
        const preview = entry as MemoryPreviewEntry
        if (preview.memories) previewMemoriesById.set(preview.previewId, preview.memories)
        previewRefreshing.delete(preview.previewId)
        previewRefreshVersions.set(preview.previewId, 0)
        break
      }
      case "memory_preview_update": {
        const update = entry as MemoryPreviewUpdateEntry
        const currentVersion = previewRefreshVersions.get(update.previewId) ?? 0
        if (update.revision >= currentVersion) {
          previewMemoriesById.set(update.previewId, update.memories)
          previewUpdates.set(update.previewId, update)
          previewRefreshing.delete(update.previewId)
          previewRefreshVersions.set(update.previewId, update.revision)
        }
        break
      }
      case "memory_preview_relevance": {
        const next = entry as MemoryPreviewRelevanceEntry
        if ((next.revision ?? 0) >= (previewRelevance.get(next.previewId)?.revision ?? -1)) previewRelevance.set(next.previewId, next)
        break
      }
      case "memory_preview_decision": {
        const decision = entry as MemoryPreviewDecisionEntry
        previewDecisions.set(decision.previewId, decision.decision)
        previewRefreshing.delete(decision.previewId)
        break
      }
      case "memory_proposals_result": {
        const result = entry as MemoryProposalsResultEntry
        proposalsResults.set(result.proposalsId, result.candidates)
        break
      }
      case "memory_proposals_decision": {
        const decision = entry as MemoryProposalsDecisionEntry
        proposalsDecisions.set(decision.proposalsId, decision.decision)
        break
      }
      case "memory_transfer": {
        const transfer = entry as MemoryTransferEntry
        if (transfer.pending) transferScanning.add(transfer.transferId)
        else transferScanning.delete(transfer.transferId)
        break
      }
      case "memory_transfer_result": {
        const result = entry as MemoryTransferResultEntry
        transferResults.set(result.transferId, result.suggestions)
        // Recomputed transfer passes (e.g. after proposals reopen in memoryBranches
        // mode) re-park an existing transferId without a transfer reset entry.
        transferDecisions.delete(result.transferId)
        if (result.done) {
          transferResultsDone.add(result.transferId)
          transferScanning.delete(result.transferId)
        } else {
          transferResultsDone.delete(result.transferId)
          transferScanning.add(result.transferId)
        }
        break
      }
      case "memory_transfer_decision": {
        const decision = entry as MemoryTransferDecisionEntry
        transferDecisions.set(decision.transferId, decision.decision)
        transferScanning.delete(decision.transferId)
        break
      }
      case "memory_checkup_result": {
        const result = entry as MemoryCheckupResultEntry
        checkupResults.set(result.checkupId, result.suggestions)
        checkupResetStates.delete(result.checkupId)
        break
      }
      case "memory_checkup_decision": {
        const decision = entry as MemoryCheckupDecisionEntry
        checkupDecisions.set(decision.checkupId, decision.decision)
        break
      }
      case "memory_preparation_reset": {
        const reset = entry as MemoryPreparationResetEntry
        if (reset.previewId) {
          previewRefreshing.add(reset.previewId)
          previewRefreshVersions.set(
            reset.previewId,
            Math.max(previewRefreshVersions.get(reset.previewId) ?? 0, reset.revision),
          )
        }
        if (reset.checkupId) {
          checkupResults.delete(reset.checkupId)
          checkupDecisions.delete(reset.checkupId)
          checkupResetStates.set(reset.checkupId, reset.from === "checkup" ? "pending" : "waiting")
        }
        if ((reset.from === "proposals" || reset.openingReviewId) && reset.proposalsId) {
          proposalsDecisions.delete(reset.proposalsId)
        }
        if ((reset.from === "transfer" || reset.openingReviewId) && reset.transferId) {
          transferDecisions.delete(reset.transferId)
          transferScanning.delete(reset.transferId)
        }
        break
      }
    }
  }

  let candidatePreviewId: string | null = null
  const openProposalsById = new Map<string, OpenProposalsGate>()
  const openTransfersById = new Map<string, OpenTransferGate>()
  const openCheckupsById = new Map<string, OpenCheckupGate>()

  const stepOneActiveOnHost = wireStatus === undefined || wireStatus === "previewing_memory"

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (!entry || entry.hidden) continue

    if (
      entry.kind === "assistant_text" ||
      entry.kind === "tool_call" ||
      entry.kind === "result" ||
      entry.kind === "interrupted"
    ) {
      break
    }

    if (entry.kind === "memory_preview") {
      const preview = entry as MemoryPreviewEntry
      if (candidatePreviewId === null && !previewDecisions.has(preview.previewId)) {
        candidatePreviewId = preview.previewId
      }
    } else if (entry.kind === "memory_proposals") {
      const proposals = entry as MemoryProposalsEntry
      if (!proposalsDecisions.has(proposals.proposalsId) && !openProposalsById.has(proposals.proposalsId)) {
        const candidates = proposalsResults.get(proposals.proposalsId) ?? proposals.candidates ?? []
        const rawScanning = Boolean(proposals.pending && !proposalsResults.has(proposals.proposalsId))
        const superseded = !stepOneActiveOnHost
        openProposalsById.set(proposals.proposalsId, {
          proposalsId: proposals.proposalsId,
          count: candidates.length,
          candidateIds: candidates.map(item => item.id),
          scanning: superseded ? false : rawScanning,
          superseded,
        })
      }
    } else if (entry.kind === "memory_transfer") {
      const transfer = entry as MemoryTransferEntry
      if (!transferDecisions.has(transfer.transferId) && !openTransfersById.has(transfer.transferId)) {
        const suggestions = transferResults.get(transfer.transferId) ?? transfer.suggestions ?? []
        const rawScanning =
          transferScanning.has(transfer.transferId) ||
          Boolean(transfer.pending && !transferResultsDone.has(transfer.transferId) && !transferResults.has(transfer.transferId))
        const superseded = !stepOneActiveOnHost
        openTransfersById.set(transfer.transferId, {
          transferId: transfer.transferId,
          count: suggestions.length,
          scanning: superseded ? false : rawScanning,
          superseded,
          suggestions,
        })
      }
    } else if (entry.kind === "memory_checkup") {
      const checkup = entry as MemoryCheckupEntry
      if (!checkupDecisions.has(checkup.checkupId) && !openCheckupsById.has(checkup.checkupId)) {
        const resetState = checkupResetStates.get(checkup.checkupId)
        const suggestions = checkupResults.get(checkup.checkupId) ?? []
        const rawScanning = Boolean(
          resetState === "pending" ||
            (resetState === undefined && checkup.pending && !checkupResults.has(checkup.checkupId)),
        )
        const rawWaiting = resetState === "waiting"
        const superseded = !stepOneActiveOnHost
        openCheckupsById.set(checkup.checkupId, {
          checkupId: checkup.checkupId,
          count: suggestions.length,
          scanning: superseded ? false : rawScanning,
          waiting: superseded ? false : rawWaiting,
          superseded,
          suggestions,
        })
      }
    }

    if (entry.kind === "user_prompt") {
      break
    }
  }

  const hasAnyStepOneGate =
    openProposalsById.size > 0 || openTransfersById.size > 0 || openCheckupsById.size > 0
  const hasLiveStepOneGate =
    [...openProposalsById.values()].some((gate) => !gate.superseded) ||
    [...openTransfersById.values()].some((gate) => !gate.superseded) ||
    [...openCheckupsById.values()].some((gate) => !gate.superseded)

  const previewStatusAllowsPark =
    pendingMemoryPreviewId !== undefined
      ? candidatePreviewId !== null && pendingMemoryPreviewId === candidatePreviewId
      : wireStatus === undefined ||
        wireStatus === "idle" ||
        wireStatus === "previewing_memory" ||
        wireStatus === "failed"

  let pendingPreviewId: string | null = null
  let supersededPreviewId: string | null = null
  let supersededPreviewReason: "reopened" | "inactive" | null = null

  if (candidatePreviewId !== null) {
    const previewReopened = previewRefreshing.has(candidatePreviewId) || hasLiveStepOneGate
    if (!previewReopened && !hasAnyStepOneGate && previewStatusAllowsPark) {
      pendingPreviewId = candidatePreviewId
    } else {
      supersededPreviewId = candidatePreviewId
      supersededPreviewReason = previewReopened ? "reopened" : "inactive"
    }
  }

  const hasOpenGate = pendingPreviewId !== null || hasLiveStepOneGate

  const hasParkedGate =
    pendingPreviewId !== null ||
    [...openProposalsById.values()].some((gate) => !gate.superseded && !gate.scanning) ||
    [...openTransfersById.values()].some((gate) => !gate.superseded && !gate.scanning) ||
    [...openCheckupsById.values()].some((gate) => !gate.superseded && !gate.scanning && !gate.waiting)

  return {
    pendingPreviewId,
    supersededPreviewId,
    supersededPreviewReason,
    previewMemoriesById,
    previewUpdates,
    previewRelevance,
    openProposalsById,
    openTransfersById,
    openCheckupsById,
    hasOpenGate,
    hasParkedGate,
  }
}

export function deriveEffectiveChatStatus(
  wireStatus: ChatActivityStatus | undefined,
  gateState: MemoryGateState,
): ChatActivityStatus | undefined {
  if (isActiveStatus(wireStatus)) {
    if (wireStatus === "previewing_memory" && gateState.hasParkedGate) {
      return "waiting_for_user"
    }
    return wireStatus
  }
  if (gateState.hasOpenGate) {
    return gateState.hasParkedGate ? "waiting_for_user" : "previewing_memory"
  }
  return wireStatus
}

export function findPendingInteractiveToolId(
  entries: TranscriptEntry[],
  runtimeStatus: ChatActivityStatus | undefined,
  pendingToolId?: string | null,
): string | null {
  if (runtimeStatus !== "waiting_for_user" || pendingToolId === null) return null
  const answered = new Set<string>()
  for (const entry of entries) {
    if (isToolResultEntry(entry)) answered.add(entry.toolId)
  }
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (!entry) continue
    if (pendingToolId === undefined && (entry.kind === "user_prompt" || entry.kind === "result" || entry.kind === "interrupted")) {
      return null
    }
    if (entry.hidden || entry.kind !== "tool_call") continue
    const toolEntry = entry as ToolCallEntry
    const kind = normalizedToolKind(toolEntry)
    if (kind !== "ask_user_question" && kind !== "exit_plan_mode") continue
    const toolId = toolEntry.tool.toolId ?? toolEntry._id
    if ((pendingToolId === undefined || toolId === pendingToolId) && !answered.has(toolId)) return toolId
  }
  return null
}

// ---------------------------------------------------------------------------
// Send reconciliation across mid-boot disconnects / ack timeouts (Finding 1.1)
// ---------------------------------------------------------------------------

export interface PreSendBaseline {
  promptIds: ReadonlySet<string>
  queueIds: ReadonlySet<string>
}

export function capturePreSendBaseline(
  entries: TranscriptEntry[],
  queuedMessages: QueuedChatMessage[],
): PreSendBaseline {
  const promptIds = new Set<string>()
  for (const entry of entries) {
    if (entry.kind === "user_prompt") promptIds.add(entry._id)
  }
  const queueIds = new Set<string>()
  for (const item of queuedMessages) {
    queueIds.add(item.id)
  }
  return { promptIds, queueIds }
}

/** True only when the command frame had already left the device and its
 * outcome became uncertain because the socket closed or timed out before ack. */
export function isAmbiguousSendTransportError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : ""
  return (
    message === "Disconnected from the MemoSync host" ||
    message.startsWith("Timed out waiting for the server (")
  )
}

export function wasSendCommittedInSnapshot(
  content: string,
  baseline: PreSendBaseline,
  entries: TranscriptEntry[],
  queuedMessages: QueuedChatMessage[],
  clientRequestId?: string,
  supportsClientRequestId = false,
): boolean {
  if (clientRequestId) {
    for (const entry of entries) {
      if (entry.kind === "user_prompt" && (entry as UserPromptEntry).clientRequestId === clientRequestId) {
        return true
      }
    }
    for (const item of queuedMessages) {
      if (item.clientRequestId === clientRequestId) {
        return true
      }
    }
    if (supportsClientRequestId) return false
  }
  const normalized = content.trim()
  for (const entry of entries) {
    // The host reuses a queued message's id as the transcript prompt id when
    // the queue dispatches it, so a baseline queue row that merely STARTED
    // must not count as delivery of the new send.
    if (entry.kind !== "user_prompt" || baseline.promptIds.has(entry._id) || baseline.queueIds.has(entry._id)) continue
    const prompt = entry as UserPromptEntry
    if (clientRequestId && prompt.clientRequestId) continue
    const text = (prompt.participantContent ?? prompt.content).trim()
    if (text === normalized) return true
  }
  for (const item of queuedMessages) {
    if (baseline.queueIds.has(item.id) || (clientRequestId && item.clientRequestId)) continue
    if (item.content.trim() === normalized) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Idempotency key & draft restoration lifecycle (Fix 1), stale command
// restore guard (Fix 2), and atomic snapshot window helpers (F-5.3)
// ---------------------------------------------------------------------------

export type SendRetryAction = "send" | "queue" | "steer"

export interface PendingRetryKey {
  clientRequestId: string
  /** Exact trimmed content this key was issued for (empty only for oversized hash-only fallback). */
  content: string
  /** Deterministic content digest used when an oversized prompt could not be persisted verbatim. */
  contentHash?: string
  /** Dispatch mode this key was issued for; switching queue <-> steer mints a fresh key. */
  action?: SendRetryAction
}

export interface ColdStartBaselineCursor {
  lastPromptId: string | null
  lastPromptCreatedAt: number | null
  queueIds: string[]
}

export interface InFlightSendState {
  clientRequestId: string
  /** Exact trimmed content sent over the socket (empty only for oversized hash-only fallback). */
  content: string
  contentHash?: string
  action: SendRetryAction
  baseline: ColdStartBaselineCursor
  errorMessage?: string | null
  sentAt: number
}

export interface PendingDequeueRestore {
  queuedMessageId: string
  content: string
  mode: "restore_empty" | "replace"
  /** Exact draft the user agreed to replace, without storing a duplicate of its text. */
  replaceDraftHash?: string
}

interface ParkedDraft {
  content: string
  retry?: Pick<PendingRetryKey, "clientRequestId" | "action">
}

export interface PersistedDraftState {
  draft: string
  pendingRetry: PendingRetryKey | null
  sendError: string | null
  /** Unacked send currently in flight or awaiting cold-start snapshot reconciliation. Kept separate from visible `draft`. */
  inFlightSend?: InFlightSendState | null
  /** Recovered messages or expired commands that could not replace the visible draft. */
  parkedDrafts?: readonly ParkedDraft[]
  /** In-flight or ambiguous-error expired-command dequeue awaiting ack or snapshot reconciliation. */
  pendingDequeueRestore?: PendingDequeueRestore | null
}

export const EMPTY_DRAFT_STATE: PersistedDraftState = {
  draft: "",
  pendingRetry: null,
  sendError: null,
}

export const MAX_SECURE_STORE_DRAFT_BYTES = 1_900
export const MAX_DRAFT_STORAGE_CHUNKS = 8
export const OVERSIZED_UNCOMMITTED_SEND_ERROR =
  "Previous large message did not finish before the app closed and was too large to restore."

export function utf8ByteLength(value: string): number {
  let bytes = 0
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      bytes += 4
      i += 1
    } else bytes += 3
  }
  return bytes
}

/** Split a string into UTF-8 byte-bounded chunks without breaking surrogate pairs. */
export function splitStringByUtf8Bytes(value: string, maxChunkBytes: number): string[] {
  if (!value) return []
  if (maxChunkBytes < 4) throw new Error("maxChunkBytes must be at least 4")
  const chunks: string[] = []
  let start = 0
  let chunkBytes = 0
  for (let i = 0; i < value.length; ) {
    const code = value.charCodeAt(i)
    const isSurrogatePair = code >= 0xd800 && code <= 0xdbff && i + 1 < value.length
    const charUnits = isSurrogatePair ? 2 : 1
    const charBytes = code < 0x80 ? 1 : code < 0x800 ? 2 : isSurrogatePair ? 4 : 3
    if (chunkBytes + charBytes > maxChunkBytes && i > start) {
      chunks.push(value.slice(start, i))
      start = i
      chunkBytes = 0
    }
    chunkBytes += charBytes
    i += charUnits
  }
  if (start < value.length) {
    chunks.push(value.slice(start))
  }
  return chunks
}

/** Fast pure-JS 64-bit FNV-1a digest over trimmed prompt text for oversized fallback matching. */
export function hashDraftContent(content: string): string {
  const normalized = content.trim()
  let h1 = 0x811c9dc5
  let h2 = 0x811c9dc5 ^ 0x9e3779b9
  for (let i = 0; i < normalized.length; i += 1) {
    const c = normalized.charCodeAt(i)
    h1 ^= c & 0xff
    h1 = Math.imul(h1, 0x01000193)
    h1 ^= (c >>> 8) & 0xff
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ((c + i) & 0xff)
    h2 = Math.imul(h2, 0x01000193)
    h2 ^= ((c >>> 8) ^ (i & 0xff))
    h2 = Math.imul(h2, 0x01000193)
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, "0")
  const part2 = (h2 >>> 0).toString(16).padStart(8, "0")
  return `fnv64:${part1}${part2}`
}

/** FNV-1a 64-bit checksum over the exact UTF-8 bytes of a serialized draft. */
export function hashExactString(value: string): string {
  let hi = 0xcbf29ce4
  let lo = 0x84222325
  const addByte = (byte: number) => {
    const low = (lo ^ byte) >>> 0
    const product = low * 0x1b3
    // The FNV prime is 2^40 + 0x1b3; carry the upper bits of the low product.
    hi = (Math.imul(hi, 0x1b3) + (low << 8) + Math.floor(product / 0x100000000)) >>> 0
    lo = product >>> 0
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.codePointAt(i)!
    if (code < 0x80) {
      addByte(code)
    } else if (code < 0x800) {
      addByte(0xc0 | (code >> 6))
      addByte(0x80 | (code & 0x3f))
    } else if (code < 0x10000) {
      addByte(0xe0 | (code >> 12))
      addByte(0x80 | ((code >> 6) & 0x3f))
      addByte(0x80 | (code & 0x3f))
    } else {
      addByte(0xf0 | (code >> 18))
      addByte(0x80 | ((code >> 12) & 0x3f))
      addByte(0x80 | ((code >> 6) & 0x3f))
      addByte(0x80 | (code & 0x3f))
      i += 1
    }
  }
  return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0")
}

function isValidSendRetryAction(value: unknown): value is SendRetryAction {
  return value === "send" || value === "queue" || value === "steer"
}

function isValidDequeueRestoreMode(value: unknown): value is PendingDequeueRestore["mode"] {
  return value === "restore_empty" || value === "replace"
}

function normalizePersistedDraftState(state: PersistedDraftState): PersistedDraftState {
  const normalized: PersistedDraftState = {
    draft: state.draft,
    pendingRetry: state.pendingRetry,
    sendError: state.sendError,
  }
  if (state.inFlightSend) normalized.inFlightSend = state.inFlightSend
  if (state.parkedDrafts?.length) normalized.parkedDrafts = state.parkedDrafts
  if (state.pendingDequeueRestore) normalized.pendingDequeueRestore = state.pendingDequeueRestore
  return normalized
}

export function isDraftStateEmpty(state: PersistedDraftState): boolean {
  return (
    !state.draft &&
    !state.pendingRetry &&
    !state.sendError &&
    !state.inFlightSend &&
    !state.parkedDrafts?.length &&
    !state.pendingDequeueRestore
  )
}

/** Keep edits made during hydration, but recover operations not already owned by the live state. */
export function mergeHydratedDraftState(
  live: PersistedDraftState,
  hydrated: PersistedDraftState,
  options?: { inFlightActive?: boolean; dequeueActive?: boolean },
): PersistedDraftState {
  let merged = live
  if (!live.inFlightSend && !options?.inFlightActive && hydrated.inFlightSend) {
    merged = { ...merged, inFlightSend: hydrated.inFlightSend }
  }
  if (!live.pendingDequeueRestore && !options?.dequeueActive && hydrated.pendingDequeueRestore) {
    if (merged === live) merged = { ...live }
    merged.pendingDequeueRestore = hydrated.pendingDequeueRestore
  }
  if (hydrated.parkedDrafts?.length) {
    if (merged === live) merged = { ...live }
    merged.parkedDrafts = live.parkedDrafts?.length
      ? [...hydrated.parkedDrafts, ...live.parkedDrafts]
      : hydrated.parkedDrafts
  }
  return merged
}

export function captureColdStartBaseline(
  entries: readonly TranscriptEntry[],
  queuedMessages: readonly QueuedChatMessage[],
): ColdStartBaselineCursor {
  let lastPromptId: string | null = null
  let lastPromptCreatedAt: number | null = null
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (entry && entry.kind === "user_prompt") {
      lastPromptId = entry._id
      lastPromptCreatedAt = entry.createdAt
      break
    }
  }
  return {
    lastPromptId,
    lastPromptCreatedAt,
    queueIds: queuedMessages.slice(-24).map((item) => item.id),
  }
}

export function wasInFlightSendCommittedInSnapshot(
  inFlight: InFlightSendState,
  entries: readonly TranscriptEntry[],
  queuedMessages: readonly QueuedChatMessage[],
  hasOlderHistory = false,
  supportsClientRequestId = false,
): boolean {
  for (const entry of entries) {
    if (entry.kind === "user_prompt" && (entry as UserPromptEntry).clientRequestId === inFlight.clientRequestId) {
      return true
    }
  }
  for (const item of queuedMessages) {
    if (item.clientRequestId === inFlight.clientRequestId) {
      return true
    }
  }
  if (supportsClientRequestId) return false

  const targetTrimmed = inFlight.content.trim()
  const targetHash = inFlight.contentHash
  const matchesText = (candidate: string): boolean => {
    const trimmed = candidate.trim()
    if (!trimmed) return false
    if (targetTrimmed) return trimmed === targetTrimmed
    return Boolean(targetHash && hashDraftContent(trimmed) === targetHash)
  }

  const baselineQueueSet = new Set(inFlight.baseline.queueIds)
  let startIndex = 0
  let requireTimestampAfter = false
  if (inFlight.baseline.lastPromptId !== null) {
    const anchorIndex = entries.findIndex(
      (entry) => entry.kind === "user_prompt" && entry._id === inFlight.baseline.lastPromptId,
    )
    if (anchorIndex >= 0) {
      startIndex = anchorIndex + 1
    } else if (hasOlderHistory) {
      // The pre-send prompt fell off the 200-entry tail window; every row in
      // this newer window is strictly after the pre-send cursor.
      startIndex = 0
    } else {
      requireTimestampAfter = true
      startIndex = 0
    }
  }

  for (let index = startIndex; index < entries.length; index += 1) {
    const entry = entries[index]
    if (!entry || entry.kind !== "user_prompt") continue
    if (baselineQueueSet.has(entry._id)) continue
    if (
      requireTimestampAfter &&
      inFlight.baseline.lastPromptCreatedAt !== null &&
      entry.createdAt <= inFlight.baseline.lastPromptCreatedAt
    ) {
      continue
    }
    const prompt = entry as UserPromptEntry
    if (!prompt.clientRequestId && matchesText(prompt.participantContent ?? prompt.content)) return true
  }

  for (const item of queuedMessages) {
    if (baselineQueueSet.has(item.id) || item.clientRequestId) continue
    if (matchesText(item.content)) return true
  }

  return false
}

let csprngUuidGenerator: (() => string) | null = null

/** Register a native CSPRNG UUIDv4 provider (e.g. `expo-crypto`'s `randomUUID`
 * on Hermes, where `globalThis.crypto` is absent). */
export function registerClientRequestIdGenerator(generator: (() => string) | null): void {
  csprngUuidGenerator = generator
}

export function createClientRequestId(): string {
  if (csprngUuidGenerator) {
    return csprngUuidGenerator()
  }
  const cryptoObj = (globalThis as {
    crypto?: { randomUUID?: () => string; getRandomValues?: (array: Uint8Array) => Uint8Array }
  }).crypto
  if (typeof cryptoObj?.randomUUID === "function") {
    return cryptoObj.randomUUID()
  }
  if (typeof cryptoObj?.getRandomValues === "function") {
    const bytes = cryptoObj.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6]! & 0x0f) | 0x40
    bytes[8] = (bytes[8]! & 0x3f) | 0x80
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === "x" ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

/** Reuse the stored idempotency key ONLY for pure retries of identical trimmed
 * content and compatible follow-up mode (switching queue <-> steer mints a fresh key). */
export function resolveSendClientRequestId(
  content: string,
  pendingRetry: PendingRetryKey | null,
  optionsOrGenerateId?:
    | (() => string)
    | { action?: SendRetryAction; generateId?: () => string },
): string {
  const generateId =
    typeof optionsOrGenerateId === "function"
      ? optionsOrGenerateId
      : optionsOrGenerateId?.generateId ?? createClientRequestId
  const action = typeof optionsOrGenerateId === "function" ? undefined : optionsOrGenerateId?.action
  const trimmed = content.trim()
  if (pendingRetry && pendingRetry.clientRequestId.trim()) {
    const contentMatches = pendingRetry.content
      ? pendingRetry.content === trimmed
      : Boolean(pendingRetry.contentHash && trimmed && hashDraftContent(trimmed) === pendingRetry.contentHash)
    const actionConflicts =
      (action === "queue" && pendingRetry.action === "steer") ||
      (action === "steer" && pendingRetry.action === "queue")
    const actionMatches =
      action === undefined ||
      pendingRetry.action === undefined ||
      !actionConflicts
    if (contentMatches && actionMatches) {
      return pendingRetry.clientRequestId
    }
  }
  return generateId()
}

/** Editing the draft text away from the unacked content clears the retry key
 * so modified content always sends under a fresh idempotency key. */
export function applyDraftEdit(
  state: PersistedDraftState,
  nextDraft: string,
): PersistedDraftState {
  const trimmed = nextDraft.trim()
  const keepRetry = Boolean(
    state.pendingRetry &&
      (state.pendingRetry.content
        ? trimmed === state.pendingRetry.content
        : Boolean(state.pendingRetry.contentHash && trimmed && hashDraftContent(trimmed) === state.pendingRetry.contentHash)),
  )
  return normalizePersistedDraftState({
    ...state,
    draft: nextDraft,
    pendingRetry: keepRetry ? state.pendingRetry : null,
    sendError: null,
  })
}

/** Record an in-flight unacked send separately from the visible composer draft. */
export function applyStartInFlightSend(
  state: PersistedDraftState,
  inFlightSend: InFlightSendState,
): PersistedDraftState {
  return normalizePersistedDraftState({
    ...state,
    draft: "",
    pendingRetry: null,
    sendError: null,
    inFlightSend,
  })
}

/** Remove an in-flight send record without touching any newer visible draft. */
export function clearInFlightSendState(
  state: PersistedDraftState,
  clientRequestId?: string,
): PersistedDraftState {
  if (!state.inFlightSend) return state
  if (clientRequestId && state.inFlightSend.clientRequestId !== clientRequestId) return state
  return normalizePersistedDraftState({
    ...state,
    inFlightSend: null,
  })
}

/** Keep uncertain sends separate from newer edits so a late commit can remove
 * only the original, and any retry keeps its original ID. Also never turn a
 * newer draft into slash-command arguments. */
export function applyFailedSendRestore(
  state: PersistedDraftState,
  failedContent: string,
  errorMessage: string,
  clientRequestId?: string,
  action?: SendRetryAction,
  delivery?: "uncertain",
): PersistedDraftState {
  const trimmed = failedContent.trim()
  const retry = clientRequestId && trimmed
    ? { clientRequestId, ...(action ? { action } : {}) }
    : undefined
  if (!state.draft.trim()) {
    return normalizePersistedDraftState({
      ...state,
      draft: failedContent,
      pendingRetry: retry ? { ...retry, content: trimmed } : null,
      sendError: errorMessage,
    })
  }
  if (delivery === "uncertain" || failedContent.trimStart().startsWith("/")) {
    return parkRestoredDraft({ ...state, sendError: errorMessage }, failedContent, retry)
  }
  return normalizePersistedDraftState({
    ...state,
    draft: `${failedContent}\n\n${state.draft}`,
    pendingRetry: null,
    sendError: errorMessage,
  })
}

/** Reconcile a rehydrated `inFlightSend` against the first received ChatSnapshot
 * on cold start so committed sends never resurrect phantom drafts or armed dedup keys. */
export function reconcileColdStartInFlightSend(
  state: PersistedDraftState,
  entries: readonly TranscriptEntry[],
  queuedMessages: readonly QueuedChatMessage[],
  hasOlderHistory = false,
  supportsClientRequestId = false,
): { state: PersistedDraftState; reconciled: boolean; committed: boolean } {
  const inFlight = state.inFlightSend
  if (!inFlight) return { state, reconciled: false, committed: false }
  const committed = wasInFlightSendCommittedInSnapshot(inFlight, entries, queuedMessages, hasOlderHistory, supportsClientRequestId)
  // Absence from a partial window is not a negative receipt. Use the pre-send
  // prompt rather than comparing clocks across the phone and host.
  const anchor = inFlight.baseline.lastPromptId
  if (!committed && hasOlderHistory && (!anchor || !entries.some(entry => entry._id === anchor))) {
    return { state, reconciled: false, committed: false }
  }
  const withoutInFlight = clearInFlightSendState(state, inFlight.clientRequestId)
  if (committed) {
    const clearStaleRetry = withoutInFlight.pendingRetry?.clientRequestId === inFlight.clientRequestId
    const next = normalizePersistedDraftState({
      ...withoutInFlight,
      pendingRetry: clearStaleRetry ? null : withoutInFlight.pendingRetry,
      sendError: clearStaleRetry ? null : withoutInFlight.sendError,
    })
    return { state: next, reconciled: true, committed: true }
  }
  if (inFlight.content.trim()) {
    const errorMessage =
      inFlight.errorMessage ?? "Previous send did not finish before the app closed. Tap send to retry."
    return {
      state: applyFailedSendRestore(
        withoutInFlight,
        inFlight.content,
        errorMessage,
        inFlight.clientRequestId,
        inFlight.action,
        "uncertain",
      ),
      reconciled: true,
      committed: false,
    }
  }
  // Oversized hash-only fallback (exceeded multi-chunk storage cap): preserve
  // the retry key + contentHash if the composer is empty so pasting the exact
  // same prompt still deduplicates, and surface truthful non-actionable copy.
  const next = normalizePersistedDraftState({
    ...withoutInFlight,
    pendingRetry:
      !withoutInFlight.draft.trim() && inFlight.contentHash
        ? {
            clientRequestId: inFlight.clientRequestId,
            content: "",
            contentHash: inFlight.contentHash,
            action: inFlight.action,
          }
        : withoutInFlight.pendingRetry,
    sendError: OVERSIZED_UNCOMMITTED_SEND_ERROR,
  })
  return { state: next, reconciled: true, committed: false }
}

/** Clear restored draft or parked command retries that the host has already
 * committed, even if it rewrote the content before dispatch. */
export function reconcilePendingRetryAgainstSnapshot(
  state: PersistedDraftState,
  entries: readonly TranscriptEntry[],
  queuedMessages: readonly QueuedChatMessage[] = [],
): PersistedDraftState {
  const retry = state.pendingRetry
  const isCommitted = (id: string) =>
    entries.some((entry) =>
      entry.kind === "user_prompt" && (entry as UserPromptEntry).clientRequestId === id
    ) || queuedMessages.some((item) => item.clientRequestId === id)
  let next = state
  if (retry && isCommitted(retry.clientRequestId)) {
    const trimmed = state.draft.trim()
    const draftUnedited = !trimmed || (retry.content
      ? trimmed === retry.content
      : Boolean(retry.contentHash && hashDraftContent(trimmed) === retry.contentHash))
    next = normalizePersistedDraftState({
      ...state,
      draft: draftUnedited ? "" : state.draft,
      pendingRetry: null,
      sendError: draftUnedited && !state.parkedDrafts?.length ? null : state.sendError,
    })
  }
  if (state.parkedDrafts) {
    let remaining: ParkedDraft[] | undefined
    for (let index = 0; index < state.parkedDrafts.length; index += 1) {
      const parked = state.parkedDrafts[index]!
      if (parked.retry && isCommitted(parked.retry.clientRequestId)) {
        remaining ??= state.parkedDrafts.slice(0, index)
      } else {
        remaining?.push(parked)
      }
    }
    if (remaining) {
      next = normalizePersistedDraftState({
        ...next,
        parkedDrafts: remaining,
        sendError: next.pendingRetry || remaining.length ? next.sendError : null,
      })
    }
  }
  return next
}

export function parkRestoredDraft(
  state: PersistedDraftState,
  content: string,
  retry?: ParkedDraft["retry"],
): PersistedDraftState {
  const parked: ParkedDraft = { content, ...(retry ? { retry } : {}) }
  return { ...state, parkedDrafts: [...(state.parkedDrafts ?? []), parked] }
}

/** Apply a decision to the item the user saw, not the next item in the list if
 * a snapshot removed that original item while the button was being tapped. */
export function resolveParkedDraft(
  state: PersistedDraftState,
  parked: ParkedDraft,
  decision: "replace" | "discard",
): PersistedDraftState {
  if (state.parkedDrafts?.[0] !== parked) return state
  const remaining = state.parkedDrafts.slice(1)
  return normalizePersistedDraftState({
    ...state,
    parkedDrafts: remaining,
    ...(decision === "replace" ? {
      draft: parked.content,
      pendingRetry: parked.retry ? { ...parked.retry, content: parked.content.trim() } : null,
      sendError: null,
    } : {}),
  })
}

export function applyStartPendingDequeueRestore(
  state: PersistedDraftState,
  pending: PendingDequeueRestore,
): PersistedDraftState {
  return normalizePersistedDraftState({
    ...state,
    pendingDequeueRestore: pending,
  })
}

export function clearPendingDequeueRestore(
  state: PersistedDraftState,
  queuedMessageId?: string,
): PersistedDraftState {
  if (!state.pendingDequeueRestore) return state
  if (queuedMessageId && state.pendingDequeueRestore.queuedMessageId !== queuedMessageId) return state
  return normalizePersistedDraftState({
    ...state,
    pendingDequeueRestore: null,
  })
}

/** Finalize an expired slash-command restore after `message.dequeue` succeeded
 * or a post-reconnect ChatSnapshot proved the host already removed the row. */
export function completePendingDequeueRestore(
  state: PersistedDraftState,
  queuedMessageId: string,
): PersistedDraftState {
  const pending = state.pendingDequeueRestore
  if (!pending || pending.queuedMessageId !== queuedMessageId) return state
  const withoutPending = clearPendingDequeueRestore(state, queuedMessageId)
  const approvedDraftUnchanged = pending.mode === "replace" && pending.replaceDraftHash !== undefined &&
    pending.replaceDraftHash === hashExactString(state.draft)
  if (approvedDraftUnchanged || !state.draft.trim()) {
    return { ...withoutPending, draft: pending.content, pendingRetry: null, sendError: null }
  }
  return parkRestoredDraft(withoutPending, pending.content)
}

/** Reconcile a persisted `pendingDequeueRestore` after an ambiguous disconnect /
 * unmount / cold restart against the next authoritative `ChatSnapshot.queuedMessages`. */
export function reconcilePendingDequeueRestoreAgainstSnapshot(
  state: PersistedDraftState,
  queuedMessages: readonly QueuedChatMessage[],
): { state: PersistedDraftState; reconciled: boolean; restored: boolean } {
  const pending = state.pendingDequeueRestore
  if (!pending) return { state, reconciled: false, restored: false }
  const stillQueued = queuedMessages.some((item) => item.id === pending.queuedMessageId)
  if (!stillQueued) {
    return {
      state: completePendingDequeueRestore(state, pending.queuedMessageId),
      reconciled: true,
      restored: true,
    }
  }
  // Host still holds the expired command row — clear pending restore state so
  // the user can tap Restore again without a later Dismiss restoring stale text.
  return {
    state: clearPendingDequeueRestore(state, pending.queuedMessageId),
    reconciled: true,
    restored: false,
  }
}

interface SerializedInFlightV2 {
  id: string
  c?: string
  ch?: string
  a: SendRetryAction
  lp: string | null
  lt: number | null
  q: string[]
  e?: string
  t: number
}

interface SerializedDequeueRestoreV2 {
  id: string
  c: string
  m: PendingDequeueRestore["mode"]
  h?: string
}

interface SerializedDraftV2 {
  v: 2
  d?: string
  r?: string
  rh?: string
  ra?: SendRetryAction
  e?: string
  f?: SerializedInFlightV2
  pd?: readonly ParkedDraft[]
  // Legacy v2 single parked command, read-only migration.
  p?: string
  pr?: string
  pa?: SendRetryAction
  dr?: SerializedDequeueRestoreV2
}

/** An oversized send can use a digest, but that must never omit the current
 * composer, a restored command, or any parked text. */
export function serializePersistedDraftState(
  state: PersistedDraftState,
  format: "full" | "compact" = "full",
): string | null {
  const hashSend = format === "compact"
  const payload: SerializedDraftV2 = { v: 2 }

  if (state.draft) payload.d = state.draft

  if (state.pendingRetry && state.pendingRetry.clientRequestId.trim()) {
    const trimmedDraft = state.draft.trim()
    const matchesVerbatim = Boolean(state.pendingRetry.content && trimmedDraft === state.pendingRetry.content)
    const hasHash = Boolean(state.pendingRetry.contentHash || state.pendingRetry.content)
    if (matchesVerbatim) {
      payload.r = state.pendingRetry.clientRequestId.trim()
      if (state.pendingRetry.action) payload.ra = state.pendingRetry.action
    } else if (hasHash) {
      // A retry for text other than the saved draft must not be attached to that draft.
      payload.r = state.pendingRetry.clientRequestId.trim()
      payload.rh = state.pendingRetry.contentHash ?? hashDraftContent(state.pendingRetry.content)
      if (state.pendingRetry.action) payload.ra = state.pendingRetry.action
    }
  }

  if (state.inFlightSend && state.inFlightSend.clientRequestId.trim()) {
    const f = state.inFlightSend
    const trimmed = f.content.trim()
    const compact: SerializedInFlightV2 = {
      id: f.clientRequestId.trim(),
      a: f.action,
      lp: f.baseline.lastPromptId,
      lt: f.baseline.lastPromptCreatedAt,
      q: f.baseline.queueIds.slice(-24),
      t: f.sentAt,
    }
    if (!hashSend && trimmed) {
      compact.c = trimmed
    } else {
      const digest = f.contentHash ?? (trimmed ? hashDraftContent(trimmed) : "")
      if (digest) compact.ch = digest
    }
    if (f.errorMessage && f.errorMessage.trim()) {
      compact.e = f.errorMessage.trim()
    }
    payload.f = compact
  }

  if (state.parkedDrafts?.length) payload.pd = state.parkedDrafts

  if (
    state.pendingDequeueRestore &&
    state.pendingDequeueRestore.queuedMessageId.trim() &&
    state.pendingDequeueRestore.content.trim()
  ) {
    payload.dr = {
      id: state.pendingDequeueRestore.queuedMessageId.trim(),
      c: state.pendingDequeueRestore.content,
      m: state.pendingDequeueRestore.mode,
      ...(state.pendingDequeueRestore.replaceDraftHash ? { h: state.pendingDequeueRestore.replaceDraftHash } : {}),
    }
  }

  if (state.sendError?.trim()) payload.e = state.sendError.trim()
  if (!payload.d && !payload.r && !payload.e && !payload.f && !payload.pd && !payload.dr) return null
  return JSON.stringify(payload)
}

export function parsePersistedDraftState(raw: string | null | undefined): PersistedDraftState | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null

    if (parsed.v === 2) {
      const v2 = parsed as Partial<SerializedDraftV2>
      const draft = typeof v2.d === "string" ? v2.d : ""
      const retryId = typeof v2.r === "string" && v2.r.trim() ? v2.r.trim() : null
      const retryHash = typeof v2.rh === "string" && v2.rh.trim() ? v2.rh.trim() : null
      const retryAction = isValidSendRetryAction(v2.ra) ? v2.ra : undefined
      let pendingRetry: PendingRetryKey | null = null
      if (retryId) {
        if (draft.trim() && !retryHash) {
          pendingRetry = {
            clientRequestId: retryId,
            content: draft.trim(),
            ...(retryAction ? { action: retryAction } : {}),
          }
        } else if (retryHash) {
          pendingRetry = {
            clientRequestId: retryId,
            content: "",
            contentHash: retryHash,
            ...(retryAction ? { action: retryAction } : {}),
          }
        }
      }
      const sendError = typeof v2.e === "string" && v2.e.trim() ? v2.e : null
      let inFlightSend: InFlightSendState | null = null
      if (v2.f && typeof v2.f === "object" && !Array.isArray(v2.f)) {
        const f = v2.f as Partial<SerializedInFlightV2>
        const id = typeof f.id === "string" && f.id.trim() ? f.id.trim() : null
        const c = typeof f.c === "string" ? f.c.trim() : ""
        const ch = typeof f.ch === "string" && f.ch.trim() ? f.ch.trim() : undefined
        if (id && (c || ch)) {
          inFlightSend = {
            clientRequestId: id,
            content: c,
            ...(ch ? { contentHash: ch } : {}),
            action: isValidSendRetryAction(f.a) ? f.a : "send",
            baseline: {
              lastPromptId: typeof f.lp === "string" ? f.lp : null,
              lastPromptCreatedAt: typeof f.lt === "number" && Number.isFinite(f.lt) ? f.lt : null,
              queueIds: Array.isArray(f.q) ? f.q.filter((item): item is string => typeof item === "string") : [],
            },
            ...(typeof f.e === "string" && f.e.trim() ? { errorMessage: f.e.trim() } : {}),
            sentAt: typeof f.t === "number" && Number.isFinite(f.t) ? f.t : 0,
          }
        }
      }
      const parkedDrafts: ParkedDraft[] = []
      if (Array.isArray(v2.pd)) {
        for (const item of v2.pd) {
          if (!item || typeof item.content !== "string" || !item.content.trim()) continue
          const clientRequestId = typeof item.retry?.clientRequestId === "string" ? item.retry.clientRequestId.trim() : ""
          const action = isValidSendRetryAction(item.retry?.action) ? item.retry.action : undefined
          parkedDrafts.push({
            content: item.content,
            ...(clientRequestId ? { retry: { clientRequestId, ...(action ? { action } : {}) } } : {}),
          })
        }
      } else if (typeof v2.p === "string" && v2.p.trim()) {
        const clientRequestId = typeof v2.pr === "string" ? v2.pr.trim() : ""
        const action = isValidSendRetryAction(v2.pa) ? v2.pa : undefined
        parkedDrafts.push({
          content: v2.p,
          ...(clientRequestId ? { retry: { clientRequestId, ...(action ? { action } : {}) } } : {}),
        })
      }
      let pendingDequeueRestore: PendingDequeueRestore | null = null
      if (v2.dr && typeof v2.dr === "object" && !Array.isArray(v2.dr)) {
        const dr = v2.dr as Partial<SerializedDequeueRestoreV2>
        if (
          typeof dr.id === "string" &&
          dr.id.trim() &&
          typeof dr.c === "string" &&
          dr.c.trim() &&
          isValidDequeueRestoreMode(dr.m)
        ) {
          pendingDequeueRestore = {
            queuedMessageId: dr.id.trim(),
            content: dr.c,
            mode: dr.m,
            ...(typeof dr.h === "string" && dr.h ? { replaceDraftHash: dr.h } : {}),
          }
        }
      }
      const state = normalizePersistedDraftState({
        draft,
        pendingRetry,
        sendError,
        inFlightSend,
        parkedDrafts,
        pendingDequeueRestore,
      })
      return isDraftStateEmpty(state) ? null : state
    }

    // Backwards-compatible parser for legacy v1 entries.
    const legacy = parsed as Partial<PersistedDraftState>
    const draft = typeof legacy.draft === "string" ? legacy.draft : ""
    const retryCandidate = legacy.pendingRetry
    const pendingRetry =
      retryCandidate &&
      typeof retryCandidate === "object" &&
      typeof retryCandidate.clientRequestId === "string" &&
      retryCandidate.clientRequestId.trim().length > 0 &&
      typeof retryCandidate.content === "string" &&
      retryCandidate.content.trim().length > 0 &&
      draft.trim() === retryCandidate.content.trim()
        ? {
            clientRequestId: retryCandidate.clientRequestId.trim(),
            content: retryCandidate.content.trim(),
            ...(isValidSendRetryAction(retryCandidate.action) ? { action: retryCandidate.action } : {}),
          }
        : null
    const sendError = typeof legacy.sendError === "string" && legacy.sendError.trim() ? legacy.sendError : null
    if (!draft && !pendingRetry && !sendError) return null
    return { draft, pendingRetry, sendError }
  } catch {
    return null
  }
}

export function isStaleNativeCommandRestore(message: QueuedChatMessage): boolean {
  return message.rejection === "stale_native_command" && message.content.trim().length > 0
}

export function shouldConfirmStaleCommandRestore(
  message: QueuedChatMessage,
  currentDraft: string,
): boolean {
  return isStaleNativeCommandRestore(message) && currentDraft.trim().length > 0
}

/** Append live entries without dropping rows that fall out of the host's
 * 200-message sliding subscription window. Existing rows are replaced so hidden
 * corrections/redactions still propagate. */
export function mergeTranscriptEntries(
  first: readonly TranscriptEntry[],
  second: readonly TranscriptEntry[],
): TranscriptEntry[] {
  const merged = [...first]
  const positions = new Map(merged.map((entry, index) => [entry._id, index]))
  for (const entry of second) {
    const existing = positions.get(entry._id)
    if (existing == null) {
      positions.set(entry._id, merged.length)
      merged.push(entry)
    } else {
      merged[existing] = entry
    }
  }
  return merged
}

/** True when a live ChatSnapshot can update transcript + runtime status
 * synchronously in a single atomic render without awaiting `chat.loadHistory`. */
export function canApplySnapshotSynchronously(
  knownEntries: readonly TranscriptEntry[],
  incomingMessages: readonly TranscriptEntry[],
  hasPendingBackfill: boolean,
): boolean {
  if (hasPendingBackfill) return false
  if (knownEntries.length === 0 || incomingMessages.length === 0) return true
  const anchorId = knownEntries[knownEntries.length - 1]?._id
  if (!anchorId) return true
  return incomingMessages.some((entry) => entry._id === anchorId)
}
