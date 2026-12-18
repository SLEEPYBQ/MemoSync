import type { ExpectedMemoryUse, MemoryPreviewDecision, MemoryPreviewEntry } from "../types"
import type { MemoryGateState } from "./chatState"

/**
 * Pure working-memory review projection. The host remains the authority over
 * which preview is parked; this selector only derives what the current
 * revision of that parked review looks like. Guidance is keyed to the update
 * revision it was produced for and is never recycled across revisions.
 */
export function reviewFor(entry: MemoryPreviewEntry, gates: MemoryGateState) {
  const update = gates.previewUpdates.get(entry.previewId)
  const pool = update?.memories ?? entry.memories ?? []
  const ids = new Set(pool.map((item) => item.id))
  const latest = gates.previewRelevance.get(entry.previewId)
  const hints = latest && (latest.revision ?? 0) === (update?.revision ?? 0) ? latest : undefined
  const mode = update ?? entry
  const reviewOnly = mode.reviewOnly === true
  const waiting = !reviewOnly && mode.relevancePending === true && !hints
  const error = reviewOnly ? undefined : hints?.error
  const attention = (mode.attentionIds ?? []).filter((id) => ids.has(id))
  const suggested = !reviewOnly && hints ? hints.relevant.map((item) => item.id) : [...ids]
  const selectedIds = [
    ...new Set([...attention, ...(waiting || error ? [] : suggested.filter((id) => ids.has(id)))]),
  ]
  const expectedUses =
    reviewOnly || error
      ? []
      : (hints?.expectedUses?.filter((use) => ids.has(use.id) && use.expectedUse.trim()) ?? [])
  const revisionKey = JSON.stringify([entry._id, entry.previewId, update?._id, update?.revision])
  const key = JSON.stringify([entry._id, entry.previewId, update?._id, update?.revision, hints?._id])
  return {
    key,
    revisionKey,
    previewId: entry.previewId,
    pool,
    reviewOnly,
    waiting,
    error,
    attention,
    analysisModel: mode.analysisModel,
    transferredIds: entry.transferredIds ?? [],
    selectedIds,
    expectedUses,
    task: entry.task ?? "",
  }
}
export type Review = ReturnType<typeof reviewFor>
export interface Choices {
  selectedIds: string[]
  expectedUses: ExpectedMemoryUse[]
}
export function checkedChoices(review: Review, selected: string[], uses: ExpectedMemoryUse[]): Choices {
  const pool = new Set(review.pool.map((item) => item.id))
  if (
    !Array.isArray(selected) ||
    new Set(selected).size !== selected.length ||
    selected.some((id) => !pool.has(id))
  )
    throw Error("Working memory changed. Review the current pool.")
  if (
    !Array.isArray(uses) ||
    uses.length !== selected.length ||
    !selected.every((id) =>
      uses.some((use) => use.id === id && typeof use.expectedUse === "string" && use.expectedUse.trim()),
    )
  )
    throw Error("Expected use is missing. Try again before starting.")
  return { selectedIds: selected, expectedUses: uses }
}
export function reviewDecision(review: Review, choices: Choices, decision: MemoryPreviewDecision) {
  if (decision !== "go_on") return { decision }
  if (review.waiting) throw Error("Selection is still in progress.")
  const memoryIds = choices.selectedIds
  if (!memoryIds.length) return { decision: "without_memory" as const }
  if (
    new Set(memoryIds).size !== memoryIds.length ||
    memoryIds.some((id) => !review.pool.some((item) => item.id === id))
  )
    throw Error("Working memory changed.")
  const expectedUses = review.reviewOnly
    ? []
    : checkedChoices(
        review,
        memoryIds,
        choices.expectedUses.filter((use) => memoryIds.includes(use.id)),
      ).expectedUses
  return { decision, memoryIds, expectedUses }
}
