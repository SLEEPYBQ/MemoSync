import React, { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Keyboard, Platform, Pressable, Text, TextInput, View } from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { radius, spacing, useTheme } from "../../theme"
import { MOBILE_TYPOGRAPHY } from "../../lib/typography"
import { Button } from "../../components/ui/Button"
import { useHostStore } from "../../lib/hostStore"
import { createClientRequestId } from "../../lib/chatState"
import { postMemory } from "../../lib/memoryRequests"
import { auditFix, correctionKey, resumeCommand, verdictNames, type Feedback } from "../../lib/memoryFeedback"
import { Chip, Copy, Action, Field, Panel, Rail } from "./MemorySurface"
import { useLibrary } from "./MemoryDesk"
import type {
  AuditItem,
  ClientCommand,
  MemoryInterruptEntry,
  MemoryResolution,
  MemoryTraceEntry,
  TraceCorrection,
  Verdict,
} from "../../types"

export type SendFeedback = (
  command: Extract<ClientCommand, { type: "chat.interruptMemory" | "chat.resumeInterrupted" }>,
) => Promise<void>

type RecoveryProps = {
  entry: MemoryInterruptEntry
  chatId: string
  disabled: boolean
  send: SendFeedback
  onFocusChange: (id: string, focused: boolean) => void
}
export function useRecoveryDraft(id: string | null) {
  const [text, setText] = useState("")
  const [removed, setRemoved] = useState<string[]>([])
  const [enforce, setEnforce] = useState(false)
  const [busy, setBusy] = useState(false)
  useLayoutEffect(() => {
    setText("")
    setRemoved([])
    setEnforce(false)
    setBusy(false)
  }, [id])
  return { text, setText, removed, setRemoved, enforce, setEnforce, busy, setBusy }
}
type RecoveryDraft = ReturnType<typeof useRecoveryDraft>
export function RecoveryActions({
  entry,
  chatId,
  disabled,
  send,
  onFocusChange,
  draft,
}: RecoveryProps & { draft: RecoveryDraft }) {
  const { colors } = useTheme()
  const { text, setText, removed, enforce, busy, setBusy } = draft
  const [error, setError] = useState("")
  const input = useRef<TextInput>(null)
  useEffect(() => {
    if (disabled) onFocusChange(entry.interruptId, false)
    return () => onFocusChange(entry.interruptId, false)
  }, [entry.interruptId, disabled, onFocusChange])
  useEffect(() => {
    if (Platform.OS !== "android" || disabled) return
    const sub = Keyboard.addListener("keyboardDidHide", () => {
      if (input.current?.isFocused()) input.current.blur()
    })
    return () => sub.remove()
  }, [disabled])
  const command = resumeCommand(chatId, entry, text, removed, enforce)
  async function resume() {
    if (disabled || busy || !command) return
    input.current?.blur()
    setBusy(true)
    setError("")
    try {
      await send(command)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not resume.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <View style={{ gap: 6, paddingTop: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Field
          inputRef={input}
          value={text}
          editable={!disabled && !busy}
          onChangeText={setText}
          onFocus={() => onFocusChange(entry.interruptId, true)}
          onBlur={() => onFocusChange(entry.interruptId, false)}
          placeholder="Correction for this run"
          accessibilityLabel="Correction for this run"
          style={{ flex: 1, minWidth: 0, maxHeight: 108 }}
        />
        <Action
          label="Resume"
          hint="Resume with correction"
          icon="arrow-forward"
          tone="solid"
          disabled={disabled || !command}
          loading={busy}
          press={() => void resume()}
        />
      </View>
      {error ? <Copy ink={colors.destructive}>{error}</Copy> : null}
    </View>
  )
}
export function RecoveryCard({
  resolution,
  dockedDraft,
  ...props
}: RecoveryProps & { resolution?: MemoryResolution; dockedDraft?: RecoveryDraft }) {
  const { entry } = props
  const { colors } = useTheme()
  const localDraft = useRecoveryDraft(entry.interruptId)
  const draft = dockedDraft ?? localDraft
  const disabled = props.disabled || draft.busy
  const { removed, setRemoved, enforce, setEnforce } = draft
  if (resolution)
    return (
      <Text style={[MOBILE_TYPOGRAPHY.footnote, { color: colors.mutedForeground }]}>
        Resumed after {entry.memoryId} · {resolution.selectedIds.length} retained
        {resolution.enforced ? " · Enforced for this run" : ""}
      </Text>
    )
  return (
    <Panel title="Interrupted reply" icon="stop-circle-outline">
      <Rail>
        <Chip id={entry.memoryId} />
        <Copy quiet small>
          Review before resuming
        </Copy>
      </Rail>
      {entry.quote ? (
        <Text selectable style={{ color: colors.mutedForeground }}>
          {entry.quote}
        </Text>
      ) : null}
      {entry.workingSet.map(({ id, cited }) => {
        const locked = enforce && id === entry.memoryId
        const selected = locked || !removed.includes(id)
        const use = entry.turnSettings?.expectedUses?.find((u) => u.id === id)?.expectedUse
        return (
          <Pressable
            key={id}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: selected, disabled: disabled || locked }}
            disabled={disabled || locked}
            onPress={() =>
              setRemoved((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
            }
            style={{
              padding: spacing.sm,
              backgroundColor: colors.sidebar,
              borderWidth: 1,
              borderRadius: radius.base,
              borderColor: selected ? colors.foreground : colors.border,
              gap: spacing.xs,
            }}
          >
            <Rail>
              <Chip id={id} inert />
              <Copy strong small>
                {selected ? "Keep" : "Removed"}
                {cited ? " · Cited" : ""}
              </Copy>
            </Rail>
            {use && selected ? (
              <Text style={[MOBILE_TYPOGRAPHY.label, { color: colors.mutedForeground }]}>{use}</Text>
            ) : null}
          </Pressable>
        )
      })}
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: enforce, disabled }}
        accessibilityLabel={`Enforce ${entry.memoryId} for this run`}
        disabled={disabled}
        onPress={() => setEnforce((v) => !v)}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}
      >
        <Ionicons
          name={enforce ? "checkbox" : "square-outline"}
          size={19}
          color={enforce ? colors.foreground : colors.mutedForeground}
        />
        <Copy small strong={enforce}>
          Enforce {entry.memoryId} for this run
        </Copy>
      </Pressable>
      {!dockedDraft ? <RecoveryActions {...props} draft={draft} /> : null}
    </Panel>
  )
}

function AuditRow({
  item,
  correction,
  chatId,
  turn,
  disabled,
  traceId,
}: {
  item: AuditItem
  correction?: TraceCorrection
  chatId: string
  turn?: number
  disabled: boolean
  traceId: string
}) {
  const desk = useLibrary()
  const { colors } = useTheme()
  const host = useHostStore((s) => s.credentials)
  const active = useRef<AbortController | null>(null)
  const [editing, setEditing] = useState(false)
  const [choice, setChoice] = useState<Verdict | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [done, setDone] = useState("")
  const [pending, setPending] = useState(false)
  const fix = auditFix(item, correction)
  const enabled = !disabled && !!host && !busy && item.correctionAllowed !== false && turn !== undefined
  useEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [host, chatId],
  )
  async function apply(action: "correct" | "undo" | "draft" | "enforce") {
    if (
      !host ||
      !enabled ||
      active.current ||
      useHostStore.getState().credentials !== host ||
      (action === "correct" && !choice)
    )
      return
    const controller = (active.current = new AbortController())
    setError("")
    setBusy(true)
    const id = item.id
    const sessionId = chatId
    const uri = encodeURIComponent(id)
    try {
      if (action === "draft" || action === "enforce") {
        const operationId = `control:audit-${action === "draft" ? "draft-fix" : "enforce"}:${id}:${createClientRequestId()}`
        if (action === "enforce") {
          const result = await postMemory<{ queued: string }>(
            host,
            "pay-attention",
            { id, sessionId, quote: item.quote, operationId },
            controller,
          )
          if (result.queued !== id) throw Error("No matching enforcement receipt.")
        } else {
          const result = await postMemory<{ id?: string }>(
            host,
            `${uri}/draft-revision`,
            { sessionId, operationId },
            controller,
          )
          if (!result.id) throw Error("No draft receipt.")
        }
        if (active.current === controller)
          setDone(action === "draft" ? "Draft ready for review" : "Enforced for the next run")
      } else {
        const label = action === "undo" ? null : choice
        const result = await postMemory<{ label: Verdict | null; transcriptPending?: boolean }>(
          host,
          `${uri}/trace-correction`,
          { sessionId, turn, label },
          controller,
        )
        if (result.label !== label) throw Error("No matching correction receipt.")
        if (active.current === controller) {
          setEditing(false)
          setPending(true)
        }
      }
    } catch (e) {
      if (active.current === controller) setError(e instanceof Error ? e.message : "Audit action failed.")
    } finally {
      if (active.current === controller) {
        setBusy(false)
        active.current = null
      }
    }
  }
  const reason = item.label === "not_applicable" ? (item.missing ?? item.note) : item.note
  const verdict = correction?.label ?? item.label
  return (
    <View style={{ gap: spacing.xs, borderTopWidth: 1, borderColor: colors.border, paddingTop: spacing.sm }}>
      <Rail>
        <Chip id={item.id} violation={verdict === "violated"} />
        <Copy
          strong
          ink={
            verdict === "violated"
              ? colors.destructive
              : verdict === "operational"
                ? colors.successForeground
                : colors.foreground
          }
        >
          {correction?.label ? "Your verdict: " : ""}
          {verdictNames[verdict]}
        </Copy>
        {item.cited ? (
          <Copy small quiet>
            Cited
          </Copy>
        ) : null}
      </Rail>
      {correction?.note ? <Copy small>{correction.note}</Copy> : null}
      {correction?.label ? (
        <Copy small quiet>
          Original verdict: {verdictNames[item.label]}
        </Copy>
      ) : null}
      {reason ? <Text style={{ color: colors.mutedForeground }}>{reason}</Text> : null}
      {item.quote || item.toolId ? (
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          {item.quote ? (
            <View style={{ flex: 1, borderLeftWidth: 2, borderLeftColor: colors.border, paddingLeft: 10 }}>
              <Copy selectable>{item.quote}</Copy>
            </View>
          ) : null}
          <Action
            icon="locate-outline"
            label="Where used"
            press={() => desk.open({ view: "evidence", item, traceId })}
          />
        </View>
      ) : null}
      {error ? <Text style={{ color: colors.destructive }}>{error}</Text> : null}
      {done ? <Text style={{ color: colors.successForeground }}>{done}</Text> : null}
      {pending ? (
        <Text style={{ color: colors.mutedForeground }}>Waiting for the host transcript...</Text>
      ) : item.correctionAllowed !== false && turn !== undefined ? (
        <Rail>
          {!editing && fix && !done ? (
            <Action
              label={fix === "enforce" ? "Enforce next run" : "Draft correction"}
              tone="outline"
              disabled={!enabled}
              press={() => void apply(fix)}
            />
          ) : null}
          {editing ? (
            <View style={{ gap: 6 }}>
              {(Object.keys(verdictNames) as Verdict[])
                .filter((key) => key !== item.label)
                .map((key) => (
                  <Button
                    shape="rounded"
                    key={key}
                    label={verdictNames[key]}
                    tone={key === choice ? "primary" : "secondary"}
                    disabled={!enabled}
                    size="compact"
                    onPress={() => setChoice(key)}
                  />
                ))}
              <Button
                shape="rounded"
                label="Save correction"
                size="compact"
                tone="primary"
                disabled={!enabled || !choice}
                onPress={() => void apply("correct")}
              />
              <Button
                shape="rounded"
                label="Cancel"
                size="compact"
                tone="secondary"
                disabled={busy}
                onPress={() => {
                  setEditing(false)
                  setChoice(null)
                }}
              />
            </View>
          ) : (
            <Action
              label={correction ? "Undo correction" : "Correct verdict"}
              disabled={!enabled}
              press={() => (correction ? void apply("undo") : setEditing(true))}
            />
          )}
        </Rail>
      ) : null}
    </View>
  )
}

export function AuditCard({
  trace,
  feedback,
  chatId,
  disabled,
  historical,
}: {
  trace: MemoryTraceEntry
  feedback: Feedback
  chatId: string
  disabled: boolean
  historical: boolean
}) {
  const { colors } = useTheme()
  const status = trace.status ?? "ok"
  const [expanded, setExpanded] = useState(false)
  if (historical && status === "ok" && trace.labels.length) {
    const counts = new Map<Verdict, number>()
    for (const item of trace.labels) {
      const verdict = feedback.corrections.get(correctionKey(trace.turn, item.id))?.label ?? item.label
      counts.set(verdict, (counts.get(verdict) ?? 0) + 1)
    }
    if (!expanded)
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: false }}
          onPress={() => setExpanded(true)}
          style={{ flexDirection: "row", alignItems: "center", gap: 9, minHeight: 44 }}
        >
          <Ionicons name="analytics-outline" size={17} color={colors.mutedForeground} />
          <Copy small strong>
            Memory impact
          </Copy>
          <View style={{ flex: 1 }}>
            <Copy small quiet>
              {Array.from(counts, ([v, n]) => `${n} ${verdictNames[v].toLowerCase()}`).join(" · ")}
            </Copy>
          </View>
          <Ionicons name="chevron-down" size={15} color={colors.mutedForeground} />
        </Pressable>
      )
  }
  const label = {
    pending: "Audit in progress...",
    empty: "No memory to audit.",
    failed: "Audit failed.",
    discarded: "Audit discarded.",
    ok: "",
  }[status]
  return (
    <Panel
      title="Memory impact"
      icon="analytics-outline"
      meta={trace.turn === undefined ? undefined : `Turn ${trace.turn}`}
    >
      {status !== "ok" ? (
        <Text style={{ color: colors.mutedForeground }}>{label}</Text>
      ) : (
        trace.labels.map((item) => {
          const c = feedback.corrections.get(correctionKey(trace.turn, item.id))
          return (
            <AuditRow
              key={JSON.stringify([item.id, c?._id])}
              item={item}
              correction={c}
              turn={trace.turn}
              chatId={chatId}
              disabled={disabled}
              traceId={trace._id}
            />
          )
        })
      )}
      {trace.dropped ? (
        <Text style={{ color: colors.mutedForeground }}>
          {trace.dropped} changed since this turn and were not rated.
        </Text>
      ) : null}
      {historical && expanded ? (
        <Action label="Collapse audit" icon="chevron-up" press={() => setExpanded(false)} />
      ) : null}
    </Panel>
  )
}
