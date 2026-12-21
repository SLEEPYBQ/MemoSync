import React, { useEffect, useMemo, useRef, useState } from "react"
import { Image, Pressable, SectionList, StyleSheet, Text, View } from "react-native"
import type { NativeStackScreenProps } from "@react-navigation/native-stack"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { Ionicons } from "@expo/vector-icons"
import { radius, spacing, useTheme } from "../theme"
import { ScreenHeader } from "../components/ScreenHeader"
import { horizontalContentInset } from "../lib/layout"
import { paneInsets, useLayoutEdges } from "../lib/layoutEdges"
import { MOBILE_TYPOGRAPHY } from "../lib/typography"
import { getSocket, type SocketStatus } from "../lib/socket"
import { useHostStore } from "../lib/hostStore"
import { filterProjectSections, mobileEngines, type MobileEngine, type ProjectFilter } from "../lib/chatState"
import { ListRow } from "../components/ui/ListRow"
import { Action } from "../features/threads/MemorySurface"
import { StatusPill, type StatusPillTone } from "../components/StatusPill"
import type {
  ChatActivityStatus,
  LocalProjectsSnapshot,
  SidebarChatRow,
  SidebarData,
} from "../types"
import type { RootStackParamList } from "../navigation"

type Props = {
  navigation: Pick<NativeStackScreenProps<RootStackParamList, "Projects">["navigation"], "navigate" | "isFocused">
}

interface ChatListItem {
  chatId: string
  title: string
  status: ChatActivityStatus
  unread: boolean
  provider: string | null
  lastMessageAt?: number
}

interface ProjectSection {
  key: string
  title: string
  localPath: string
  projectId?: string
  data: ChatListItem[]
}

function isBusy(status: ChatActivityStatus): boolean {
  return status === "running" || status === "starting" || status === "previewing_memory"
}

function statusLabel(status: ChatActivityStatus): string {
  switch (status) {
    case "running":
      return "Working"
    case "starting":
      return "Starting"
    case "previewing_memory":
      return "Preparing"
    case "waiting_for_user":
      return "Waiting"
    case "failed":
      return "Failed"
    default:
      return "Idle"
  }
}

function statusTone(status: ChatActivityStatus): StatusPillTone {
  if (isBusy(status)) return "success"
  if (status === "waiting_for_user") return "warning"
  if (status === "failed") return "danger"
  return "neutral"
}

function statusDotColor(status: ChatActivityStatus, colors: ReturnType<typeof useTheme>["colors"]): string {
  if (isBusy(status)) return colors.success
  if (status === "waiting_for_user") return colors.logo
  if (status === "failed") return colors.destructive
  return colors.mutedIcon
}

function formatChatTime(timestamp: number | undefined): string {
  if (!timestamp) return ""
  const date = new Date(timestamp)
  const now = new Date()
  const startOfDay = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const dayDelta = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000)
  const hours = date.getHours()
  const minutes = String(date.getMinutes()).padStart(2, "0")
  const hour12 = hours % 12 === 0 ? 12 : hours % 12
  const meridiem = hours >= 12 ? "PM" : "AM"
  if (dayDelta === 0) return `${hour12}:${minutes} ${meridiem}`
  if (dayDelta === 1) return "Yesterday"
  if (dayDelta > 1 && dayDelta < 7) return `${dayDelta} days ago`
  return `${date.getMonth() + 1}/${date.getDate()}/${String(date.getFullYear()).slice(-2)}`
}

function chatDescription(chat: ChatListItem): string | undefined {
  const pieces = [
    chat.provider ? (mobileEngines[chat.provider as MobileEngine] ?? chat.provider) : "",
    formatChatTime(chat.lastMessageAt),
  ].filter(Boolean)
  return pieces.length ? pieces.join(" · ") : undefined
}

function chatAccessibilityLabel(chat: ChatListItem): string {
  const pieces = [
    chat.title || "Untitled chat",
    chat.unread ? "Unread" : undefined,
    statusLabel(chat.status),
    chatDescription(chat),
  ].filter((piece): piece is string => Boolean(piece))
  return pieces.join(", ")
}

function SectionPath({ path, colors }: { path: string; colors: ReturnType<typeof useTheme>["colors"] }) {
  const parts = path.split(/[\\/]+/).filter(Boolean)
  const separator = path.includes("\\") ? "\\" : "/"
  const label = parts.length > 2 ? `…${separator}${parts.slice(-2).join(separator)}` : path
  return (
    <Text
      accessibilityLabel={path}
      style={[styles.sectionPath, { color: colors.mutedForeground }]}
      numberOfLines={1}
      ellipsizeMode="middle"
    >
      {label}
    </Text>
  )
}

/**
 * Project + chat list, kept live by subscribing the `sidebar` and
 * `local-projects` topics. Busy/idle pills update in place as the host pushes
 * fresh snapshots — no manual refresh.
 */
export function ProjectsScreen({ navigation }: Props) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const contentInset = horizontalContentInset(paneInsets(insets, useLayoutEdges()), spacing.lg)
  const credentials = useHostStore((s) => s.credentials)
  const [sidebar, setSidebar] = useState<SidebarData | null>(null)
  const [localProjects, setLocalProjects] = useState<LocalProjectsSnapshot | null>(null)
  const [socketStatus, setSocketStatus] = useState<SocketStatus>("disconnected")
  const creatingRef = useRef(false)
  const [creating, setCreating] = useState<string | null>(null)
  const [createError, setCreateError] = useState("")
  async function createChat(projectId: string) {
    const socket = getSocket()
    if (
      !socket ||
      socket.getStatus() !== "connected" ||
      creatingRef.current ||
      useHostStore.getState().credentials !== credentials
    )
      return
    creatingRef.current = true
    setCreating(projectId)
    setCreateError("")
    try {
      const result = await socket.command<{ chatId: string }>({ type: "chat.create", projectId })
      if (!result?.chatId) throw Error("No chat receipt")
      if (getSocket() === socket && navigation.isFocused())
        navigation.navigate("Chat", { chatId: result.chatId, title: "New Chat" })
    } catch {
      if (getSocket() === socket)
        setCreateError("Could not confirm chat creation. Check the list before retrying.")
    } finally {
      creatingRef.current = false
      setCreating(null)
    }
  }

  useEffect(() => {
    const socket = getSocket()
    if (!socket) return
    const offStatus = socket.onStatus(setSocketStatus)
    const unsubSidebar = socket.subscribe<SidebarData>({ type: "sidebar" }, (value) => {
      if (value) setSidebar(value)
    })
    const unsubProjects = socket.subscribe<LocalProjectsSnapshot>({ type: "local-projects" }, (value) => {
      if (value) setLocalProjects(value)
    })
    return () => {
      offStatus()
      unsubSidebar()
      unsubProjects()
    }
  }, [credentials])

  const sections = useMemo<ProjectSection[]>(() => {
    if (!sidebar) return []
    const result: ProjectSection[] = sidebar.projectGroups.map((group) => {
      const chats: SidebarChatRow[] = [
        ...group.chats,
        ...(group.previewChats ?? []),
        ...(group.olderChats ?? []),
      ]
      // De-duplicate: a chat may appear in both `chats` and the preview/older windows.
      const seen = new Set<string>()
      const rows: ChatListItem[] = []
      for (const chat of chats) {
        if (seen.has(chat.chatId)) continue
        seen.add(chat.chatId)
        rows.push({
          chatId: chat.chatId,
          title: chat.title,
          status: chat.status,
          unread: chat.unread,
          provider: chat.provider,
          lastMessageAt: chat.lastMessageAt,
        })
      }
      return {
        key: group.groupKey,
        projectId: group.groupKey,
        title: group.sidebarTitle ?? group.title ?? group.realTitle,
        localPath: group.localPath,
        data: rows,
      }
    })
    // Local discovery can know about a project before it has any chats; the
    // sidebar only carries projects with chat rows. Keep those discovered or
    // saved projects visible instead of silently dropping them.
    const representedPaths = new Set(result.map((section) => section.localPath))
    for (const project of localProjects?.projects ?? []) {
      if (representedPaths.has(project.localPath)) continue
      result.push({
        key: `local:${project.localPath}`,
        title: project.title,
        localPath: project.localPath,
        data: [],
      })
    }
    return result
  }, [sidebar, localProjects])

  const [filter, setFilter] = useState<ProjectFilter>("all")
  const waiting = useMemo(() => filterProjectSections(sections, "waiting"), [sections])
  const unread = useMemo(() => filterProjectSections(sections, "unread"), [sections])
  const visibleSections = filter === "waiting" ? waiting : filter === "unread" ? unread : sections
  const tabs = [
    { id: "all", label: "All", count: 0 },
    { id: "waiting", label: "Needs you", count: waiting.reduce((n, s) => n + s.data.length, 0) },
    { id: "unread", label: "Unread", count: unread.reduce((n, s) => n + s.data.length, 0) },
  ] as const

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title={localProjects?.machine.displayName ?? "MemoSync"}
        right={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Settings"
            onPress={() => navigation.navigate("Settings")}
            hitSlop={10}
            style={({ pressed }) => [styles.headerButton, pressed && styles.headerButtonPressed]}
          >
            <Ionicons name="settings-outline" size={21} color={colors.mutedForeground} />
          </Pressable>
        }
      />
      {socketStatus !== "connected" ? (
        <View style={styles.connectionRow}>
          <StatusPill
            label={socketStatus === "connecting" ? "Connecting to host" : "Connection lost — retrying"}
            tone={socketStatus === "connecting" ? "info" : "warning"}
            size="compact"
          />
        </View>
      ) : null}

      {sidebar ? (
        <View style={[styles.filterBar, contentInset, { borderBottomColor: colors.border }]}>
          {tabs.map((tab) => {
            const selected = filter === tab.id
            return (
              <Pressable
                key={tab.id}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => setFilter(tab.id)}
                style={[styles.filterTab, { borderBottomColor: selected ? colors.logo : "transparent" }]}
              >
                <Text
                  style={[
                    MOBILE_TYPOGRAPHY.footnote,
                    {
                      color: selected ? colors.foreground : colors.mutedForeground,
                      fontWeight: selected ? "600" : "400",
                    },
                  ]}
                >
                  {tab.label}
                  {tab.count ? ` ${tab.count}` : ""}
                </Text>
              </Pressable>
            )
          })}
        </View>
      ) : null}

      {createError ? (
        <View style={styles.connectionRow}>
          <Text style={[MOBILE_TYPOGRAPHY.footnote, { color: colors.destructive }]}>{createError}</Text>
        </View>
      ) : null}

      <SectionList
        key={filter}
        sections={visibleSections}
        keyExtractor={(item) => item.chatId}
        stickySectionHeadersEnabled={false}
        contentContainerStyle={
          visibleSections.length === 0
            ? styles.emptyContainer
            : [styles.listContent, { paddingBottom: Math.max(insets.bottom, spacing.xxl) }]
        }
        ListEmptyComponent={
          filter !== "all" && sidebar ? (
            <View style={styles.emptyInner}>
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>
                {filter === "waiting" ? "No pending reviews" : "All caught up"}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => setFilter("all")}
                style={({ pressed }) => [styles.showAllButton, pressed && styles.headerButtonPressed]}
              >
                <Text style={[MOBILE_TYPOGRAPHY.footnote, { color: colors.focus }]}>Show all chats</Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.emptyInner}>
              <Image
                source={require("../../assets/memosync-icon.png")}
                style={styles.emptyIcon}
                resizeMode="contain"
              />
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>
                {sidebar ? "No chats yet" : "Loading projects"}
              </Text>
              <Text style={[styles.emptyBody, { color: colors.mutedForeground }]}>
                {sidebar
                  ? "Start a chat on your computer and it will appear here."
                  : "Reading the project list from your MemoSync host."}
              </Text>
            </View>
          )
        }
        renderSectionHeader={({ section }) => (
          <View style={[styles.sectionHeader, { marginLeft: contentInset.paddingLeft, marginRight: contentInset.paddingRight }]}>
            <View style={styles.sectionTitleRow}>
              <Ionicons name="folder-outline" size={17} color={colors.sectionTitle} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text
                  style={[MOBILE_TYPOGRAPHY.bodySmall, { color: colors.foreground, fontWeight: "600" }]}
                  numberOfLines={1}
                >
                  {section.title}
                </Text>
                <SectionPath path={section.localPath} colors={colors} />
              </View>
              {filter === "all" && section.projectId ? (
                <Action
                  label="New chat"
                  icon="add"
                  tone="outline"
                  hint={`New chat in ${section.title}`}
                  disabled={socketStatus !== "connected" || !!creating}
                  loading={creating === section.projectId}
                  press={() => void createChat(section.projectId!)}
                />
              ) : null}
            </View>
          </View>
        )}
        renderSectionFooter={({ section }) =>
          section.data.length === 0 ? (
            <View style={[styles.rowOuter, { marginLeft: contentInset.paddingLeft, marginRight: contentInset.paddingRight }]}>
              <Text style={[styles.emptySectionText, { color: colors.mutedForeground }]}>
                {section.projectId
                  ? "No chats yet."
                  : "Open this folder in MemoSync on the host to start a chat."}
              </Text>
            </View>
          ) : null
        }
        renderItem={({ item, index, section }) => {
          const first = index === 0
          const last = index === section.data.length - 1
          return (
            <View style={[styles.rowOuter, { marginLeft: contentInset.paddingLeft, marginRight: contentInset.paddingRight }]}>
              <ListRow
                label={item.title || "Untitled chat"}
                description={chatDescription(item)}
                leading={
                  <View style={[styles.chatIconWell, { backgroundColor: colors.secondary }]}>
                    <Ionicons name="chatbubble-outline" size={13} color={colors.mutedForeground} />
                    <View
                      style={[
                        styles.statusDot,
                        { backgroundColor: statusDotColor(item.status, colors), borderColor: colors.card },
                      ]}
                    />
                  </View>
                }
                accessory={
                  <>
                    {item.unread ? (
                      <View style={[styles.unreadDot, { backgroundColor: colors.focus }]} />
                    ) : null}
                    {item.status !== "idle" ? (
                      <StatusPill
                        label={statusLabel(item.status)}
                        tone={statusTone(item.status)}
                        size="compact"
                        showDot={false}
                      />
                    ) : null}
                  </>
                }
                accessibilityLabel={chatAccessibilityLabel(item)}
                onPress={() => navigation.navigate("Chat", { chatId: item.chatId, title: item.title })}
                style={[
                  styles.groupedRow,
                  {
                    borderColor: colors.border,
                    borderTopLeftRadius: first ? radius.lg : 0,
                    borderTopRightRadius: first ? radius.lg : 0,
                    borderBottomLeftRadius: last ? radius.lg : 0,
                    borderBottomRightRadius: last ? radius.lg : 0,
                    borderTopWidth: first ? StyleSheet.hairlineWidth : 0,
                  },
                ]}
              />
            </View>
          )
        }}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  headerButton: {
    width: 34,
    height: 34,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.full,
  },
  headerButtonPressed: {
    opacity: 0.55,
  },
  connectionRow: {
    alignItems: "center",
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs,
  },
  filterBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  filterTab: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: spacing.sm,
    borderBottomWidth: 2,
  },
  showAllButton: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: spacing.md,
  },
  listContent: {
    paddingTop: spacing.xs,
    paddingBottom: spacing.xxl,
  },
  sectionHeader: {
    marginTop: spacing.xl,
    marginBottom: spacing.sm,
    gap: spacing.xxs,
  },
  sectionTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  sectionPath: {
    ...MOBILE_TYPOGRAPHY.caption,
  },
  rowOuter: {},
  emptySectionText: {
    ...MOBILE_TYPOGRAPHY.footnote,
    paddingVertical: spacing.sm,
  },
  groupedRow: {
    borderWidth: StyleSheet.hairlineWidth,
  },
  unreadDot: {
    width: 8,
    height: 8,
    borderRadius: radius.full,
  },
  chatIconWell: {
    width: 24,
    height: 24,
    borderRadius: radius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  statusDot: {
    position: "absolute",
    right: -1,
    bottom: -1,
    width: 9,
    height: 9,
    borderRadius: radius.full,
    borderWidth: 2,
  },
  emptyContainer: {
    flex: 1,
  },
  emptyInner: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.xxl,
    gap: spacing.sm,
  },
  emptyIcon: {
    width: 58,
    height: 58,
    marginBottom: spacing.sm,
    opacity: 0.92,
  },
  emptyTitle: {
    ...MOBILE_TYPOGRAPHY.headline,
  },
  emptyBody: {
    ...MOBILE_TYPOGRAPHY.bodySmall,
    textAlign: "center",
    maxWidth: 290,
  },
})
