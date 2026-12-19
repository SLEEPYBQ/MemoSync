import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  useWindowDimensions,
} from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { Ionicons } from "@expo/vector-icons"
import { useTheme } from "../../theme"
import { MOBILE_TYPOGRAPHY as type } from "../../lib/typography"
import { useHostStore } from "../../lib/hostStore"
import { hostBaseUrl } from "../../lib/pairing"
import {
  changeRequest,
  destination,
  isPastExpiry,
  memoryRequest,
  restoreMemoryPatch,
  stamp,
  type Item,
  type ItemEvent,
  type Change,
  type Scope,
} from "../../lib/memoryRequests"
import { findEvidence, memoryRecord, reopenTargets, transferReceiptKey, type Reopen } from "../../lib/memoryRecord"
import type { MemoryGateState } from "../../lib/chatState"
import type { TranscriptEntry, AuditItem } from "../../types"
import {
  Action,
  Chip,
  Copy,
  Field,
  Inset,
  Rail,
  Rule,
  ScopeBar,
  scopes,
  scopeNames,
  mono,
  useInk,
} from "./MemorySurface"

const MAX_TRANSFER_RECEIPTS = 200
const settledTransferReceipts = new Map<string, string>()

export type Page =
  | { view: "board" | "record" | "new" }
  | { view: "item"; id: string; quote?: string; stop?: () => void; anchor?: string }
  | { view: "evidence"; traceId: string; item: AuditItem }
export function useDesk(
  chatId: string,
  projectId: string | undefined,
  ready: boolean,
  version: string,
  record: TranscriptEntry[],
  transcript: TranscriptEntry[],
  gates: MemoryGateState,
  reopen: (target: Reopen) => Promise<void>,
  canReopen: boolean,
) {
  const host = useHostStore((s) => s.credentials)
  const [stack, setStack] = useState<Page[]>([])
  const page = stack[stack.length - 1]
  const open = useCallback(
    (page: Page) =>
      setStack((list) => (page.view === "board" || page.view === "record" ? [page] : [...list, page])),
    [],
  )
  const close = useCallback(() => setStack([]), [])
  const back = () => setStack((list) => list.slice(0, -1))
  const [items, setItems] = useState<Item[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [receiptVersion, setReceiptVersion] = useState(0)
  const read = useRef<AbortController | null>(null)
  const hostKey = host ? hostBaseUrl(host.host, host.port, host.secure) : ""
  const settledTransfer = useCallback(
    (transferId: string, suggestionKey: string) =>
      settledTransferReceipts.get(transferReceiptKey(hostKey, chatId, transferId, suggestionKey)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hostKey, chatId, receiptVersion],
  )
  const markTransferSettled = useCallback(
    (transferId: string, suggestionKey: string, label: string) => {
      const key = transferReceiptKey(hostKey, chatId, transferId, suggestionKey)
      if (settledTransferReceipts.size >= MAX_TRANSFER_RECEIPTS && !settledTransferReceipts.has(key)) {
        const oldest = settledTransferReceipts.keys().next().value
        if (oldest !== undefined) settledTransferReceipts.delete(oldest)
      }
      settledTransferReceipts.set(key, label)
      setReceiptVersion((v) => v + 1)
    },
    [hostKey, chatId],
  )
  const write = useRef<AbortController | null>(null)
  const reload = useCallback(async () => {
    if (!host || !ready || !projectId || host !== useHostStore.getState().credentials) return
    read.current?.abort()
    const request = (read.current = new AbortController())
    setLoading(true)
    setError("")
    try {
      const result = await memoryRequest<Item[]>(host, request, { path: "?syncFileRefs=false" })
      if (read.current !== request || host !== useHostStore.getState().credentials) return
      setItems(
        result.filter(
          (x) =>
            x.status !== "discarded" &&
            (x.scope === "personal" ||
              (x.scope === "project" && x.projectId === projectId) ||
              (x.scope === "session" && x.sessionId === chatId) ||
              (x.status === "candidate" && x.sessionId === chatId)),
        ),
      )
    } catch (err) {
      if (read.current === request) setError(err instanceof Error ? err.message : "Could not load memories.")
    } finally {
      if (read.current === request) {
        read.current = null
        setLoading(false)
      }
    }
  }, [chatId, projectId, host, ready])
  useEffect(() => {
    setItems([])
    setStack([])
    setError("")
    setBusy(false)
    setLoading(false)
    return () => {
      read.current?.abort()
      write.current?.abort()
      read.current = null
      write.current = null
    }
  }, [chatId, host, projectId])
  const shown = !!page
  useEffect(() => {
    if (ready && (version || shown)) void reload()
  }, [ready, version, shown, reload])
  async function change(input: Change, surface: "board" | "chat_gate" = "board") {
    if (!ready || !host || host !== useHostStore.getState().credentials || write.current || !projectId) return
    const request = (write.current = new AbortController())
    setBusy(true)
    setError("")
    try {
      const saved = await memoryRequest<{ id?: string }>(host, request, changeRequest(input, chatId, surface))
      if (write.current !== request || host !== useHostStore.getState().credentials) return
      await reload()
      return saved
    } catch (err) {
      if (write.current === request)
        setError(err instanceof Error ? err.message : "Review the current item and try again.")
    } finally {
      if (write.current === request) {
        write.current = null
        setBusy(false)
      }
    }
  }
  const targets = useMemo(() => reopenTargets(transcript, gates), [transcript, gates])
  const timeline = useMemo(() => memoryRecord(record), [record])
  const citations = useMemo(() => {
    const colors = new Map(timeline.scopes)
    for (const item of items) colors.set(item.id, item.scope)
    return { scopes: colors, inspect: (id: string) => open({ view: "item", id }) }
  }, [items, timeline, open])
  return {
    items,
    loading,
    busy,
    error,
    page,
    open,
    close,
    back,
    reload,
    change,
    citations,
    timeline,
    targets,
    reopen,
    canReopen,
    record,
    transcript,
    settledTransfer,
    markTransferSettled,
    chatId,
    projectId: projectId ?? "",
    disabled: !ready || busy || !!error,
    ready,
    host,
  }
}
export const DeskContext = createContext<ReturnType<typeof useDesk> | null>(null)
export function useLibrary() {
  const desk = useContext(DeskContext)
  if (!desk) throw Error("Missing memory desk")
  return desk
}
export function DeskError() {
  const d = useLibrary()
  const { colors: c } = useTheme()
  return d.error ? (
    <Inset>
      <Copy ink={c.destructive}>{d.error}</Copy>
      <Action
        label="Reload memories"
        icon="refresh-outline"
        press={() => void d.reload()}
        disabled={!d.ready}
      />
    </Inset>
  ) : null
}
function Board() {
  const d = useLibrary()
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState<Item["status"]>("active")
  const list = d.items.filter(
    (x) =>
      x.status === filter &&
      [x.content, x.detail, x.topic, x.id].some((s) => s?.toLowerCase().includes(query.trim().toLowerCase())),
  )
  const { colors: c } = useTheme()
  return (
    <>
      <Field
        placeholder="Search this workspace"
        accessibilityLabel="Search memories"
        multiline={false}
        value={query}
        onChangeText={setQuery}
      />
      <Rail>
        {(["active", "candidate", "archived"] as const).map((key) => (
          <Action
            key={key}
            label={key === "active" ? "Saved" : key === "candidate" ? "To review" : "Archived"}
            tone={key === filter ? "solid" : "quiet"}
            press={() => setFilter(key)}
          />
        ))}
      </Rail>
      {scopes.map((scope) => (
        <Lane key={scope} scope={scope} items={list.filter((x) => x.scope === scope)} />
      ))}
      {!list.length && !d.loading ? (
        <Copy quiet>
          {query
            ? "No memories match this search."
            : filter === "candidate"
              ? "No candidates to review."
              : filter === "active"
                ? "No saved memories here yet."
                : "No archived memories here."}
        </Copy>
      ) : null}
      <Rail>
        <Action
          label="New memory"
          icon="add"
          tone="solid"
          disabled={d.disabled}
          press={() => d.open({ view: "new" })}
        />
        <Action label="Refresh" icon="refresh-outline" loading={d.loading} press={() => void d.reload()} />
      </Rail>
      <Text style={[type.caption, { color: c.mutedForeground }]}>
        Personal memories and those for this project and conversation.
      </Text>
    </>
  )
}
function Lane({ scope, items }: { scope: Scope; items: Item[] }) {
  const d = useLibrary()
  const palette = useInk(scope)
  const { colors: c } = useTheme()
  if (!items.length) return null
  return (
    <View style={{ gap: 8 }}>
      <Rail>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: palette.ink }} />
        <Copy strong>{scopeNames[scope]}</Copy>
        <Copy small quiet>
          {items.length}
        </Copy>
      </Rail>
      {items.map((item) => (
        <Pressable
          key={item.id}
          accessibilityRole="button"
          accessibilityLabel={`Open ${item.id}: ${item.content}`}
          style={({ pressed }) => ({
            padding: 13,
            borderWidth: 1,
            borderColor: c.border,
            borderRadius: 11,
            gap: 8,
            backgroundColor: pressed ? c.muted : c.card,
          })}
          onPress={() => d.open({ view: "item", id: item.id })}
        >
          <Copy>{item.content}</Copy>
          <Rail>
            <Chip id={item.id} scope={scope} inert />
            <Copy small quiet>
              {item.topic || `v${item.version}`} · {item.usageCount}{" "}
              {item.usageCount === 1 ? "citation" : "citations"}
            </Copy>
            <View style={{ flex: 1 }} />
            <Ionicons name="chevron-forward" color={c.mutedForeground} size={15} />
          </Rail>
        </Pressable>
      ))}
    </View>
  )
}
function History({ item }: { item: Item }) {
  const d = useLibrary()
  const [events, setEvents] = useState<ItemEvent[] | null>(null)
  const [error, setError] = useState("")
  const [confirm, setConfirm] = useState<number>()
  useEffect(() => {
    if (!d.host) return
    const controller = new AbortController()
    let live = true
    memoryRequest<{ events: ItemEvent[] }>(d.host, controller, {
      path: `/${encodeURIComponent(item.id)}/history`,
    })
      .then((result) => {
        if (live) setEvents([...result.events].reverse())
      })
      .catch(() => {
        if (live) setError("History is unavailable. Reopen to retry.")
      })
    return () => {
      live = false
      controller.abort()
    }
  }, [item.id, item.version, d.host])
  if (error) return <Copy quiet>{error}</Copy>
  if (!events) return <ActivityIndicator />
  return (
    <>
      {events.length ? null : <Copy quiet>No history yet.</Copy>}
      {events.map((event) => (
        <Inset key={event.seq}>
          <Copy small strong>
            {event.kind} · {new Date(event.ts).toLocaleString()}
          </Copy>
          {event.snapshot ? (
            <>
              <Copy>{event.snapshot.content}</Copy>
              {event.snapshot.detail ? (
                <Copy quiet small>
                  {event.snapshot.detail}
                </Copy>
              ) : null}
              <Copy small quiet>
                {event.snapshot.scope} · {event.snapshot.status}
              </Copy>
              {event.snapshot.status === "active" && !item.team && item.status !== "candidate" ? (
                <Rail>
                  <Action
                    label={confirm === event.seq ? "Confirm restore" : "Restore this version"}
                    icon="time-outline"
                    disabled={d.disabled}
                    press={() => {
                      if (confirm !== event.seq) setConfirm(event.seq)
                      else
                        void d.change({ action: "revert", item, toSeq: event.seq }).then((saved) => {
                          if (saved) d.back()
                        })
                    }}
                  />
                  {confirm === event.seq ? (
                    <Action label="Cancel" press={() => setConfirm(undefined)} />
                  ) : null}
                </Rail>
              ) : null}
            </>
          ) : null}
        </Inset>
      ))}
    </>
  )
}
export function EditItem({
  item,
  finish,
  surface = "board",
}: {
  item?: Item
  finish: () => void
  surface?: "board" | "chat_gate"
}) {
  const d = useLibrary()
  const [content, setContent] = useState(item?.content ?? "")
  const [detail, setDetail] = useState(item?.detail ?? "")
  const [scope, setScope] = useState<Scope>(item?.scope ?? "project")
  const [confirm, setConfirm] = useState(false)
  const candidate = item?.status === "candidate"
  const sensitive = !!(candidate && item?.sensitive)
  const fields = {
    content: content.trim(),
    detail: detail.trim(),
    ...destination(scope, d.projectId, d.chatId),
  }
  async function save() {
    const result = await d.change(
      item
        ? { action: "edit", item, data: { ...fields, ...(candidate ? { status: "active" } : {}) } }
        : { action: "create", data: fields },
      sensitive ? "board" : surface,
    )
    if (result) finish()
  }
  return (
    <>
      {item?.revisionOf ? (
        <Inset>
          <Copy small quiet>
            Replaces {item.revisionOf.id} on acceptance
          </Copy>
          <Copy>{item.revisionOf.content}</Copy>
        </Inset>
      ) : null}
      {sensitive ? (
        <Inset scope="candidate">
          <Copy strong>Review sensitive content</Copy>
          <Copy small>Remove private details before accepting. The edited text will replace this draft.</Copy>
        </Inset>
      ) : null}
      <Field
        accessibilityLabel="Memory content"
        placeholder="What should the agent remember?"
        value={content}
        onChangeText={setContent}
        editable={!d.busy}
      />
      <Field
        accessibilityLabel="Memory detail"
        placeholder="Additional detail (optional)"
        value={detail}
        onChangeText={setDetail}
        editable={!d.busy}
      />
      <ScopeBar value={scope} onChange={setScope} />
      {scope === "personal" && item?.scope !== "personal" ? (
        <Copy small quiet>
          Available to all projects.
        </Copy>
      ) : null}
      {confirm ? (
        <Inset scope="candidate">
          <Copy>{sensitive ? "Permanently discard this private draft?" : "Dismiss this candidate?"}</Copy>
          <Rail end>
            <Action label="Cancel" press={() => setConfirm(false)} />
            <Action
              label="Confirm dismissal"
              tone="warn"
              disabled={d.disabled}
              press={() => {
                if (item)
                  void d.change({ action: "dismiss", item }, surface).then((saved) => {
                    if (saved) finish()
                  })
              }}
            />
          </Rail>
        </Inset>
      ) : (
        <Rail end>
          {candidate ? (
            <Action label="Dismiss" tone="warn" disabled={d.disabled} press={() => setConfirm(true)} />
          ) : null}
          <Action
            icon="checkmark"
            label={candidate ? "Accept" : "Save"}
            tone="solid"
            disabled={d.disabled || !content.trim() || (sensitive && item?.content.trim() === content.trim())}
            press={() => void save()}
          />
        </Rail>
      )}
    </>
  )
}
function Details({ item, page }: { item?: Item; page: Extract<Page, { view: "item" }> }) {
  const d = useLibrary()
  const [mode, setMode] = useState<"view" | "edit" | "history">("view")
  return (
    <>
      <Rail>
        <Chip id={page.id} scope={item?.scope} inert />
        {item ? (
          <>
            <Copy small quiet>
              {scopeNames[item.scope]} · {item.status} · v{item.version}
            </Copy>
            {item.team ? (
              <Copy small quiet>
                Team
              </Copy>
            ) : null}
          </>
        ) : null}
      </Rail>
      {item ? (
        mode === "edit" ? (
          <>
            <EditItem item={item} finish={() => setMode("view")} />
            <Action label="Cancel" disabled={d.busy} press={() => setMode("view")} />
          </>
        ) : mode === "history" ? (
          <>
            <Action label="Back to details" icon="arrow-back" press={() => setMode("view")} />
            <History item={item} />
          </>
        ) : (
          <>
            <Copy selectable strong>
              {item.content}
            </Copy>
            {item.detail ? (
              <Copy selectable quiet>
                {item.detail}
              </Copy>
            ) : null}
            <Copy quiet small>
              {item.usageCount} {item.usageCount === 1 ? "citation" : "citations"} · Updated{" "}
              {new Date(item.updatedAt).toLocaleDateString()}
              {item.expiresAt
                ? ` · ${isPastExpiry(item.expiresAt) ? "Expired" : "Expires"} ${new Date(item.expiresAt).toLocaleDateString()}`
                : ""}
            </Copy>
          </>
        )
      ) : d.loading ? null : (
        <Copy quiet>This item is not in the current workspace.</Copy>
      )}
      {page.quote && mode === "view" ? (
        <Inset>
          <Copy small quiet>
            In this reply
          </Copy>
          <Copy selectable>{page.quote}</Copy>
          {page.stop ? (
            <Rail end>
              <Action label="Keep running" disabled={d.busy} press={d.close} />
              <Action
                label="Stop at this memory"
                icon="stop"
                tone="warn"
                disabled={!d.ready || d.busy}
                press={() => {
                  d.close()
                  page.stop?.()
                }}
              />
            </Rail>
          ) : null}
        </Inset>
      ) : null}
      {item && mode === "view" ? (
        <>
          <Rule />
          <Rail>
            {!item.team ? (
              <Action
                label={item.status === "candidate" ? "Review" : "Edit"}
                icon="pencil-outline"
                tone="outline"
                disabled={d.disabled}
                press={() => setMode("edit")}
              />
            ) : null}
            <Action label="History" icon="time-outline" tone="outline" press={() => setMode("history")} />
            {item.status === "active" ? (
              <Action
                label="Archive"
                icon="archive-outline"
                disabled={d.disabled}
                press={() =>
                  void d.change({
                    action: "edit",
                    item,
                    data: { status: "archived" },
                  })
                }
              />
            ) : item.status === "archived" ? (
              isPastExpiry(item.expiresAt) ? (
                <>
                  <Action
                    label="Restore 7d"
                    icon="time-outline"
                    tone="outline"
                    disabled={d.disabled}
                    press={() =>
                      void d.change({
                        action: "edit",
                        item,
                        data: restoreMemoryPatch(item, "extend"),
                      })
                    }
                  />
                  <Action
                    label="Restore forever"
                    icon="refresh-outline"
                    disabled={d.disabled}
                    press={() =>
                      void d.change({
                        action: "edit",
                        item,
                        data: restoreMemoryPatch(item, "forever"),
                      })
                    }
                  />
                </>
              ) : (
                <Action
                  label="Restore"
                  icon="archive-outline"
                  disabled={d.disabled}
                  press={() =>
                    void d.change({
                      action: "edit",
                      item,
                      data: restoreMemoryPatch(item),
                    })
                  }
                />
              )
            ) : null}
          </Rail>
        </>
      ) : null}
    </>
  )
}
const icons = {
  Evolution: "git-branch-outline",
  Selection: "library-outline",
  Execution: "chatbubble-outline",
  Impact: "analytics-outline",
} as const
function RecordList() {
  const d = useLibrary()
  const { colors: c } = useTheme()
  const rows = d.timeline.rows
  const groups = new Map<number | undefined, typeof rows>()
  for (const row of rows) {
    const group = groups.get(row.turn)
    if (group) group.push(row)
    else groups.set(row.turn, [row])
  }
  if (!rows.length) return <Copy quiet>The first memory decision will appear here.</Copy>
  return (
    <>
      {Array.from(groups, ([turn, events]) => (
        <View key={turn ?? "earlier"} style={{ gap: 10 }}>
          <Rail>
            <Copy small strong>
              {turn === undefined ? "Earlier activity" : `Turn ${turn}`}
            </Copy>
            <View style={{ flex: 1, height: 1, backgroundColor: c.border }} />
          </Rail>
          <View
            style={{
              backgroundColor: c.card,
              borderWidth: 1,
              borderRadius: 14,
              borderColor: c.border,
              paddingHorizontal: 14,
            }}
          >
            {events.map((row, i) => {
              const repeat = events[i - 1]?.stage === row.stage
              const target = d.targets.get(row.key)
              return (
                <View key={row.key}>
                  {i && !repeat ? <Rule /> : null}
                  <View
                    style={{ flexDirection: "row", gap: 11, paddingTop: repeat ? 0 : 14, paddingBottom: 12 }}
                  >
                    <View style={{ width: 18 }}>
                      {!repeat ? (
                        <Ionicons
                          name={icons[row.stage]}
                          color={row.stage === "Impact" ? c.logo : c.mutedForeground}
                          size={17}
                        />
                      ) : null}
                    </View>
                    <View style={{ gap: 7, flex: 1 }}>
                      {!repeat ? <Copy strong>{row.stage}</Copy> : null}
                      <Rail>
                        <Copy small quiet>
                          {row.label}
                        </Copy>
                        {row.ids
                          .filter((id) => !row.notes?.some((note) => note.id === id))
                          .map((id) => (
                            <Chip key={id} id={id} />
                          ))}
                      </Rail>
                      {target ? (
                        <Rail>
                          <Action
                            icon="arrow-undo-outline"
                            label={`Reopen ${{ proposals: "candidates", transfer: "transfer", checkup: "checkup" }[target.from]}`}
                            disabled={d.disabled || !d.canReopen}
                            press={() => {
                              d.close()
                              void d.reopen(target)
                            }}
                          />
                        </Rail>
                      ) : null}
                      {(row.notes ?? []).map((note, index) => {
                        const item = row.audit?.labels[index]
                        return (
                          <View key={index} style={{ gap: 4 }}>
                            {note.id ? (
                              <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
                                <Chip id={note.id} />
                                <View style={{ flex: 1 }}>
                                  <Copy small={!item}>{note.text}</Copy>
                                </View>
                              </View>
                            ) : (
                              <Copy small>{note.text}</Copy>
                            )}
                            {item && (item.quote || item.toolId) ? (
                              <Rail>
                                <Action
                                  icon="locate-outline"
                                  hint={`Where used: ${item.id}`}
                                  label="Where used"
                                  press={() => d.open({ view: "evidence", item, traceId: row.key })}
                                />
                              </Rail>
                            ) : null}
                          </View>
                        )
                      })}
                    </View>
                  </View>
                </View>
              )
            })}
          </View>
        </View>
      ))}
    </>
  )
}
function Evidence({ page }: { page: Extract<Page, { view: "evidence" }> }) {
  const d = useLibrary()
  const { colors: c } = useTheme()
  const evidence = findEvidence(d.transcript, page.traceId, page.item, d.record)
  const quote = page.item.quote
  const value = evidence?.text ?? ""
  const offset = quote ? value.indexOf(quote) : -1
  return (
    <>
      <Rail>
        <Chip id={page.item.id} />
        <Copy quiet small>
          {evidence?.source ?? "Source not loaded"}
        </Copy>
      </Rail>
      {page.item.toolId ? (
        <Copy quiet small selectable>
          Tool · {page.item.toolId}
        </Copy>
      ) : null}
      {quote ? (
        <Inset scope="candidate">
          <Copy small strong>
            Audit excerpt
          </Copy>
          <Copy selectable>{quote}</Copy>
        </Inset>
      ) : null}
      {evidence ? (
        <>
          <Rule />
          <Text
            selectable
            style={[type.label, { color: c.foreground, fontFamily: page.item.toolId ? mono : undefined }]}
          >
            {offset < 0 || !quote ? (
              value
            ) : (
              <>
                {value.slice(0, offset)}
                <Text style={{ backgroundColor: c.accent, fontWeight: "700" }}>{quote}</Text>
                {value.slice(offset + quote.length)}
              </>
            )}
          </Text>
        </>
      ) : (
        <Copy quiet>
          Load earlier messages to look for this source. The excerpt alone is not a verified result.
        </Copy>
      )}
    </>
  )
}
export function MemoryDesk() {
  const d = useLibrary()
  const page = d.page
  const { colors: c } = useTheme()
  const insets = useSafeAreaInsets()
  const { height } = useWindowDimensions()
  if (!page) return null
  const item = page.view === "item" ? d.items.find((x) => x.id === page.id) : undefined
  const tabs = page.view === "board" || page.view === "record"
  const name = {
    board: "Memory Board",
    record: "Memory Record",
    new: "New memory",
    item: "Memory",
    evidence: "Where used",
  }[page.view]
  return (
    <Modal
      visible
      transparent
      animationType="slide"
      onRequestClose={() => {
        if (!d.busy) d.back()
      }}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={{
          flex: 1,
          backgroundColor: "rgba(23,20,17,0.36)",
          justifyContent: "flex-end",
          paddingTop: tabs ? (Platform.OS === "ios" ? insets.top : 0) + 8 : 0,
        }}
      >
        <Pressable
          disabled={d.busy}
          accessibilityLabel="Close memory panel"
          onPress={d.close}
          style={{ flex: 1 }}
        />
        <View
          accessibilityViewIsModal
          style={{
            height: tabs ? "100%" : undefined,
            maxHeight: tabs ? "100%" : height - insets.top - 8,
            borderTopLeftRadius: 22,
            borderTopRightRadius: 22,
            backgroundColor: c.background,
            paddingBottom: Math.max(insets.bottom, 12),
            paddingLeft: insets.left,
            paddingRight: insets.right,
            flexShrink: 1,
          }}
        >
          <View
            style={{
              alignSelf: "center",
              width: 34,
              height: 4,
              borderRadius: 4,
              marginTop: 9,
              backgroundColor: c.border,
            }}
          />
          <View
            style={{
              paddingHorizontal: 16,
              flexDirection: "row",
              gap: 9,
              alignItems: "center",
              minHeight: 56,
            }}
          >
            {tabs ? (
              <Ionicons
                name={page.view === "board" ? "library-outline" : "time-outline"}
                size={20}
                color={c.foreground}
              />
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Back"
                hitSlop={10}
                disabled={d.busy}
                onPress={d.back}
              >
                <Ionicons name="chevron-back" size={20} color={c.foreground} />
              </Pressable>
            )}
            <Text accessibilityRole="header" style={[type.headline, { flex: 1, color: c.foreground }]}>
              {name}
            </Text>
            {tabs ? (
              <Action
                label={page.view === "record" ? "Board" : "Record"}
                icon={page.view === "record" ? "library-outline" : "time-outline"}
                tone="outline"
                press={() => d.open({ view: page.view === "record" ? "board" : "record" })}
              />
            ) : null}
            <Pressable
              accessibilityLabel="Close"
              accessibilityRole="button"
              disabled={d.busy}
              hitSlop={8}
              onPress={d.close}
              style={{ padding: 6, backgroundColor: c.muted, borderRadius: 16 }}
            >
              <Ionicons name="close" size={18} color={c.mutedForeground} />
            </Pressable>
          </View>
          <Rule />
          <ScrollView
            key={page.view === "item" ? page.id : page.view}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ padding: 16, gap: 12 }}
          >
            {!d.ready ? <Copy quiet>Waiting for the host.</Copy> : null}
            {d.loading || d.busy ? <ActivityIndicator color={c.mutedForeground} /> : null}
            <DeskError />
            {page.view === "board" ? (
              <Board />
            ) : page.view === "record" ? (
              <RecordList />
            ) : page.view === "new" ? (
              <EditItem finish={d.back} />
            ) : page.view === "item" ? (
              <Details key={item ? stamp(item) : page.id} item={item} page={page} />
            ) : page.view === "evidence" ? (
              <Evidence page={page} />
            ) : null}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  )
}
