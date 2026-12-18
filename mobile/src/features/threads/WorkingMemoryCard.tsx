import React, { useLayoutEffect, useRef, useState } from "react"
import { Keyboard, Platform, Pressable, View, type TextInput } from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { useTheme } from "../../theme"
import { useHostStore } from "../../lib/hostStore"
import { createClientRequestId } from "../../lib/chatState"
import { postMemory } from "../../lib/memoryRequests"
import { checkedChoices, reviewDecision, type Choices, type Review } from "../../lib/workingMemory"
import type { ExpectedMemoryUse, MemoryPreviewDecision } from "../../types"
import { Action, Chip, Copy, Field, Inset, Panel, Rail, Rule } from "./MemorySurface"

type Draft = Choices & { revisionKey: string; syncKey: string; reply?: string; recovered?: boolean }

function choicesSignature(choices: Choices) {
  const selected = new Set(choices.selectedIds)
  return JSON.stringify([
    choices.selectedIds,
    choices.expectedUses.filter((use) => selected.has(use.id)),
  ])
}

/**
 * Edit state for one parked working-memory review. Keyed to the review's
 * revision key so a host reopen aborts in-flight work and clears edits, while
 * a same-revision relevance update from our own revision preserves the reply.
 */
export function useWorkingReview(chatId: string, review: Review | null, enabled: boolean) {
  const host = useHostStore((s) => s.credentials)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [text, setText] = useState("")
  const [error, setError] = useState("")
  const [request, setRequest] = useState<"plan" | "adjust" | "retry" | null>(null)
  const busy = request !== null
  const active = useRef<AbortController | null>(null)
  const revisionKey = review?.revisionKey
  const key = review?.key
  const reviewSyncKey = review ? choicesSignature(review) : ""
  useLayoutEffect(() => {
    setText("")
    setError("")
    setRequest(null)
    setDraft(null)
  }, [chatId, host, revisionKey])
  useLayoutEffect(() => {
    if (active.current) return
    setDraft((prev) => (prev && prev.revisionKey === revisionKey && prev.syncKey === reviewSyncKey ? prev : null))
  }, [key, revisionKey, reviewSyncKey])
  useLayoutEffect(() => {
    if (!enabled) setRequest(null)
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [chatId, host, enabled, revisionKey])
  const current = draft?.revisionKey === revisionKey ? draft : null
  const choices = current ?? review
  function toggle(id: string) {
    if (!review || !choices || !enabled || active.current || review.waiting) return
    const ids = choices.selectedIds
    const nextIds = ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]
    setDraft({
      ...current,
      revisionKey: review.revisionKey,
      syncKey: choicesSignature({ selectedIds: nextIds, expectedUses: choices.expectedUses }),
      selectedIds: nextIds,
      expectedUses: choices.expectedUses,
    })
    setError("")
  }
  async function refresh(instruction?: string, retry = false) {
    if (
      !host ||
      !enabled ||
      active.current ||
      !review ||
      !choices ||
      review.reviewOnly ||
      review.waiting ||
      useHostStore.getState().credentials !== host
    )
      return
    const controller = (active.current = new AbortController())
    setRequest(retry ? "retry" : instruction ? "adjust" : "plan")
    setError("")
    const context = { sessionId: chatId, previewId: review.previewId, selectedIds: choices.selectedIds }
    try {
      const revised = instruction
        ? await postMemory<Choices & { reply: string }>(
            host,
            "revise-injection",
            {
              ...context,
              instruction,
              poolIds: review.pool.map((item) => item.id),
              operationId: `control:working-memory-ask:${createClientRequestId()}`,
            },
            controller,
          )
        : null
      if (active.current !== controller) return
      if (controller.signal.aborted) throw Error("Request timed out. Review again.")
      const selected = revised ? revised.selectedIds : choices.selectedIds
      const uses =
        revised?.expectedUses ??
        (await postMemory<ExpectedMemoryUse[]>(
          host,
          "plan-injection-uses",
          { ...context, task: review.task, selectedIds: selected },
          controller,
        ))
      if (active.current !== controller || useHostStore.getState().credentials !== host) return
      if (controller.signal.aborted) throw Error("Request timed out. Review again.")
      const next = checkedChoices(review, selected, uses)
      setDraft({
        revisionKey: review.revisionKey,
        syncKey: choicesSignature(next),
        ...next,
        reply: revised?.reply,
        recovered: true,
      })
      if (instruction) setText("")
    } catch (e) {
      if (active.current === controller)
        setError(e instanceof Error ? e.message : "Review request failed. Try again.")
    } finally {
      if (active.current === controller) {
        active.current = null
        setRequest(null)
      }
    }
  }
  return { current, toggle, refresh, text, setText, busy, request, error, active }
}
export type WorkingReviewState = ReturnType<typeof useWorkingReview>
export type ReviewAnswer = ReturnType<typeof reviewDecision> & { key: string }

type ReviewProps = {
  review: Review
  editor: WorkingReviewState
  supersededReason: "reopened" | "inactive" | null
  disabled: boolean
  respondingKey: string | null
  onRespond: (previewId: string, answer: ReviewAnswer) => Promise<void>
}
function reviewState(props: Omit<ReviewProps, "onRespond">) {
  const { review, editor, supersededReason } = props
  const choices = editor.current?.revisionKey === review.revisionKey ? editor.current : review
  const ids = choices.selectedIds
  const busy = props.disabled || Boolean(supersededReason) || props.respondingKey !== null || editor.busy
  const missing =
    !review.reviewOnly &&
    ids.some((id) => !choices.expectedUses.some((u) => u.id === id && u.expectedUse.trim()))
  const failed = review.error && !editor.current?.recovered
  const blocked = review.waiting || missing || !!editor.text.trim() || !!editor.error
  return { choices, ids, busy, missing, failed, blocked }
}
export function WorkingMemoryActions(props: ReviewProps & { followUp: React.ReactNode }) {
  const { review, editor } = props
  const { choices, ids, busy, blocked } = reviewState(props)
  const [editing, setEditing] = useState(false)
  const field = useRef<TextInput>(null)
  const adjust = !review.reviewOnly && !review.waiting && review.pool.length > 0
  useLayoutEffect(() => {
    if (Platform.OS !== "android") return
    const sub = Keyboard.addListener("keyboardDidHide", () => {
      field.current?.blur()
      setEditing(false)
    })
    return () => sub.remove()
  }, [])
  const update = () => {
    Keyboard.dismiss()
    setEditing(false)
    if (editor.text.trim() && !busy) void editor.refresh(editor.text.trim())
  }
  const respond = (decision: MemoryPreviewDecision) => {
    if (
      busy ||
      editor.active.current ||
      (decision === "go_on" && blocked) ||
      (decision === "without_memory" && review.waiting)
    )
      return
    void props.onRespond(review.previewId, {
      key: `preview-${decision}:${review.previewId}`,
      ...reviewDecision(review, choices, decision),
    })
  }
  return (
    <>
      {adjust ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 9, paddingBottom: 4 }}>
          <Field
            inputRef={field}
            accessibilityLabel="Adjust working memory"
            placeholder="Adjust working memory…"
            style={{ flex: 1, minWidth: 0, maxHeight: 94 }}
            value={editor.text}
            editable={!busy}
            onFocus={() => setEditing(true)}
            onBlur={() => setEditing(false)}
            onChangeText={editor.setText}
          />
          {editing || editor.text.trim() || editor.request === "adjust" ? (
            <Action
              label={editor.text.trim() ? "Update" : "Done"}
              tone={editor.text.trim() ? "solid" : "quiet"}
              disabled={busy}
              loading={editor.request === "adjust"}
              press={update}
            />
          ) : (
            props.followUp
          )}
        </View>
      ) : null}
      {!editing ? (
        <Rail>
          <Action label="Dismiss" hint="Dismiss turn" disabled={busy} press={() => respond("dismiss")} />
          <View style={{ flex: 1 }} />
          {ids.length > 0 ? (
            <Action
              label="Without memory"
              disabled={busy || review.waiting}
              press={() => respond("without_memory")}
            />
          ) : null}
          <Action
            label={ids.length ? `Start (${ids.length})` : "Start without memory"}
            hint={ids.length ? `Start with ${ids.length} selected` : "Start without memory"}
            tone="solid"
            icon="arrow-forward"
            disabled={busy || (ids.length ? blocked : review.waiting)}
            press={() => respond(ids.length ? "go_on" : "without_memory")}
          />
        </Rail>
      ) : null}
      {!adjust ? props.followUp : null}
    </>
  )
}
export function WorkingMemoryCard(props: Omit<ReviewProps, "onRespond">) {
  const { colors } = useTheme()
  const { review, editor, supersededReason } = props
  const { choices, ids, busy, missing, failed } = reviewState(props)
  const [browse, setBrowse] = useState(false)
  const available = review.pool.filter((item) => !ids.includes(item.id))
  const refreshAction =
    ids.length > 0 && (missing || editor.error || failed) ? (
      <Action
        label={missing ? "Plan expected use" : "Refresh expected use"}
        icon="refresh-outline"
        tone="outline"
        loading={editor.request === "plan"}
        disabled={busy}
        press={() => void editor.refresh()}
      />
    ) : null
  return (
    <Panel
      title="Working memory"
      icon="library-outline"
      meta={review.waiting ? "Selecting..." : `${ids.length} of ${review.pool.length} selected`}
    >
      {supersededReason ? (
        <Copy quiet>
          {supersededReason === "reopened"
            ? "Review reopened on the host."
            : "This review is no longer active."}
        </Copy>
      ) : (
        <>
          {review.reviewOnly ? (
            <Copy small quiet>
              Manual review · only the selected memories go to this run.
            </Copy>
          ) : review.analysisModel ? (
            <Copy small quiet>
              Suggested by {review.analysisModel}
            </Copy>
          ) : null}
          {failed || editor.error ? (
            <Inset scope="candidate">
              <Copy>{editor.error || review.error}</Copy>
              {failed ? (
                <Action
                  label="Retry selection"
                  loading={editor.request === "retry"}
                  disabled={busy}
                  press={() =>
                    void editor.refresh(
                      "Retry selecting working memory for the current task from the active pool. Preserve every enforced item and explain the selection.",
                      true,
                    )
                  }
                />
              ) : null}
            </Inset>
          ) : null}
          {review.pool
            .filter((item) => ids.includes(item.id))
            .map((item) => {
              const use = choices.expectedUses.find((u) => u.id === item.id)?.expectedUse
              return (
                <Inset key={item.id}>
                  <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
                    <Chip id={item.id} scope={item.scope} />
                    <View style={{ flex: 1, gap: 5 }}>
                      <Copy>{item.content}</Copy>
                      {review.attention.includes(item.id) || review.transferredIds.includes(item.id) ? (
                        <Copy small quiet>
                          {review.attention.includes(item.id) ? "Enforced" : "Via transfer"}
                        </Copy>
                      ) : null}
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Remove ${item.id}`}
                      hitSlop={10}
                      disabled={busy || review.waiting}
                      onPress={() => editor.toggle(item.id)}
                      style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}
                    >
                      <Ionicons name="close" size={18} color={colors.mutedForeground} />
                    </Pressable>
                  </View>
                  {!review.reviewOnly ? (
                    <>
                      <Rule />
                      <View style={{ gap: 3 }}>
                        <Copy small quiet>
                          Expected use
                        </Copy>
                        <Copy small>{use || "Not yet planned"}</Copy>
                      </View>
                    </>
                  ) : null}
                </Inset>
              )
            })}
          {editor.current?.reply ? <Copy quiet>{editor.current.reply}</Copy> : null}
          {!review.waiting && available.length > 0 ? (
            <>
              <Rail>
                <Ionicons name="layers-outline" size={16} color={colors.mutedForeground} />
                <Copy small quiet>
                  {available.length} more available
                </Copy>
                {refreshAction}
                <View style={{ flex: 1 }} />
                <Action
                  label={browse ? "Hide" : "Browse"}
                  tone="outline"
                  disabled={busy}
                  press={() => setBrowse(!browse)}
                />
              </Rail>
              {browse
                ? available.map((item) => (
                    <Inset key={item.id}>
                      <Rail>
                        <Chip id={item.id} scope={item.scope} />
                        <Copy small quiet>
                          {item.scope}
                        </Copy>
                        <View style={{ flex: 1 }} />
                        <Action
                          label="Add"
                          hint={`Add ${item.id}`}
                          icon="add"
                          press={() => editor.toggle(item.id)}
                          disabled={busy}
                        />
                      </Rail>
                      <Copy>{item.content}</Copy>
                    </Inset>
                  ))
                : null}
            </>
          ) : (
            refreshAction
          )}
        </>
      )}
    </Panel>
  )
}
