import type { UiTextReference } from "../../../shared/ui-copy"
import { translateUiText, translateServerUiText } from "../../i18n/uiText"
import { t, useI18n } from "../../i18n"
import { MEMORY_CARD } from "../memory/MemorySurface"
import { MemoryBadge } from "../memory/MemoryBadge"
// Independent pre-turn component: Working Memory for This Turn (redesign
// 2026-08-07 §3). It follows the proposed-changes component, but is not a
// third step inside it: the paper treats these as two different shared objects.
// user's model has exactly ONE concept: selected = injected, unselected = not
// injected. The injected list seeds from the model's suggestions (with a
// one-line why each) and grows by clicking items in the collapsed pool;
// removing a row un-injects it. Under the hood the full pool still rides the
// context for cache friendliness and unselected items get a "this turn,
// ignore" instruction — the user's model is true at the behavior level, and
// the audit charges violations against THIS list. None of that machinery is
// explained here.
import { Fragment, useEffect, useMemo, useRef, useState } from "react"
import { useParams } from "react-router-dom"
import { CachedMarkdown } from "./CachedMarkdown"
import { ArrowUp, ChevronRight, FileWarning, LibraryBig, Loader2, Plus, Users, X } from "lucide-react"
import { MemoSyncIcon } from "../MemoSyncIcon"
import type { ExpectedMemoryUse, HydratedTranscriptMessage, MemoryPreviewDecision } from "../../../shared/types"
import { memoriesApi, recordUiMonitor, recordWorkingMemorySelection } from "../../lib/memoriesApi"
import { linkifyMemoryCitations } from "../../lib/memoryCitations"
import { previewGateKeyAction } from "../../lib/previewGateKeys"
import { fileDriftSummary } from "../../lib/memoryFileDrift"
import { PREVIEW_GATE_PENDING_ATTRIBUTE } from "../../app/chatFocusPolicy"
import { dispatchPreviewDemoDecision, useTranscriptRenderOptions } from "./render-context"
import { cn } from "../../lib/utils"
import { RiseIn } from "../ui/motion-primitives"
import { Button } from "../ui/button"
import { ExpandableRow, MemoryCitationChip } from "./shared"
import { AnimatedShinyText } from "../ui/animated-shiny-text"
import { MemoryReviewSkeleton } from "./MemoryReviewSkeleton"
import { ArchiveIconButton, ArchivedInline, useArchiveMemory } from "../memory/archiveMemory"
import { useMemoryStore } from "../../stores/memoryStore"
import type { MemoryItem } from "../../lib/memoriesApi"

type MemoryPreviewHydratedMessage = Extract<HydratedTranscriptMessage, { kind: "memory_preview" }>

interface Props {
  message: MemoryPreviewHydratedMessage
  onRespond: (
    previewId: string,
    decision: MemoryPreviewDecision,
    memoryIds?: string[],
    expectedUses?: ExpectedMemoryUse[],
  ) => void | Promise<void>
  /**
   * An undecided preview that newer turn entries have passed by (e.g. the
   * server restarted while parked) — show it, but don't offer dead buttons.
   */
  stale?: boolean
}

/** Why an item sits on the injected list — the three sources stay visibly distinct. */
type InjectSource = "suggested" | "attention" | "manual" | "standing"

const SOURCE_LABELS: Record<InjectSource, string | null> = {
  get suggested() { return t("memory:suggested") },
  get attention() { return t("memory:enforced") },
  get manual() { return t("memory:youAdded") },
  // Compat default when no suggestion pass exists on this turn — everything
  // rides, and a label would just be noise on every row.
  standing: null,
}

const REVISE_STATUS_WORDS = () => [t("memory:thinking"), t("memory:readingThePool"), t("memory:revisingTheSet")]

const DEFAULT_EXPECTED_USE = "Apply this memory while completing the task."

/**
 * Reconcile incoming server expected-use guidance against locally planned or
 * revised rows. Stale re-renders carrying an already-seen server value never
 * clobber local work, while a genuinely newer server value (e.g. a revision
 * broadcast from another screen) supersedes local tokens and clears pending
 * planning/failure state for that row.
 */
export function reconcileServerExpectedUses(input: {
  uses: ExpectedMemoryUse[]
  allowedIds: Pick<ReadonlySet<string>, "has">
  authoritativeDecision: boolean
  lastServerUses: Map<string, string>
  planTokens: Map<string, number>
}): { toApply: Array<{ id: string; text: string }>; supersededPlans: Set<string> } {
  const toApply: Array<{ id: string; text: string }> = []
  const supersededPlans = new Set<string>()
  for (const use of input.uses) {
    const trimmed = use.expectedUse.trim()
    if (!input.allowedIds.has(use.id) || !trimmed) continue
    if (input.authoritativeDecision) {
      toApply.push({ id: use.id, text: trimmed })
      continue
    }
    const serverChanged = input.lastServerUses.get(use.id) !== trimmed
    input.lastServerUses.set(use.id, trimmed)
    if (!serverChanged && input.planTokens.has(use.id)) continue
    toApply.push({ id: use.id, text: trimmed })
    if (serverChanged && input.planTokens.has(use.id)) {
      input.planTokens.set(use.id, -1)
      supersededPlans.add(use.id)
    }
  }
  return { toApply, supersededPlans }
}

export function AutomaticMemoryReceipt({ message }: { message: MemoryPreviewHydratedMessage }) {
  useI18n()
  const ids = message.decisionSelectedIds ?? []
  const memories = new Map(message.memories.map(item => [item.id, item]))
  const uses = new Map((message.decisionExpectedUses ?? []).map(item => [item.id, item.expectedUse]))
  return <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
    <div className="min-w-0">
      <ExpandableRow expandedContent={<div className="mt-2 space-y-1.5">
        {ids.map(id => <div key={id} className="rounded-lg border border-border/70 bg-background/60 px-3 py-2 dark:bg-muted/40">
          <span>{memories.get(id)?.content ?? id}</span>
          {uses.get(id) ? <p className="mt-1 text-muted-foreground">{uses.get(id)}</p> : null}
        </div>)}
      </div>}>
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <LibraryBig className="h-3 w-3" />{t("memory:automaticConfirmed", { count: ids.length })}
        </span>
      </ExpandableRow>
    </div>
    {ids.map(id => <MemoryCitationChip key={id} id={id} />)}
  </div>
}

export function WorkingMemorySelectionError({ error, onRetry, disabled = false }: { error: string; onRetry: () => void; disabled?: boolean }) {
  useI18n()
  return <div role="alert" className="mt-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs">
    <p className="font-medium text-destructive">{translateUiText(error)}</p>
    <p className="mt-1 text-muted-foreground">{t("memory:chooseItemsFromTheMemoryPoolOrRetryTheSelection")}</p>
    <Button type="button" size="xs" variant="outline" className="mt-2" onClick={onRetry} disabled={disabled}>{t("memory:retrySelection")}</Button>
  </div>
}

/** Render the embedded assistant with the same Markdown and live memory
 * citations as the main conversation, while keeping its typography compact. */
export function ReplyMarkdown({ text, className }: { text: string; className?: string }) {
  useI18n()
  return (
    <div
      className={cn(
        "prose prose-sm dark:prose-invert max-w-none text-xs leading-relaxed text-muted-foreground [&_p]:!my-0 [&_p+p]:!mt-1.5 [&_h1]:!my-1.5 [&_h1]:!text-sm [&_h2]:!my-1.5 [&_h2]:!text-sm [&_h3]:!my-1.5 [&_h3]:!text-xs [&_h4]:!my-1.5 [&_h4]:!text-xs [&_h5]:!my-1.5 [&_h5]:!text-xs [&_h6]:!my-1.5 [&_h6]:!text-xs [&_ul]:!my-1.5 [&_ol]:!my-1.5 [&_li]:!my-0 [&_code]:!text-xs",
        className,
      )}
    >
      <CachedMarkdown memoryLinks>
        {linkifyMemoryCitations(text)}
      </CachedMarkdown>
    </div>
  )
}

const DECISION_TEXT: Record<MemoryPreviewDecision | "expired", string> = {
  get go_on() { return t("memory:startedWithThisWorkingMemory") },
  get without_memory() { return t("memory:startedWithEmptyWorkingMemory") },
  get dismiss() { return t("memory:turnDismissedMessageReturnedToTheComposer") },
  // System-recorded: the server restarted while this gate was parked.
  get expired() { return t("memory:expiredSendTheMessageAgain") },
}

export function MemoryPreviewMessage({ message, onRespond, stale = false }: Props) {
  useI18n()
  // Guide-tour demo mode: internal UI state is seeded from the tour step and
  // the ask box answers locally — no server call ever leaves this card.
  const { previewDemo } = useTranscriptRenderOptions()
  const [submitting, setSubmitting] = useState<MemoryPreviewDecision | null>(null)
  const pending = message.decision === undefined && !stale
  const refreshing = message.refreshing === true
  const interactive = pending && !refreshing
  // Local engines without an analysis grant: manual selection only — no
  // suggestion pass, no expected-use planning, no embedded assistant.
  const reviewOnly = message.reviewOnly === true
  const { chatId } = useParams<{ chatId: string }>()
  const storedMemories = useMemoryStore((state) => state.items)
  const archiveControl = useArchiveMemory("chat_gate", { localOnly: Boolean(previewDemo) })
  const archivePending = useMemoryStore((state) => message.memories.some((item) => (state.pendingArchiveIds[item.id] ?? 0) > 0))

  // selected = injected. null = not seeded yet (waiting for the suggestion
  // pass); a Map so every row remembers WHY it is on the list.
  const [selection, setSelection] = useState<Map<string, InjectSource> | null>(null)
  const [expectedUsesById, setExpectedUsesById] = useState<Map<string, string>>(new Map())
  const [planningIds, setPlanningIds] = useState<Set<string>>(new Set())
  const [failedPlanningIds, setFailedPlanningIds] = useState<Set<string>>(new Set())
  const [selectionRecovered, setSelectionRecovered] = useState(false)
  const [poolExpanded, setPoolExpanded] = useState(false)
  const [familiarExpanded, setFamiliarExpanded] = useState(false)
  const suggestionsMergedRef = useRef(false)
  const nextPlanTokenRef = useRef(0)
  const planTokenByIdRef = useRef(new Map<string, number>())
  const lastServerExpectedUsesRef = useRef(new Map<string, string>())
  const reviseGenerationRef = useRef(0)

  useEffect(() => {
    suggestionsMergedRef.current = false
    setSelection(null)
    setExpectedUsesById(new Map())
    setPlanningIds(new Set())
    setFailedPlanningIds(new Set())
    setSelectionRecovered(false)
    setPoolExpanded(false)
    setFamiliarExpanded(false)
    planTokenByIdRef.current.clear()
    lastServerExpectedUsesRef.current.clear()
    // A refreshed or replaced preview owns no in-flight revision reply.
    reviseGenerationRef.current += 1
    setRevising(false)
    setExchanges([])
  }, [message.refreshVersion, message.previewId])

  const memoriesById = useMemo(() => new Map(message.memories.map((m) => [m.id, m])), [message.memories])
  const transferredIds = useMemo(() => new Set(message.transferredIds ?? []), [message.transferredIds])
  const relevantIds = useMemo(() => new Set((message.relevant ?? []).map((r) => r.id)), [message.relevant])
  const attentionIds = useMemo(() => new Set(message.attentionIds ?? []), [message.attentionIds])

  useEffect(() => {
    const uses = message.decisionExpectedUses ?? message.expectedUses
    if (!uses?.length) return
    const { toApply, supersededPlans } = reconcileServerExpectedUses({
      uses,
      allowedIds: memoriesById,
      authoritativeDecision: Boolean(message.decisionExpectedUses),
      lastServerUses: lastServerExpectedUsesRef.current,
      planTokens: planTokenByIdRef.current,
    })
    if (!toApply.length) return
    setExpectedUsesById((current) => {
      const next = new Map(current)
      for (const { id, text } of toApply) next.set(id, text)
      return next
    })
    if (supersededPlans.size) {
      setPlanningIds((current) => new Set([...current].filter((id) => !supersededPlans.has(id))))
      setFailedPlanningIds((current) => new Set([...current].filter((id) => !supersededPlans.has(id))))
    }
  }, [message.decisionExpectedUses, message.expectedUses, memoriesById])

  // Seed / merge the suggestion pass exactly once. No pass on this turn →
  // everything rides (the pre-redesign default, kept for LLM-less setups).
  // Pay-attention carryovers (audit follow-up ①) seed regardless, with their
  // own source label.
  useEffect(() => {
    if (!pending) {
      if (selection !== null) return
      const ids = message.decision === "go_on"
        ? (message.decisionSelectedIds ?? message.memories.map((memory) => memory.id))
        : []
      const seed = new Map<string, InjectSource>()
      for (const id of ids) {
        if (!memoriesById.has(id)) continue
        seed.set(id, attentionIds.has(id) ? "attention" : relevantIds.has(id) ? "suggested" : "standing")
      }
      setSelection(seed)
      return
    }
    if (message.selectionError && !selectionRecovered) {
      // Failure is not a model decision to select nothing. Preserve any
      // manual choices and mandatory items, then expose the pool for recovery.
      if (selection === null) {
        setSelection(new Map([...attentionIds].filter((id) => memoriesById.has(id)).map((id) => [id, "attention" as InjectSource])))
        setPoolExpanded(true)
      }
      return
    }
    if (message.relevant === undefined) {
      if (message.relevancePending !== true && selection === null) {
        const seed = new Map(message.memories.map((m) => [m.id, "standing" as InjectSource]))
        for (const id of message.attentionIds ?? []) if (seed.has(id)) seed.set(id, "attention")
        setSelection(seed)
      }
      return
    }
    if (suggestionsMergedRef.current) return
    suggestionsMergedRef.current = true
    setSelection((prev) => {
      const next = new Map(prev ?? [])
      for (const id of message.attentionIds ?? []) {
        if (memoriesById.has(id)) next.set(id, "attention")
      }
      for (const hint of message.relevant!) {
        if (memoriesById.has(hint.id) && !next.has(hint.id)) next.set(hint.id, "suggested")
      }
      return next
    })
  }, [attentionIds, message.decision, message.decisionSelectedIds, message.memories, message.relevant, message.relevancePending, message.selectionError, memoriesById, pending, relevantIds, selection, selectionRecovered])

  const seeding = refreshing || (selection === null && !message.selectionError)
  const archivedIds = useMemo(() => new Set(storedMemories.filter((item) => item.status === "archived" && memoriesById.has(item.id)).map((item) => item.id)), [storedMemories, memoriesById])
  const selectedRowIds = useMemo(() => {
    const ids = message.decision === undefined
      ? [...(selection?.keys() ?? [])]
      : message.decision === "go_on"
        ? (message.decisionSelectedIds ?? message.memories.map((memory) => memory.id))
        : []
    return ids.filter((id) => memoriesById.has(id))
  }, [message.decision, message.decisionSelectedIds, message.memories, selection, memoriesById])
  const reasonsById = useMemo(() => new Map((message.confirmationReasons ?? []).map(reason => [reason.id, reason])), [message.confirmationReasons])
  const familiarIds = pending && message.confirmationMode === "on_change" && message.confirmationReasons && !message.selectionError
    ? selectedRowIds.filter(id => !reasonsById.has(id) && selection?.get(id) !== "manual" && !archivedIds.has(id))
    : []
  const familiarSet = new Set(familiarIds)
  const orderedRowIds = [...selectedRowIds.filter(id => !familiarSet.has(id)), ...familiarIds]
  const injectedIds = useMemo(() => selectedRowIds.filter((id) => !pending || !archivedIds.has(id)), [selectedRowIds, pending, archivedIds])
  const poolRest = useMemo(() => {
    const selected = new Set(selectedRowIds)
    return message.memories.filter((memory) => !selected.has(memory.id))
  }, [message.memories, selectedRowIds])

  const selectedExpectedUses = useMemo<ExpectedMemoryUse[]>(
    () => injectedIds.map((id) => ({ id, expectedUse: expectedUsesById.get(id) ?? DEFAULT_EXPECTED_USE })),
    [expectedUsesById, injectedIds],
  )
  const planningSelected = useMemo(
    () => injectedIds.some((id) => planningIds.has(id)),
    [injectedIds, planningIds],
  )
  const failedSelected = injectedIds.filter((id) => failedPlanningIds.has(id))
  const selectionError = failedSelected.length ? t("memory:expectedUsePlanningFailedForTheSelectedItems") : !selectionRecovered && message.selectionError ? translateServerUiText(message.selectionErrorUiText, message.selectionError) : undefined

  async function planExpectedUses(ids: string[]) {
    // Manual-review cards never fabricate or request expected-use lines.
    if (reviewOnly) return
    const uniqueIds = [...new Set(ids)].filter((id) => memoriesById.has(id))
    if (!uniqueIds.length) return
    if (previewDemo) {
      // Demo card: no planning pass — fill the default line immediately.
      setExpectedUsesById((current) => {
        const next = new Map(current)
        for (const id of uniqueIds) if (!next.has(id)) next.set(id, DEFAULT_EXPECTED_USE)
        return next
      })
      return
    }
    const token = ++nextPlanTokenRef.current
    for (const id of uniqueIds) planTokenByIdRef.current.set(id, token)
    setPlanningIds((current) => new Set([...current, ...uniqueIds]))
    try {
      const planned = await memoriesApi.planInjectionUses(message.task ?? "", uniqueIds, {
        sessionId: chatId,
        previewId: message.previewId,
      })
      const plannedIds = new Set(planned.filter((use) => use.expectedUse.trim()).map((use) => use.id))
      if (uniqueIds.some((id) => !plannedIds.has(id))) throw new Error(t("memory:expectedUsePlanIsIncomplete"))
      setExpectedUsesById((current) => {
        const next = new Map(current)
        for (const use of planned) {
          if (planTokenByIdRef.current.get(use.id) === token && use.expectedUse.trim()) {
            next.set(use.id, use.expectedUse.trim())
          }
        }
        return next
      })
      setFailedPlanningIds((current) => new Set([...current].filter((id) => !uniqueIds.includes(id) || planTokenByIdRef.current.get(id) !== token)))
      setSelectionRecovered(true)
    } catch {
      setFailedPlanningIds((current) => new Set([...current, ...uniqueIds.filter((id) => planTokenByIdRef.current.get(id) === token)]))
    } finally {
      setPlanningIds((current) => {
        const next = new Set(current)
        for (const id of uniqueIds) {
          if (planTokenByIdRef.current.get(id) !== token) continue
          // Keep the last token until the next request/reset. React may apply
          // queued state updaters after this finally block; they still need
          // to distinguish the latest plan from a superseded request.
          next.delete(id)
        }
        return next
      })
    }
  }

  function addToInjected(id: string) {
    if (!interactive || revising) return
    const needsPlan = !expectedUsesById.has(id)
    setSelection((prev) => {
      const next = new Map(prev ?? [])
      if (!next.has(id)) next.set(id, "manual")
      return next
    })
    if (chatId) {
      recordWorkingMemorySelection({ chatId, previewId: message.previewId, memoryId: id, action: "add" })
    }
    if (needsPlan) void planExpectedUses([id])
  }

  function removeFromInjected(id: string) {
    if (!interactive || revising) return
    setSelection((prev) => {
      const next = new Map(prev ?? [])
      next.delete(id)
      return next
    })
    if (chatId) {
      recordWorkingMemorySelection({ chatId, previewId: message.previewId, memoryId: id, action: "remove" })
    }
  }

  async function archiveMemory(id: string) {
    if (previewDemo && !useMemoryStore.getState().items.some((item) => item.id === id)) {
      const memory = memoriesById.get(id)
      if (memory) useMemoryStore.getState().upsertLocal({
        ...memory, type: "fact", status: "active", abstractionLevel: "concrete", sensitive: false,
        createdAt: "", updatedAt: "", usageCount: 0, reinforcedCount: 0, citedInCurrentSession: 0, version: 1,
      } as MemoryItem)
    }
    try {
      await archiveControl.archive(id)
      if (selection?.has(id) && chatId && !previewDemo) recordWorkingMemorySelection({ chatId, previewId: message.previewId, memoryId: id, action: "remove" })
    } catch {}
  }

  async function restoreMemory(id: string) {
    try {
      await archiveControl.restore(id)
      if (selection?.has(id) && chatId && !previewDemo) recordWorkingMemorySelection({ chatId, previewId: message.previewId, memoryId: id, action: "add" })
    } catch {}
  }

  // "Ask agent to revise": a small talking assistant inside the card — an
  // instruction changes the selection, a question gets answered; either way
  // it replies (user feedback 2026-08-07: 不能只干不说话). Start stays the
  // only commit point.
  const [reviseText, setReviseText] = useState("")
  const [revising, setRevising] = useState(false)
  const [reviseStatusIndex, setReviseStatusIndex] = useState(0)
  const [exchanges, setExchanges] = useState<Array<{ q: string; a: string; uiText?: UiTextReference }>>([])
  useEffect(() => {
    if (!revising) return
    const timer = setInterval(() => setReviseStatusIndex((i) => (i + 1) % REVISE_STATUS_WORDS().length), 1100)
    return () => clearInterval(timer)
  }, [revising])

  // The tour advances this card's internal state step by step (pool open on
  // the pool step, a seeded exchange on the ask step) — sync when it changes.
  useEffect(() => {
    if (previewDemo?.poolExpanded !== undefined) setPoolExpanded(previewDemo.poolExpanded)
  }, [previewDemo?.poolExpanded])
  useEffect(() => {
    if (previewDemo?.exchanges) setExchanges(previewDemo.exchanges)
  }, [previewDemo?.exchanges])

  async function askAgentToRevise(retryInstruction?: string) {
    const instruction = retryInstruction ?? reviseText.trim()
    if (!instruction || revising) return
    setRevising(true)
    setReviseText("")
    if (previewDemo) {
      // Demo: a short think, then the canned reply — selection stays yours.
      await new Promise((resolve) => setTimeout(resolve, 900))
      setExchanges((prev) => [...prev, { q: instruction, a: previewDemo.reviseReply }])
      setRevising(false)
      return
    }
    const generation = reviseGenerationRef.current
    try {
      const result = await memoriesApi.reviseInjection(
        instruction,
        injectedIds,
        message.memories.map((m) => m.id),
        chatId,
        message.previewId,
      )
      // The preview was refreshed or replaced while this request was in
      // flight — its reply belongs to the superseded revision.
      if (reviseGenerationRef.current !== generation) return
      const changed =
        result.selectedIds.length !== injectedIds.length || result.selectedIds.some((id) => !selection?.has(id))
      // The revision's own expected uses refresh the map for retained AND
      // added rows on EVERY successful reply, including a same-ids revision;
      // older in-flight plans must not overwrite them.
      const revisedUses = (result.expectedUses ?? []).filter((use) => use.expectedUse.trim() && memoriesById.has(use.id))
      const coveredByResult = new Set(revisedUses.map((use) => use.id))
      if (revisedUses.length) {
        setExpectedUsesById((current) => {
          const next = new Map(current)
          for (const use of revisedUses) next.set(use.id, use.expectedUse.trim())
          return next
        })
        for (const use of revisedUses) planTokenByIdRef.current.set(use.id, -1)
        // Covered rows are resolved: a superseded plan must not keep Start
        // locked or show a stale failure.
        setPlanningIds((current) => new Set([...current].filter((id) => !coveredByResult.has(id))))
        setFailedPlanningIds((current) => new Set([...current].filter((id) => !coveredByResult.has(id))))
      }
      if (changed) {
        const addedIds = result.selectedIds.filter((id) => memoriesById.has(id) && !expectedUsesById.has(id) && !coveredByResult.has(id))
        setSelection((prev) => {
          const next = new Map<string, InjectSource>()
          for (const [id, source] of prev ?? []) if (archivedIds.has(id)) next.set(id, source)
          for (const id of result.selectedIds) {
            if (!memoriesById.has(id)) continue
            // Kept rows keep their story; agent-added rows read as yours (the
            // instruction was yours).
            next.set(id, prev?.get(id) ?? "manual")
          }
          return next
        })
        if (addedIds.length) void planExpectedUses(addedIds)
      }
      setSelectionRecovered(true)
      setExchanges((prev) => [...prev, { q: instruction, a: result.reply, uiText: result.replyUiText }])
    } catch (err) {
      if (reviseGenerationRef.current !== generation) return
      setExchanges((prev) => [
        ...prev,
        { q: instruction, a: err instanceof Error ? t("memory:couldnTProcessThatValue0", { v0: err.message }) : t("memory:couldnTProcessThat") },
      ])
    } finally {
      if (reviseGenerationRef.current === generation) setRevising(false)
    }
  }

  function respond(decision: MemoryPreviewDecision, memoryIds?: string[], expectedUses?: ExpectedMemoryUse[]) {
    // Demo card: the production controls report into the Guide's local turn
    // controller. No user command or transcript endpoint is involved.
    if (dispatchPreviewDemoDecision(previewDemo, {
      previewId: message.previewId,
      decision,
      selectedIds: memoryIds,
      expectedUses,
      prompt: message.task,
    })) return
    if (submitting) return
    setSubmitting(decision)
    void Promise.resolve(onRespond(message.previewId, decision, memoryIds, expectedUses)).catch(() => {
      // Send failed (disconnect / command timeout): re-enable the buttons so the
      // user can retry, instead of a permanently-disabled card with a spinner
      // that even Enter/Esc can't get past (BUG MSG-5).
      setSubmitting(null)
    })
  }

  function start() {
    if (submitting || seeding || revising || archiveControl.busyId || planningSelected || failedSelected.length) return
    if (message.memories.some((item) => (useMemoryStore.getState().pendingArchiveIds[item.id] ?? 0) > 0)) return
    // Zero injected = the honest "start with nothing" — same user model,
    // existing server semantics. Manual-review turns confirm ids only.
    if (injectedIds.length === 0) respond("without_memory")
    else respond("go_on", injectedIds, reviewOnly ? [] : selectedExpectedUses)
  }

  useEffect(() => {
    if (!pending) return
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const action = previewGateKeyAction(
        event,
        target
          ? { tagName: target.tagName, isContentEditable: target.isContentEditable, value: (target as HTMLTextAreaElement).value }
          : null,
      )
      if (!action) return
      event.preventDefault()
      if (action === "go_on") start()
      else respond(action)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, submitting, message.previewId, injectedIds, seeding, revising, archiveControl.busyId, archivePending, planningSelected, failedSelected.length])

  if (message.decisionAutoReason === "confirmed") return <AutomaticMemoryReceipt message={message} />

  const familiarDisclosure = familiarIds.length ? <button type="button" aria-expanded={familiarExpanded}
    className="flex items-center gap-1.5 py-1 text-xs text-muted-foreground hover:text-foreground"
    onClick={() => setFamiliarExpanded(value => !value)}>
    <ChevronRight className={cn("h-3 w-3 transition-transform", familiarExpanded && "rotate-90")} />
    {t("memory:alreadyConfirmed", { count: familiarIds.length })}
  </button> : null

  const decidedText = message.decision
    ? message.decision === "go_on" && message.decisionAuto
      ? t("memory:proceededAutomaticallyNoMemoryInPlan")
      : message.decision === "go_on" && message.decisionSelectedIds
        ? t("memory:startedWithValue0Injected", { v0: message.decisionSelectedIds.length })
        : DECISION_TEXT[message.decision]
    : t("memory:expiredTurnSuperseded")

  return (
    <RiseIn freshAt={message.timestamp}>
      <div
        className={MEMORY_CARD}
        // While the gate awaits a keyboard decision, claim Esc so sticky-focus
        // doesn't swallow it (BUG CORE-1).
        {...(interactive ? { [PREVIEW_GATE_PENDING_ATTRIBUTE]: "" } : {})}
      >
        <div className="flex flex-wrap items-baseline gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground">
            <LibraryBig className="h-4 w-4" /> {t("memory:confirmation")}</span>
          <span className="text-sm font-semibold text-foreground">{t("memory:workingMemoryForThisTurn")}</span>
          {message.analysisModel ? (
            <span className="text-[11px] text-muted-foreground/70">{t("memory:analyzedByModel", { v0: message.analysisModel })}</span>
          ) : null}
          {!pending ? <span className="ml-auto text-xs text-muted-foreground">{decidedText}</span> : null}
        </div>
        {pending ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {t("memory:theseMemoriesWillGuideThisRunAdjustIfNeededThen")}</p>
        ) : null}
        {reviewOnly ? (
          <p className="mt-1 text-[11px] italic text-muted-foreground/70">{t("memory:manualSelectionOnly")}</p>
        ) : null}

        {pending && selectionError ? <WorkingMemorySelectionError
          error={selectionError}
          disabled={revising || planningSelected}
          onRetry={() => {
            if (failedSelected.length) void planExpectedUses(failedSelected)
            else void askAgentToRevise("Retry selecting working memory for the current task from the active pool. Preserve every enforced item and explain the selection.")
          }}
        /> : null}
        {pending && archiveControl.error ? <p className="mt-1 text-[11px] text-destructive">{archiveControl.error}</p> : null}

        {message.memories.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">{t("memory:noMemoriesAreAvailableForThisTurn")}</p>
        ) : (
          <div className={cn("mt-2 flex flex-col gap-1.5", !pending && "opacity-60 dark:opacity-100")}>
            {seeding ? (
              <MemoryReviewSkeleton
                label={t("memory:preparingTheWorkingMemory")}
                status={t("memory:choosingMemories")}
              />
            ) : selectedRowIds.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {selectionError ? t("memory:noSelectionIsReadyPickItemsBelowRetryOrExplicitly") : t("memory:workingMemoryIsEmptyPickFromThePoolBelowOr")}
              </p>
            ) : (
              orderedRowIds.map((id, index) => {
                if (familiarSet.has(id) && !familiarExpanded) return null
                const memory = memoriesById.get(id)!
                const source = selection?.get(id) ?? "manual"
                const label = SOURCE_LABELS[source]
                const reason = reasonsById.get(id)
                const expectedUse = expectedUsesById.get(id) ?? DEFAULT_EXPECTED_USE
                const planning = planningIds.has(id)
                const planningFailed = failedPlanningIds.has(id) || Boolean(message.selectionError && !expectedUsesById.has(id))
                if (pending && archivedIds.has(id)) return (
                  <RiseIn key={id} freshAt={Date.now()} delay={index * 0.06}>
                    <div className="relative flex min-w-0 items-center gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2 text-sm opacity-80 dark:bg-muted/40">
                      <MemoryCitationChip id={id} />
                      <div className="min-w-0 flex-1"><ArchivedInline id={id} busy={archiveControl.busyId === id || revising} onUndo={(memoryId) => void restoreMemory(memoryId)} /></div>
                    </div>
                  </RiseIn>
                )
                return (
                  <Fragment key={id}>
                  {familiarExpanded && id === familiarIds[0] ? familiarDisclosure : null}
                  <RiseIn freshAt={pending ? Date.now() : undefined} delay={index * 0.06}>
                    <div className="relative min-w-0 rounded-lg border border-border/70 bg-background/60 dark:bg-muted/40 px-3 py-2 text-sm">
                      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 gap-y-2 @2xl:grid-cols-[auto_minmax(0,1fr)_auto]">
                        <MemoryCitationChip id={id} />
                        <span className="min-w-0 text-foreground">{memory.content}</span>
                        <div className="col-span-2 flex min-w-0 flex-wrap items-center justify-end gap-1.5 @2xl:col-span-1">
                        {transferredIds.has(id) ? (
                          // Landed by THIS turn's transfer stage — also covers
                          // reinforce-merges, where the accept strengthened an
                          // existing memory instead of adding a row (otherwise
                          // an accepted transfer looks like it vanished).
                          <MemoryBadge
                            title={t("memory:landedByThisTurnSTransferReviewAMergeStrengthens")}
                            className="shrink-0 rounded-md border border-info/40 bg-info/10 px-1.5 py-0.5 text-[11px] leading-4 text-info-foreground dark:text-info-foreground"
                          >
                            {t("memory:viaTransfer")}</MemoryBadge>
                        ) : null}
                        {pending && message.confirmationMode === "on_change" && reason && !(reason.reason === "enforced" && source === "attention") ? (
                          <MemoryBadge title={reason.reason === "file_changed" ? [...new Set((reason.files ?? []).map(file => file.path))].join("\n") : undefined}
                            className={cn("shrink-0 rounded-md border px-1.5 py-0.5 text-[11px] leading-4", reason.reason === "file_changed" ? "inline-flex items-center gap-1 border-cand-fg/20 bg-cand-surface text-cand-fg" : "border-info/25 bg-info/8 text-info-foreground")}>
                            {reason.team && reason.reason === "first" ? <><Users className="h-3 w-3" />{t("memory:teamConfirmationFirst")}</>
                              : reason.team && reason.reason === "changed" ? <><Users className="h-3 w-3" />{t("memory:teamConfirmationChanged", { from: reason.previousVersion, to: reason.version })}</>
                              : reason.reason === "file_changed" ? <><FileWarning className="h-3 w-3" />{fileDriftSummary(reason.files ?? []) ?? t("memory:fileChangedFallback")}</>
                              : reason.reason === "changed" ? t("memory:confirmationChanged", { from: reason.previousVersion, to: reason.version })
                              : t(reason.reason === "first" ? "memory:confirmationFirst" : reason.reason === "removed" ? "memory:confirmationRemoved" : "memory:confirmationEnforced")}
                          </MemoryBadge>
                        ) : null}
                        {label ? (
                          <MemoryBadge
                            className={cn(
                              "shrink-0 rounded-md border px-1.5 py-0.5 text-[11px] leading-4",
                              source === "suggested" && "border-border text-muted-foreground",
                              source === "attention" && "border-info/25 bg-info/8 text-info-foreground",
                              source === "manual" && "border-success/40 bg-success/10 text-success-foreground dark:text-success-foreground",
                            )}
                          >
                            {label}
                          </MemoryBadge>
                        ) : null}
                        {interactive ? <ArchiveIconButton disabled={revising || archiveControl.busyId !== null} onClick={() => void archiveMemory(id)} /> : null}
                        {interactive ? (
                          source === "attention" ? (
                            // Enforced rows lock (2026-08-19 D1): no casual ×.
                            // Cancelling the enforce is an explicit, named act.
                            <button
                              type="button"
                              title={t("memory:thisMemoryIsEnforcedForThisRunCancelTheEnforce")}
                              disabled={revising}
                              onClick={() => removeFromInjected(id)}
                              className="shrink-0 rounded border border-destructive/40 px-1.5 py-0.5 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-40"
                            >
                              {t("memory:cancelEnforce")}</button>
                          ) : (
                            <button
                              type="button"
                              title={t("memory:removeFromThisTurnSWorkingMemory")}
                              disabled={revising}
                              onClick={() => removeFromInjected(id)}
                              className="shrink-0 rounded p-0.5 text-destructive transition-colors hover:bg-muted hover:text-destructive disabled:pointer-events-none disabled:opacity-40"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          )
                        ) : null}
                        </div>
                      </div>
                      {!reviewOnly ? <div className="mt-2 border-t border-border/60 pt-2">
                        <p className="text-xs font-medium text-muted-foreground/75 dark:text-muted-foreground">
                          {t("memory:howTheAgentIsExpectedToUseIt")}</p>
                        {planning ? (
                          <div
                            className="memory-review-skeleton mt-1.5 h-4 w-3/4 rounded-md"
                            aria-label={t("memory:planningHowToUseValue0", { v0: id })}
                          />
                        ) : planningFailed ? (
                          <p className="mt-1 text-xs leading-relaxed text-destructive">{t("memory:expectedUseIsUnavailableRetryPlanningBeforeStarting")}</p>
                        ) : (
                          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{expectedUse}</p>
                        )}
                      </div> : null}
                    </div>
                  </RiseIn>
                  </Fragment>
                )
              })
            )}
            {!familiarExpanded ? familiarDisclosure : null}
            {message.relevant !== undefined && !selectionError && injectedIds.length > 0 ? (
              <p className="text-[11px] italic text-muted-foreground/70 dark:text-muted-foreground">
                {t("memory:suggestionsAreAModelPredictionAdjustTheListBeforeStarting")}</p>
            ) : null}

            {!seeding && poolRest.length > 0 ? (
              // data-preview-pool: spotlight anchor for the guide tour.
              <div data-preview-pool className="mt-1.5 border-t border-border/70 pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <LibraryBig className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="text-xs font-medium text-foreground">{t("memory:addFromMemoryPool")}</span>
                  <MemoryBadge className="rounded-md border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">
                    {poolRest.length} {t("memory:available")}</MemoryBadge>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="ml-auto"
                    aria-expanded={poolExpanded}
                    onClick={() => {
                      const next = !poolExpanded
                      setPoolExpanded(next)
                      if (next) recordUiMonitor("preview_pool_expand", { sessionId: chatId, interaction: "click" })
                    }}
                  >
                    {poolExpanded ? t("common:close") : t("memory:browse")}
                  </Button>
                </div>
                {poolExpanded ? (
                  <div className="mt-2 flex max-h-56 flex-col gap-1 overflow-y-auto border-t border-border/60 pt-2">
                    {poolRest.map((memory) => (
                      <div
                        key={memory.id}
                        className="group/pool flex flex-wrap items-start gap-2 rounded-lg px-1.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
                      >
                        <MemoryCitationChip id={memory.id} />
                        {pending && archivedIds.has(memory.id) ? (
                          <div className="min-w-0 flex-1"><ArchivedInline id={memory.id} busy={archiveControl.busyId === memory.id || revising} onUndo={(id) => void restoreMemory(id)} /></div>
                        ) : <>
                        <span className="min-w-0 flex-1 basis-40">{memory.content}</span>
                        {interactive ? <ArchiveIconButton disabled={revising || archiveControl.busyId !== null} onClick={() => void archiveMemory(memory.id)} className="opacity-0 group-hover/pool:opacity-100 focus-visible:opacity-100" /> : null}
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={!interactive || revising}
                          onClick={() => addToInjected(memory.id)}
                          className="shrink-0"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          {t("common:add")}</Button>
                        </>}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )}

        {interactive && !reviewOnly && message.memories.length > 0 ? (
          // data-preview-ask: spotlight anchor for the guide tour.
          <div data-preview-ask className="mt-3 border-t border-border/60 pt-3">
            {exchanges.length > 0 ? (
              <div className="mb-2 flex max-h-40 flex-col gap-1.5 overflow-y-auto pr-1">
                {exchanges.map((exchange, index) => (
                  <div key={index} className="flex flex-col gap-1">
                    <div className="ml-auto max-w-[85%] rounded-xl rounded-br-sm bg-muted px-2.5 py-1">
                      <ReplyMarkdown text={exchange.q} className="text-foreground" />
                    </div>
                    <div className="mr-auto flex max-w-[85%] items-start gap-1.5">
                      <MemoSyncIcon animated="none" className="mt-1 size-3.5 shrink-0" />
                      <div className="min-w-0 rounded-xl rounded-bl-sm border border-border/60 px-2.5 py-1">
                        <ReplyMarkdown text={translateServerUiText(exchange.uiText, exchange.a)} />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={reviseText}
                onChange={(e) => setReviseText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    e.stopPropagation()
                    void askAgentToRevise()
                  }
                }}
                disabled={revising || seeding}
                placeholder={t("memory:askAboutThePoolOrTellMeWhatToChange")}
                className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-ring"
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={t("common:send")}
                disabled={revising || seeding || !reviseText.trim()}
                onClick={() => void askAgentToRevise()}
                className="h-7 w-7 shrink-0 rounded-lg"
              >
                {revising ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowUp className="h-3.5 w-3.5" />}
              </Button>
            </div>
            {revising ? (
              <AnimatedShinyText className="mx-0 mt-1 max-w-none text-[11px] italic">
                {REVISE_STATUS_WORDS()[reviseStatusIndex]}
              </AnimatedShinyText>
            ) : null}
          </div>
        ) : null}

        {interactive ? (
          <div className="mt-3 flex flex-wrap justify-end items-center gap-2">

            <Button
              variant="ghost"
              size="xs"
              className="text-destructive hover:text-destructive/80"
              disabled={submitting !== null}
              title={t("memory:cancelsThisTurnYourMessageGoesBackToTheComposer")}
              onClick={() => respond("dismiss")}
            >
              {t("memory:dismissTurn")}<kbd className="ml-1.5 rounded bg-muted px-1 font-sans text-[11px] text-muted-foreground">esc</kbd>
            </Button>

            <Button variant="default" size="xs" disabled={submitting !== null || seeding || revising || archiveControl.busyId !== null || archivePending || planningSelected || failedSelected.length > 0} onClick={start}>
              {submitting === "go_on" || submitting === "without_memory" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : null}
              {planningSelected
                ? t("memory:preparingExpectedUse")
                : injectedIds.length === 0
                  ? t("memory:startWithoutMemory")
                  : t("memory:startValue0Injected", { v0: injectedIds.length })}
              <kbd className="ml-1.5 rounded bg-black/15 px-1 font-sans text-[11px]">⏎</kbd>
            </Button>
          </div>
        ) : null}
      </div>
    </RiseIn>
  )
}
