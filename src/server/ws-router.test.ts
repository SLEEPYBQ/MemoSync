import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { TerminalEvent } from "../shared/protocol"
import type { AppSettingsSnapshot, KeybindingsSnapshot, LlmProviderSnapshot, PendingToolSnapshot, TranscriptEntry, UpdateSnapshot } from "../shared/types"
import { PROTOCOL_VERSION } from "../shared/types"
import { createEmptyState } from "./events"
import {
  assertSafeSkillId,
  assertSafeSkillSource,
  buildInstallSkillCommand,
  buildUninstallSkillCommand,
  createSerialExecutor,
  createWsRouter,
  listInstalledSkills,
  parseInstalledSkillsLock,
} from "./ws-router"

describe("snapshot broadcast ordering", () => {
  test("does not start a newer broadcast until the previous one settles", async () => {
    const enqueue = createSerialExecutor()
    const events: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const first = enqueue(async () => {
      events.push("first:start")
      await firstGate
      events.push("first:end")
    })
    const second = enqueue(async () => {
      events.push("second:start")
    })

    await Promise.resolve()
    expect(events).toEqual(["first:start"])
    releaseFirst()
    await Promise.all([first, second])
    expect(events).toEqual(["first:start", "first:end", "second:start"])
  })
})

function withSidebarGroupDefaults(group: {
  groupKey: string
  title: string
  realTitle?: string
  localPath: string
  chats: Array<{
    _id: string
    _creationTime: number
    chatId: string
    title: string
    status: "idle" | "starting" | "running" | "waiting_for_user" | "failed"
    unread: boolean
    localPath: string
    provider: "claude" | "codex" | null
    lastMessageAt?: number
    canFork?: boolean
    hasAutomation: boolean
    memoryDisabled?: boolean
  }>
}) {
  return {
    ...group,
    realTitle: group.realTitle ?? group.title,
    previewChats: group.chats,
    olderChats: [],
    defaultCollapsed: true,
  }
}

class FakeWebSocket {
  readonly sent: unknown[] = []
  readonly sendStatuses: number[] = []
  sendCalls = 0
  readonly data = {
    subscriptions: new Map(),
    protectedDraftChatIds: new Set<string>(),
  }

  send(message: string) {
    this.sendCalls += 1
    const parsed = JSON.parse(message)
    const status = this.sendStatuses.shift() ?? message.length
    if (status !== 0) {
      this.sent.push(parsed)
    }
    return status
  }
}

const DEFAULT_KEYBINDINGS_SNAPSHOT: KeybindingsSnapshot = {
  bindings: {
    toggleEmbeddedTerminal: ["cmd+j", "ctrl+`"],
    toggleLeftSidebar: ["cmd+b"],
    toggleRightSidebar: ["ctrl+b"],
    openInFinder: ["cmd+alt+f"],
    openInEditor: ["cmd+shift+o"],
    addSplitTerminal: ["cmd+shift+j"],
    jumpToSidebarChat: ["cmd+alt"],
    createChatInCurrentProject: ["cmd+alt+n"],
    openAddProject: ["cmd+alt+o"],
  },
  warning: null,
  filePathDisplay: "~/.kanna/keybindings.json",
}

const DEFAULT_APP_SETTINGS_SNAPSHOT: AppSettingsSnapshot = {
  browserSettingsMigrated: false,
  theme: "system",
  chatSoundPreference: "always",
  chatSoundId: "funk",
    chatBrowserNotificationPreference: "never",
    language: "system",
    submitWhileRunning: "queue",
  terminal: {
    scrollbackLines: 1_000,
    minColumnWidth: 450,
  },
  editor: {
    preset: "cursor",
    commandTemplate: "cursor {path}",
  },
  defaultProvider: "last_used",
  providerDefaults: {
    opencode: { model: "", modelOptions: {}, planMode: false },
    antigravity: { model: "", modelOptions: {}, planMode: false },
    devin: { model: "", modelOptions: {}, planMode: false },
    omp: { model: "", modelOptions: {}, planMode: false },
    claude: {
      model: "claude-opus-4-8",
      modelOptions: {
        reasoningEffort: "high",
        contextWindow: "200k",
      },
      planMode: false,
    },
    codex: {
      model: "gpt-5.5",
      modelOptions: {
        reasoningEffort: "high",
        fastMode: false,
      },
      planMode: false,
    },
    pi: {
      model: "anthropic/claude-sonnet-4-6",
      modelOptions: {
        reasoningEffort: "medium",
      },
      planMode: false,
    },
  },
  memory: {
    control: "review",
    enabled: true,
    learn: true,
  },
  memoryPreview: {
    enabled: true,
    autoProceedWhenEmpty: true,
  },
  remoteAccess: {
    enabled: false,
  },
  warning: null,
  filePathDisplay: "~/.kanna/data/settings.json",
}

describe("skills helpers", () => {
  test("parses installed global skills from a lock payload", () => {
    const snapshot = parseInstalledSkillsLock({
      version: 1,
      skills: {
        zeta: {
          source: "owner/zeta",
          sourceType: "github",
          sourceUrl: "https://github.com/owner/zeta",
          skillPath: "skills/zeta/SKILL.md",
          installedAt: "2026-05-01T01:00:00.000Z",
          updatedAt: "2026-05-01T02:00:00.000Z",
          pluginName: "zeta-plugin",
        },
        alpha: {
          source: "owner/alpha",
          sourceType: "github",
        },
        ignored: "not an object",
      },
    }, "/tmp/.skill-lock.json")

    expect(snapshot.lockFilePath).toBe("/tmp/.skill-lock.json")
    expect(snapshot.skills.map((skill) => skill.name)).toEqual(["alpha", "zeta"])
    expect(snapshot.skills[0]).toMatchObject({
      name: "alpha",
      source: "owner/alpha",
      sourceType: "github",
      sourceUrl: "",
      installedAt: "",
      updatedAt: "",
    })
    expect(snapshot.skills[1]).toMatchObject({
      name: "zeta",
      source: "owner/zeta",
      skillPath: "skills/zeta/SKILL.md",
      pluginName: "zeta-plugin",
    })
  })

  test("returns an empty installed skills snapshot when the lock file is missing or invalid", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "kanna-skills-"))
    try {
      const missingPath = path.join(dir, "missing.json")
      expect(await listInstalledSkills(missingPath)).toEqual({
        lockFilePath: missingPath,
        skills: [],
      })

      const invalidPath = path.join(dir, ".skill-lock.json")
      await writeFile(invalidPath, "{", "utf8")
      expect(await listInstalledSkills(invalidPath)).toEqual({
        lockFilePath: invalidPath,
        skills: [],
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("validates skill source and id before building commands", () => {
    expect(assertSafeSkillSource(" owner/repo ")).toBe("owner/repo")
    expect(assertSafeSkillId(" my-skill_1 ")).toBe("my-skill_1")
    expect(() => assertSafeSkillSource("https://github.com/owner/repo")).toThrow("owner/repo")
    expect(() => assertSafeSkillId("../nope")).toThrow("Skill id is invalid.")
  })

  test("builds global install and uninstall commands for universal and Claude Code aliases", () => {
    expect(buildInstallSkillCommand("owner/repo", "my-skill").slice(1)).toEqual([
      "skills",
      "add",
      "owner/repo",
      "--skill",
      "my-skill",
      "--global",
      "--agent",
      "universal",
      "claude-code",
      "--yes",
    ])
    expect(buildUninstallSkillCommand("my-skill").slice(1)).toEqual([
      "skills",
      "remove",
      "my-skill",
      "--global",
      "--agent",
      "universal",
      "claude-code",
      "--yes",
    ])
  })
})

const DEFAULT_UPDATE_SNAPSHOT: UpdateSnapshot = {
  currentVersion: "0.12.0",
  latestVersion: null,
  status: "idle",
  updateAvailable: false,
  lastCheckedAt: null,
  error: null,
  installAction: "restart",
  reloadRequestedAt: null,
}

const DEFAULT_LLM_PROVIDER_SNAPSHOT: LlmProviderSnapshot = {
  provider: "openai",
  apiKey: "",
  model: "",
  baseUrl: "",
  resolvedBaseUrl: "https://api.openai.com/v1",
  enabled: false,
  warning: null,
  filePathDisplay: "~/.kanna/llm-provider.json",
}

function createChatSnapshotHarness(pendingTool: PendingToolSnapshot | null = null, annotate?: (chatId: string, entries: TranscriptEntry[]) => TranscriptEntry[]) {
  const state = createEmptyState()
  state.projectsById.set("project-1", {
    id: "project-1",
    localPath: "/tmp/project",
    title: "Project",
    createdAt: 1,
    updatedAt: 1,
  })
  state.chatsById.set("chat-1", {
    id: "chat-1",
    projectId: "project-1",
    title: "Chat",
    createdAt: 1,
    updatedAt: 1,
    unread: false,
    provider: "claude",
    planMode: false,
    sessionToken: null,
    lastTurnOutcome: null,
  })
  const transcript: TranscriptEntry[] = []
  const router = createWsRouter({
    store: {
      state,
      getChat: (chatId: string) => state.chatsById.get(chatId) ?? null,
      getMessages: () => transcript,
      getMessagesPageBefore: () => ({ messages: transcript, hasOlder: false, olderCursor: null }),
      getRecentChatHistory: (_chatId: string, recentLimit: number) => ({
        messages: transcript,
        history: { hasOlder: false, olderCursor: null, recentLimit },
      }),
    } as never,
    agent: {
      getActiveStatuses: () => new Map(),
      getDrainingChatIds: () => new Set(),
      getStreamingAssistantTexts: () => new Map(),
      getPendingTool: () => pendingTool,
      annotateTraceCorrectionOwnership: annotate,
    } as never,
    terminals: { getSnapshot: () => null, onEvent: () => () => {} } as never,
    keybindings: { getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT, onChange: () => () => {} } as never,
    refreshDiscovery: async () => [],
    getDiscoveredProjects: () => [],
    machineDisplayName: "Local Machine",
    updateManager: null,
  })
  const ws = new FakeWebSocket()
  router.handleOpen(ws as never)

  return { router, transcript, ws }
}

describe("chat.getPreview", () => {
  test("annotates trace ownership in chat snapshots, Memory Record, and history pages", async () => {
    const calls: string[] = []
    const harness = createChatSnapshotHarness(null, (chatId, entries) => {
      calls.push(chatId)
      return entries.map(entry => entry.kind === "memory_trace" ? {
        ...entry, labels: entry.labels.map(label => ({ ...label, correctionAllowed: false })),
      } : entry)
    })
    const { transcript, router, ws } = harness
    transcript.push(
      { _id: "prompt", createdAt: 1, kind: "user_prompt", content: "Synthetic task" },
      { _id: "trace", createdAt: 2, kind: "memory_trace", turn: 1, status: "ok", labels: [{ id: "M-01", label: "violated" }] },
    )
    const raw = structuredClone(transcript)
    await subscribeChatHarness(harness)
    const snapshot = (ws.sent.at(-1) as { snapshot: { data: { messages: TranscriptEntry[]; memoryRecordMessages: TranscriptEntry[]; history: unknown } } }).snapshot.data
    expect(snapshot.messages).toMatchObject([{ _id: "prompt", content: "Synthetic task" }, { _id: "trace", labels: [{ id: "M-01", correctionAllowed: false }] }])
    expect(snapshot.memoryRecordMessages.find(entry => entry.kind === "memory_trace")).toMatchObject({ _id: "trace", labels: [{ id: "M-01", correctionAllowed: false }] })
    expect(snapshot.history).toEqual({ hasOlder: false, olderCursor: null, recentLimit: expect.any(Number) })
    await router.handleMessage(ws as never, JSON.stringify({
      v: PROTOCOL_VERSION, type: "command", id: "owned-history",
      command: { type: "chat.loadHistory", chatId: "chat-1", beforeCursor: "idx:100", limit: 100 },
    }))
    expect(ws.sent.at(-1)).toMatchObject({
      type: "ack", id: "owned-history",
      result: { messages: [{ _id: "prompt", content: "Synthetic task" }, { _id: "trace", labels: [{ id: "M-01", correctionAllowed: false }] }], hasOlder: false, olderCursor: null },
    })
    expect(calls).toEqual(["chat-1", "chat-1"])
    expect(transcript).toEqual(raw)
  })

  test("uses the coordinator's pending tool id to preview the question being asked", async () => {
    const harness = createChatSnapshotHarness({ toolUseId: "question", toolKind: "ask_user_question" })
    const { router, transcript, ws } = harness
    transcript.push(
      { _id: "reply", createdAt: 1, kind: "assistant_text", text: "Let me check." },
      { _id: "question", createdAt: 2, kind: "tool_call", tool: { kind: "tool", toolKind: "ask_user_question", toolName: "AskUserQuestion", toolId: "question", input: { questions: [{ question: "**Which** branch?" }] } } },
    )
    transcript.push({ _id: "other", createdAt: 3, kind: "tool_call", tool: { kind: "tool", toolKind: "ask_user_question", toolName: "AskUserQuestion", toolId: "other", input: { questions: [{ question: "Another question?" }] } } })
    await subscribeChatHarness(harness)
    expect(ws.sent.at(-1)).toMatchObject({ snapshot: { data: { runtime: { pendingToolId: "question" } } } })
    await router.handleMessage(ws as never, JSON.stringify({ v: PROTOCOL_VERSION, type: "command", id: "question-preview", command: { type: "chat.getPreview", chatId: "chat-1" } }))
    expect(ws.sent.at(-1)).toEqual({ v: PROTOCOL_VERSION, type: "ack", id: "question-preview", result: { lastAgentMessagePreview: "Which branch?" } })
  })

  test("returns a bounded visible reply through the command router", async () => {
    const { router, transcript, ws } = createChatSnapshotHarness()
    transcript.push(
      { _id: "old", createdAt: 1, kind: "assistant_text", text: "Old answer" },
      { _id: "reply", createdAt: 2, kind: "assistant_text", text: "## Done\n**Fixed** " + "the router ".repeat(30) },
      { _id: "memory", createdAt: 3, kind: "memory_trace", summary: "PRIVATE", labels: [] },
      { _id: "hidden", createdAt: 4, kind: "assistant_text", text: "HIDDEN", hidden: true },
    )
    await router.handleMessage(ws as never, JSON.stringify({ v: PROTOCOL_VERSION, type: "command", id: "preview", command: { type: "chat.getPreview", chatId: "chat-1" } }))
    const plain = "Done Fixed " + "the router ".repeat(30).trim()
    expect(ws.sent.at(-1)).toEqual({ v: PROTOCOL_VERSION, type: "ack", id: "preview", result: { lastAgentMessagePreview: `${plain.slice(0, 139)}…` } })
  })

  test("returns null for unknown chats and chats with no visible assistant text", async () => {
    const { router, transcript, ws } = createChatSnapshotHarness()
    transcript.push({ _id: "hidden", createdAt: 1, kind: "assistant_text", text: "HIDDEN", hidden: true })
    for (const chatId of ["missing", "chat-1"]) {
      await router.handleMessage(ws as never, JSON.stringify({ v: PROTOCOL_VERSION, type: "command", id: chatId, command: { type: "chat.getPreview", chatId } }))
      expect(ws.sent.at(-1)).toEqual({ v: PROTOCOL_VERSION, type: "ack", id: chatId, result: null })
    }
  })
})

async function subscribeChatHarness({
  router,
  ws,
}: ReturnType<typeof createChatSnapshotHarness>) {
  await router.handleMessage(ws as never, JSON.stringify({
    v: PROTOCOL_VERSION,
    type: "subscribe",
    id: "chat-sub-1",
    topic: { type: "chat", chatId: "chat-1" },
  }))
}

function appendWorkingMemoryPreview(transcript: TranscriptEntry[]) {
  transcript.push({
    _id: "preview-entry",
    createdAt: 2,
    kind: "memory_preview",
    previewId: "preview-1",
    turn: 2,
    task: "Continue the task",
    relevancePending: true,
    memories: [{ id: "M-01", content: "Use the saved preference", scope: "project" }],
  })
}

function appendWorkingMemoryRelevance(transcript: TranscriptEntry[]) {
  transcript.push({
    _id: "relevance-entry",
    createdAt: 3,
    kind: "memory_preview_relevance",
    previewId: "preview-1",
    revision: 0,
    relevant: [{ id: "M-01", why: "It applies to this task." }],
  })
}

describe("ws-router", () => {

  test("delegates chat admission to the coordinator exactly once", async () => {
    let coordinatorStarts = 0
    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: {
        getActiveStatuses: () => new Map(),
        getDrainingChatIds: () => new Set(),
        getStreamingAssistantTexts: () => new Map(),
        async send() {
          coordinatorStarts += 1
          return { chatId: "chat-1" }
        },
      } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: "command",
        id: "send-through-coordinator",
        command: {
          type: "chat.send",
          chatId: "chat-1",
          provider: "claude",
          content: "must not start",
        },
      }),
    )

    expect(coordinatorStarts).toBe(1)
    expect(ws.sent).toEqual([{
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "send-through-coordinator",
      result: { chatId: "chat-1" },
    }])
  })

  test("acks system.ping without broadcasting snapshots", async () => {
    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)

    ws.data.subscriptions.set("sub-1", { type: "sidebar" })
    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "ping-1",
        command: { type: "system.ping" },
      })
    )

    expect(ws.sent).toEqual([
      {
        v: PROTOCOL_VERSION,
        type: "ack",
        id: "ping-1",
      },
    ])
  })

  test("reads and writes llm provider settings via commands", async () => {
    const writes: Array<Pick<LlmProviderSnapshot, "provider" | "apiKey" | "model" | "baseUrl">> = []
    let reads = 0
    let storedSnapshot: LlmProviderSnapshot = {
      ...DEFAULT_LLM_PROVIDER_SNAPSHOT,
      apiKey: "stored-openai-key",
      enabled: true,
    }
    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      llmProvider: {
        read: async () => { reads++; return storedSnapshot },
        write: async (value) => {
          writes.push(value)
          return {
            ...DEFAULT_LLM_PROVIDER_SNAPSHOT,
            ...value,
            resolvedBaseUrl: value.provider === "custom" ? value.baseUrl : "https://api.openai.com/v1",
            enabled: Boolean(value.apiKey && value.model),
          }
        },
        validate: async () => ({
          ok: true,
          error: null,
        }),
      },
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "llm-read-1",
        command: { type: "settings.readLlmProvider" },
      })
    )

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "llm-switch-1",
        command: {
          type: "settings.writeLlmProvider",
          provider: "custom",
          apiKey: "",
          model: "gpt-test",
          baseUrl: "https://example.com/v1",
        },
      })
    )

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "llm-write-1",
        command: {
          type: "settings.writeLlmProvider",
          provider: "custom",
          apiKey: "test-key",
          model: "gpt-test",
          baseUrl: "https://example.com/v1",
        },
      })
    )

    storedSnapshot = {
      ...DEFAULT_LLM_PROVIDER_SNAPSHOT,
      provider: "custom",
      apiKey: "stored-custom-key",
      model: "gpt-test",
      baseUrl: "https://old.example/v1",
      resolvedBaseUrl: "https://old.example/v1",
      enabled: true,
    }
    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "llm-endpoint-switch-1",
        command: {
          type: "settings.writeLlmProvider",
          provider: "custom",
          apiKey: "",
          model: "gpt-test",
          baseUrl: "https://new.example/v1",
        },
      })
    )

    expect(ws.sent).toEqual([
      {
        v: PROTOCOL_VERSION,
        type: "ack",
        id: "llm-read-1",
        result: {
          ...DEFAULT_LLM_PROVIDER_SNAPSHOT,
          apiKey: "",
          hasApiKey: true,
          enabled: true,
        },
      },
      {
        v: PROTOCOL_VERSION,
        type: "ack",
        id: "llm-switch-1",
        result: {
          ...DEFAULT_LLM_PROVIDER_SNAPSHOT,
          provider: "custom",
          apiKey: "",
          hasApiKey: false,
          model: "gpt-test",
          baseUrl: "https://example.com/v1",
          resolvedBaseUrl: "https://example.com/v1",
          enabled: false,
        },
      },
      {
        v: PROTOCOL_VERSION,
        type: "ack",
        id: "llm-write-1",
        result: {
          ...DEFAULT_LLM_PROVIDER_SNAPSHOT,
          provider: "custom",
          apiKey: "",
          hasApiKey: true,
          model: "gpt-test",
          baseUrl: "https://example.com/v1",
          resolvedBaseUrl: "https://example.com/v1",
          enabled: true,
        },
      },
      {
        v: PROTOCOL_VERSION,
        type: "ack",
        id: "llm-endpoint-switch-1",
        result: {
          ...DEFAULT_LLM_PROVIDER_SNAPSHOT,
          provider: "custom",
          apiKey: "",
          hasApiKey: false,
          model: "gpt-test",
          baseUrl: "https://new.example/v1",
          resolvedBaseUrl: "https://new.example/v1",
          enabled: false,
        },
      },
    ])
    expect(reads).toBe(1)
    expect(writes).toEqual([
      {
        provider: "custom",
        apiKey: "",
        model: "gpt-test",
        baseUrl: "https://example.com/v1",
      },
      {
        provider: "custom",
        apiKey: "test-key",
        model: "gpt-test",
        baseUrl: "https://example.com/v1",
      },
      {
        provider: "custom",
        apiKey: "",
        model: "gpt-test",
        baseUrl: "https://new.example/v1",
      },
    ])
  })

  test("serializes overlapping llm provider writes so the last command wins", async () => {
    const writes: string[] = []
    let storedSnapshot = { ...DEFAULT_LLM_PROVIDER_SNAPSHOT }
    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: { getSnapshot: () => null, onEvent: () => () => {} } as never,
      keybindings: { getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT, onChange: () => () => {} } as never,
      llmProvider: {
        read: async () => storedSnapshot,
        write: async (value) => {
          writes.push(value.model)
          if (value.model === "first-model") {
            await new Promise((resolve) => setTimeout(resolve, 30))
          }
          storedSnapshot = {
            ...DEFAULT_LLM_PROVIDER_SNAPSHOT,
            ...value,
            enabled: true,
          }
          return storedSnapshot
        },
        validate: async () => ({ ok: true, error: null }),
      },
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()

    const first = router.handleMessage(ws as never, JSON.stringify({
      v: 1,
      type: "command",
      id: "llm-first",
      command: {
        type: "settings.writeLlmProvider",
        provider: "openai",
        apiKey: "first-key",
        model: "first-model",
        baseUrl: "",
      },
    }))
    const second = router.handleMessage(ws as never, JSON.stringify({
      v: 1,
      type: "command",
      id: "llm-second",
      command: {
        type: "settings.writeLlmProvider",
        provider: "openai",
        apiKey: "second-key",
        model: "second-model",
        baseUrl: "",
      },
    }))
    await Promise.all([first, second])

    expect(writes).toEqual(["first-model", "second-model"])
    expect(storedSnapshot.model).toBe("second-model")
    expect(storedSnapshot.apiKey).toBe("second-key")
    expect(ws.sent.map((message: any) => message.id)).toEqual(["llm-first", "llm-second"])
  })

  test("subscribes to app settings and writes patches through the router", async () => {
    let snapshot: AppSettingsSnapshot = DEFAULT_APP_SETTINGS_SNAPSHOT
    let listener: ((nextSnapshot: AppSettingsSnapshot) => void) | null = null
    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      appSettings: {
        getSnapshot: () => snapshot,
        writePatch: async (patch) => {
          snapshot = {
            ...snapshot,
            browserSettingsMigrated: patch.browserSettingsMigrated ?? snapshot.browserSettingsMigrated,
            theme: patch.theme ?? snapshot.theme,
            chatSoundPreference: patch.chatSoundPreference ?? snapshot.chatSoundPreference,
            chatSoundId: patch.chatSoundId ?? snapshot.chatSoundId,
            defaultProvider: patch.defaultProvider ?? snapshot.defaultProvider,
            terminal: { ...snapshot.terminal, ...patch.terminal },
            editor: { ...snapshot.editor, ...patch.editor },
          }
          listener?.(snapshot)
          return snapshot
        },
        onChange: (nextListener) => {
          listener = nextListener
          return () => {
            listener = null
          }
        },
      },
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "app-settings-sub-1",
        topic: { type: "app-settings" },
      })
    )

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "settings-patch-1",
        command: {
          type: "settings.writeAppSettingsPatch",
          patch: {
            theme: "dark",
            terminal: { scrollbackLines: 2_000 },
          },
        },
      })
    )

    expect(ws.sent).toEqual([
      {
        v: PROTOCOL_VERSION,
        type: "snapshot",
        id: "app-settings-sub-1",
        snapshot: {
          type: "app-settings",
          data: DEFAULT_APP_SETTINGS_SNAPSHOT,
        },
      },
      {
        v: PROTOCOL_VERSION,
        type: "snapshot",
        id: "app-settings-sub-1",
        snapshot: {
          type: "app-settings",
          data: {
            ...DEFAULT_APP_SETTINGS_SNAPSHOT,
            theme: "dark",
            terminal: {
              ...DEFAULT_APP_SETTINGS_SNAPSHOT.terminal,
              scrollbackLines: 2_000,
            },
          },
        },
      },
      {
        v: PROTOCOL_VERSION,
        type: "ack",
        id: "settings-patch-1",
        result: {
          ...DEFAULT_APP_SETTINGS_SNAPSHOT,
          theme: "dark",
          terminal: {
            ...DEFAULT_APP_SETTINGS_SNAPSHOT.terminal,
            scrollbackLines: 2_000,
          },
        },
      },
    ])
  })

  test("acks terminal.input without rebroadcasting terminal snapshots", async () => {
    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
        write: () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()

    ws.data.subscriptions.set("sub-terminal", { type: "terminal", terminalId: "terminal-1" })
    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "terminal-input-1",
        command: {
          type: "terminal.input",
          terminalId: "terminal-1",
          data: "ls\r",
        },
      })
    )

    expect(ws.sent).toEqual([
      {
        v: PROTOCOL_VERSION,
        type: "ack",
        id: "terminal-input-1",
      },
    ])
  })

  test("terminal subscriptions opt into tails while legacy clients retain snapshots", async () => {
    const snapshot = { terminalId: "a", serializedState: "legacy", outputVersion: 6 }
    const tail = { terminalId: "a", sessionId: "epoch", tail: { data: "def", version: 6 }, snapshot: null, status: "exited", exitCode: 0 }
    const requests: unknown[] = []
    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => snapshot,
        getTail: (...args: unknown[]) => { requests.push(args); return tail },
        onEvent: () => () => {},
      } as never,
      keybindings: { getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT, onChange: () => () => {} } as never,
      refreshDiscovery: async () => [], getDiscoveredProjects: () => [], machineDisplayName: "Local Machine", updateManager: null,
    })
    const ws = new FakeWebSocket()
    try {
      await router.handleMessage(ws as never, JSON.stringify({ v: 1, type: "subscribe", id: "old", topic: { type: "terminal", terminalId: "a" } }))
      await router.handleMessage(ws as never, JSON.stringify({ v: 1, type: "subscribe", id: "new", topic: { type: "terminal", terminalId: "a", sinceVersion: 3, sessionId: "epoch" } }))
      await router.handleMessage(ws as never, JSON.stringify({ v: 1, type: "command", id: "repair", command: { type: "terminal.tail", terminalId: "a", sinceVersion: 3, sessionId: "epoch" } }))
      expect(ws.sent).toContainEqual({ v: 1, type: "snapshot", id: "old", snapshot: { type: "terminal", data: snapshot } })
      expect(ws.sent).toContainEqual({ v: 1, type: "snapshot", id: "new", snapshot: { type: "terminal", data: tail } })
      expect(ws.sent).toContainEqual({ v: 1, type: "ack", id: "repair", result: tail })
      expect(requests).toEqual([["a", 3, "epoch"], ["a", 3, "epoch"]])
    } finally { router.dispose() }
  })

  test.each(["legacy", "versioned"])("unrelated broadcasts skip terminal reads while events and reconnect catch-up work (%s)", async (mode) => {
    const versioned = mode === "versioned"
    const state = createEmptyState()
    const reads: unknown[] = []
    let output = "abcdef"
    let emit!: (event: TerminalEvent) => void
    const router = createWsRouter({
      store: { state } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: (terminalId: string) => {
          reads.push([terminalId])
          return { terminalId, sessionId: "epoch", serializedState: output, outputVersion: output.length }
        },
        getTail: (terminalId: string, sinceVersion: number, sessionId: string) => {
          reads.push([terminalId, sinceVersion, sessionId])
          return { terminalId, sessionId, tail: { data: output.slice(sinceVersion), version: output.length }, snapshot: null, status: "running", exitCode: null }
        },
        onEvent: (listener: (event: TerminalEvent) => void) => { emit = listener; return () => {} },
      } as never,
      keybindings: { getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT, onChange: () => () => {} } as never,
      refreshDiscovery: async () => [], getDiscoveredProjects: () => [], machineDisplayName: "Local Machine", updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)
    ws.data.subscriptions.set("sidebar", { type: "sidebar" })
    const subscribe = (socket: FakeWebSocket, sinceVersion: number) => router.handleMessage(socket as never, JSON.stringify({
      v: 1, type: "subscribe", id: "terminal", topic: { type: "terminal", terminalId: "a", ...(versioned ? { sinceVersion, sessionId: "epoch" } : {}) },
    }))
    try {
      await subscribe(ws, 3)
      expect(reads).toEqual(versioned ? [["a", 3, "epoch"]] : [["a"]])
      ws.sent.length = 0

      output += "ghi"
      const event: TerminalEvent = { type: "terminal.output", terminalId: "a", data: "ghi", version: 9, sessionId: "epoch" }
      emit(event)
      expect(ws.sent).toEqual([{ v: 1, type: "event", id: "terminal", event }])
      ws.sent.length = 0
      state.projectsById.set("project-1", { id: "project-1", localPath: "/tmp/project", title: "Project", createdAt: 1, updatedAt: 1 })
      await router.broadcastSnapshots()
      await router.broadcastSnapshots()
      expect(reads).toHaveLength(1)
      expect(ws.sent).toEqual([expect.objectContaining({ type: "snapshot", id: "sidebar" })])

      router.handleClose(ws as never)
      const reconnected = new FakeWebSocket()
      router.handleOpen(reconnected as never)
      await subscribe(reconnected, 6)
      expect(reads).toEqual(versioned ? [["a", 3, "epoch"], ["a", 6, "epoch"]] : [["a"], ["a"]])
      expect(reconnected.sent).toEqual([{
        v: 1, type: "snapshot", id: "terminal", snapshot: { type: "terminal", data: versioned
          ? { terminalId: "a", sessionId: "epoch", tail: { data: "ghi", version: 9 }, snapshot: null, status: "running", exitCode: null }
          : { terminalId: "a", sessionId: "epoch", serializedState: output, outputVersion: 9 } },
      }])
    } finally { router.dispose() }
  })

  test("a dropped final terminal chunk is repaired by the dropped-snapshot retry", async () => {
    let output = "abc"
    let emit!: (event: TerminalEvent) => void
    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        getTail: (terminalId: string, sinceVersion: number, sessionId: string) => (
          { terminalId, sessionId, tail: { data: output.slice(sinceVersion), version: output.length }, snapshot: null, status: "running", exitCode: null }
        ),
        onEvent: (listener: (event: TerminalEvent) => void) => { emit = listener; return () => {} },
      } as never,
      keybindings: { getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT, onChange: () => () => {} } as never,
      refreshDiscovery: async () => [], getDiscoveredProjects: () => [], machineDisplayName: "Local Machine", updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)
    try {
      await router.handleMessage(ws as never, JSON.stringify({
        v: 1, type: "subscribe", id: "terminal", topic: { type: "terminal", terminalId: "a", sinceVersion: 3, sessionId: "epoch" },
      }))
      ws.sent.length = 0
      // The command prints its last line while the socket is backpressured.
      output += "done"
      ws.sendStatuses.push(0)
      emit({ type: "terminal.output", terminalId: "a", data: "done", version: 7, sessionId: "epoch" })
      expect(ws.sent).toEqual([])
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(ws.sent).toEqual([expect.objectContaining({
        type: "snapshot", id: "terminal",
        snapshot: { type: "terminal", data: expect.objectContaining({ tail: { data: "done", version: 7 } }) },
      })])
    } finally { router.dispose() }
  })

  test("subscribes and unsubscribes chat topics", async () => {
    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "chat-sub-1",
        topic: { type: "chat", chatId: "chat-1" },
      })
    )

    expect(ws.sent[0]).toEqual({
      v: PROTOCOL_VERSION,
      type: "snapshot",
      id: "chat-sub-1",
      snapshot: {
        type: "chat",
        data: null,
      },
    })

    // Reusing the same subscription id is the client self-heal path for a
    // dropped terminal snapshot. It must force one fresh response without
    // creating another server-side subscription.
    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "chat-sub-1",
        topic: { type: "chat", chatId: "chat-1" },
      }),
    )
    expect(ws.sent[1]).toEqual(ws.sent[0])
    expect(ws.data.subscriptions.size).toBe(1)

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "unsubscribe",
        id: "chat-sub-1",
      })
    )

    expect(ws.sent[2]).toEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "chat-sub-1",
    })
  })

  test("retries the latest chat snapshot on drain when a Working Memory preview was dropped", async () => {
    const harness = createChatSnapshotHarness()
    const { router, transcript, ws } = harness
    await subscribeChatHarness(harness)

    appendWorkingMemoryPreview(transcript)
    ws.sendStatuses.push(0)
    await router.broadcastChatStateImmediately("chat-1")
    expect(ws.sent).toHaveLength(1)

    appendWorkingMemoryRelevance(transcript)
    await router.handleDrain(ws as never)

    expect(ws.sent).toHaveLength(2)
    expect(ws.sent[1]).toMatchObject({
      type: "snapshot",
      id: "chat-sub-1",
      snapshot: {
        type: "chat",
        data: {
          messages: transcript,
        },
      },
    })
  })

  test("automatically retries the latest Working Memory snapshot when no drain event follows a drop", async () => {
    const harness = createChatSnapshotHarness()
    const { router, transcript, ws } = harness
    await subscribeChatHarness(harness)

    appendWorkingMemoryPreview(transcript)
    ws.sendStatuses.push(0)
    await router.broadcastChatStateImmediately("chat-1")

    appendWorkingMemoryRelevance(transcript)
    await Bun.sleep(50)

    expect(ws.sent).toHaveLength(2)
    expect(ws.sent[1]).toMatchObject({
      type: "snapshot",
      id: "chat-sub-1",
      snapshot: {
        type: "chat",
        data: { messages: transcript },
      },
    })
  })

  test("keeps a twice-dropped snapshot for heartbeat resync without retrying in a loop", async () => {
    const harness = createChatSnapshotHarness()
    const { router, transcript, ws } = harness
    await subscribeChatHarness(harness)

    appendWorkingMemoryPreview(transcript)
    ws.sendStatuses.push(0, 0)
    await router.broadcastChatStateImmediately("chat-1")
    appendWorkingMemoryRelevance(transcript)

    await Bun.sleep(50)
    expect(ws.sendCalls).toBe(3)
    await Bun.sleep(30)
    expect(ws.sendCalls).toBe(3)

    await router.handleMessage(ws as never, JSON.stringify({
      v: PROTOCOL_VERSION,
      type: "command",
      id: "ping-1",
      command: { type: "system.ping" },
    }))

    const chatSnapshots = ws.sent.filter((message) => (
      (message as { type?: string; snapshot?: { type?: string } }).type === "snapshot"
      && (message as { snapshot?: { type?: string } }).snapshot?.type === "chat"
    ))
    expect(chatSnapshots).toHaveLength(2)
    expect(chatSnapshots[1]).toMatchObject({
      snapshot: {
        data: { messages: transcript },
      },
    })
  })

  test("cancels a pending dropped-snapshot retry when the socket closes", async () => {
    const harness = createChatSnapshotHarness()
    const { router, transcript, ws } = harness
    await subscribeChatHarness(harness)

    appendWorkingMemoryPreview(transcript)
    ws.sendStatuses.push(0)
    await router.broadcastChatStateImmediately("chat-1")
    router.handleClose(ws as never)
    await Bun.sleep(50)

    expect(ws.sendCalls).toBe(2)
    expect(ws.sent).toHaveLength(1)
  })

  test("does not resend a snapshot that Bun enqueued while reporting backpressure", async () => {
    const state = createEmptyState()
    const router = createWsRouter({
      store: { state } as never,
      agent: {
        getActiveStatuses: () => new Map(),
        getDrainingChatIds: () => new Set(),
        getStreamingAssistantTexts: () => new Map(),
      } as never,
      terminals: { getSnapshot: () => null, onEvent: () => () => {} } as never,
      keybindings: { getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT, onChange: () => () => {} } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)
    await router.handleMessage(ws as never, JSON.stringify({
      v: PROTOCOL_VERSION,
      type: "subscribe",
      id: "sidebar-sub-1",
      topic: { type: "sidebar" },
    }))

    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project",
      title: "Project",
      createdAt: 1,
      updatedAt: 1,
    })
    ws.sendStatuses.push(-1)
    await router.broadcastSnapshots()
    await router.handleDrain(ws as never)

    expect(ws.sent).toHaveLength(2)
  })

  test("reuses one sidebar derivation across sockets in the same broadcast pass", async () => {
    const state = createEmptyState()
    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project",
      title: "Project",
      createdAt: 1,
      updatedAt: 1,
    })

    let activeStatusCalls = 0
    const statusOptions: Array<{ forSidebar?: boolean } | undefined> = []
    const router = createWsRouter({
      store: { state } as never,
      agent: {
        getActiveStatuses: (options?: { forSidebar?: boolean }) => {
          activeStatusCalls += 1
          statusOptions.push(options)
          return new Map()
        },
        getDrainingChatIds: () => new Set(),
        getStreamingAssistantTexts: () => new Map(),
      } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })

    const wsA = new FakeWebSocket()
    const wsB = new FakeWebSocket()
    router.handleOpen(wsA as never)
    router.handleOpen(wsB as never)
    wsA.data.subscriptions.set("sidebar-a", { type: "sidebar" })
    wsB.data.subscriptions.set("sidebar-b", { type: "sidebar" })

    await router.broadcastSnapshots()

    expect(activeStatusCalls).toBe(1)
    expect(statusOptions).toEqual([{ forSidebar: true }])
    expect(wsA.sent).toHaveLength(1)
    expect(wsB.sent).toHaveLength(1)
  })

  test("subscribes to project git snapshots independently from chat snapshots", async () => {
    const state = createEmptyState()
    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project",
      title: "Project",
      createdAt: 1,
      updatedAt: 1,
    })

    const router = createWsRouter({
      store: {
        state,
        getProject: () => state.projectsById.get("project-1") ?? null,
      } as never,
      diffStore: {
        getProjectSnapshot: () => ({
          status: "ready",
          branchName: "main",
          files: [],
          branchHistory: { entries: [] },
        }),
        refreshSnapshot: async () => false,
        listBranches: async () => ({ recent: [], local: [], remote: [], pullRequests: [], pullRequestsStatus: "unavailable" }),
        previewMergeBranch: async () => ({ currentBranchName: "main", targetBranchName: "feature/test", targetDisplayName: "feature/test", status: "mergeable", commitCount: 1, hasConflicts: false, message: "ready" }),
        mergeBranch: async () => ({ ok: true, branchName: "main", snapshotChanged: false }),
        syncBranch: async () => ({ ok: true, action: "fetch", snapshotChanged: false }),
        checkoutBranch: async () => ({ ok: true, snapshotChanged: false }),
        createBranch: async () => ({ ok: true, branchName: "main", snapshotChanged: false }),
        generateCommitMessage: async () => ({ subject: "", body: "", usedFallback: true, failureMessage: null }),
        commitFiles: async () => ({ ok: true, mode: "commit_only", pushed: false, snapshotChanged: false }),
        discardFile: async () => ({ snapshotChanged: false }),
        ignoreFile: async () => ({ snapshotChanged: false }),
        readPatch: async () => ({ patch: "" }),
      } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "project-git-sub-1",
        topic: { type: "project-git", projectId: "project-1" },
      })
    )

    expect(ws.sent[0]).toEqual({
      v: PROTOCOL_VERSION,
      type: "snapshot",
      id: "project-git-sub-1",
      snapshot: {
        type: "project-git",
        data: {
          status: "ready",
          branchName: "main",
          files: [],
          branchHistory: { entries: [] },
        },
      },
    })
  })

  test("reads diff patches through the project-scoped command", async () => {
    const state = createEmptyState()
    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project",
      title: "Project",
      createdAt: 1,
      updatedAt: 1,
    })

    const router = createWsRouter({
      store: {
        state,
        getProject: (projectId: string) => state.projectsById.get(projectId) ?? null,
      } as never,
      diffStore: {
        getProjectSnapshot: () => null,
        refreshSnapshot: async () => false,
        listBranches: async () => ({ recent: [], local: [], remote: [], pullRequests: [], pullRequestsStatus: "unavailable" }),
        previewMergeBranch: async () => ({ currentBranchName: "main", targetBranchName: "feature/test", targetDisplayName: "feature/test", status: "mergeable", commitCount: 1, hasConflicts: false, message: "ready" }),
        mergeBranch: async () => ({ ok: true, branchName: "main", snapshotChanged: false }),
        syncBranch: async () => ({ ok: true, action: "fetch", snapshotChanged: false }),
        checkoutBranch: async () => ({ ok: true, snapshotChanged: false }),
        createBranch: async () => ({ ok: true, branchName: "main", snapshotChanged: false }),
        generateCommitMessage: async () => ({ subject: "", body: "", usedFallback: true, failureMessage: null }),
        commitFiles: async () => ({ ok: true, mode: "commit_only", pushed: false, snapshotChanged: false }),
        discardFile: async () => ({ snapshotChanged: false }),
        ignoreFile: async () => ({ snapshotChanged: false }),
        readPatch: async () => ({ patch: "diff --git a/app.txt b/app.txt" }),
      } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "read-patch-1",
        command: {
          type: "project.readDiffPatch",
          projectId: "project-1",
          path: "app.txt",
        },
      })
    )

    expect(ws.sent[0]).toEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "read-patch-1",
      result: { patch: "diff --git a/app.txt b/app.txt" },
    })
  })

  test("routes merge preview and merge commands through the diff store", async () => {
    const state = createEmptyState()
    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project",
      title: "Project",
      createdAt: 1,
      updatedAt: 1,
    })
    state.chatsById.set("chat-1", {
      id: "chat-1",
      projectId: "project-1",
      title: "Chat",
      createdAt: 1,
      updatedAt: 1,
      unread: false,
      provider: null,
      planMode: false,
      sessionToken: null,
      lastTurnOutcome: null,
    })

    const router = createWsRouter({
      store: {
        state,
        getProject: (projectId: string) => state.projectsById.get(projectId) ?? null,
        getChat: (chatId: string) => state.chatsById.get(chatId) ?? null,
      } as never,
      diffStore: {
        getProjectSnapshot: () => ({ status: "ready", branchName: "main", files: [], branchHistory: { entries: [] } }),
        refreshSnapshot: async () => false,
        listBranches: async () => ({ recent: [], local: [], remote: [], pullRequests: [], pullRequestsStatus: "unavailable" }),
        previewMergeBranch: async () => ({ currentBranchName: "main", targetBranchName: "feature/test", targetDisplayName: "feature/test", status: "mergeable", commitCount: 2, hasConflicts: false, message: "2 commits from feature/test will merge into main." }),
        mergeBranch: async () => ({ ok: true, branchName: "main", snapshotChanged: true }),
        syncBranch: async () => ({ ok: true, action: "fetch", snapshotChanged: false }),
        checkoutBranch: async () => ({ ok: true, snapshotChanged: false }),
        createBranch: async () => ({ ok: true, branchName: "main", snapshotChanged: false }),
        generateCommitMessage: async () => ({ subject: "", body: "", usedFallback: true, failureMessage: null }),
        commitFiles: async () => ({ ok: true, mode: "commit_only", pushed: false, snapshotChanged: false }),
        discardFile: async () => ({ snapshotChanged: false }),
        ignoreFile: async () => ({ snapshotChanged: false }),
        readPatch: async () => ({ patch: "" }),
      } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "preview-merge-1",
        command: {
          type: "chat.previewMergeBranch",
          chatId: "chat-1",
          branch: { kind: "local", name: "feature/test" },
        },
      })
    )

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "merge-1",
        command: {
          type: "chat.mergeBranch",
          chatId: "chat-1",
          branch: { kind: "local", name: "feature/test" },
        },
      })
    )

    expect(ws.sent[0]).toEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "preview-merge-1",
      result: {
        currentBranchName: "main",
        targetBranchName: "feature/test",
        targetDisplayName: "feature/test",
        status: "mergeable",
        commitCount: 2,
        hasConflicts: false,
        message: "2 commits from feature/test will merge into main.",
        uiTextFields: { message: { code: "mergePreview", params: { v0: "2", v1: "commits", v2: "feature/test", v3: "main" } } },
      },
    })
    expect(ws.sent[1]).toEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "merge-1",
      result: {
        ok: true,
        branchName: "main",
        snapshotChanged: true,
      },
    })
  })

  test("loads older chat history pages", async () => {
    const state = createEmptyState()
    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project",
      title: "Project",
      createdAt: 1,
      updatedAt: 1,
    })
    state.projectIdsByPath.set("/tmp/project", "project-1")
    state.chatsById.set("chat-1", {
      id: "chat-1",
      projectId: "project-1",
      title: "Chat",
      createdAt: 1,
      updatedAt: 1,
      unread: false,
      provider: null,
      planMode: false,
      sessionToken: null,
      lastTurnOutcome: null,
    })

    const router = createWsRouter({
      store: {
        state,
        getMessagesPageBefore: () => ({
          messages: [{
            _id: "msg-1",
            kind: "assistant_text",
            createdAt: 1,
            text: "older message",
          }],
          hasOlder: false,
          olderCursor: null,
        }),
        getChat: () => state.chatsById.get("chat-1") ?? null,
      } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "history-1",
        command: {
          type: "chat.loadHistory",
          chatId: "chat-1",
          beforeCursor: "idx:100",
          limit: 100,
        },
      })
    )

    expect(ws.sent[0]).toEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "history-1",
      result: {
        messages: [{
          _id: "msg-1",
          kind: "assistant_text",
          createdAt: 1,
          text: "older message",
        }],
        hasOlder: false,
        olderCursor: null,
      },
    })
  })

  test("marks chats read and rebroadcasts sidebar snapshots", async () => {
    const state = createEmptyState()
    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project",
      title: "Project",
      createdAt: 1,
      updatedAt: 1,
    })
    state.projectIdsByPath.set("/tmp/project", "project-1")
    state.chatsById.set("chat-1", {
      id: "chat-1",
      projectId: "project-1",
      title: "Chat",
      createdAt: 1,
      updatedAt: 1,
      unread: true,
      provider: null,
      planMode: false,
      sessionToken: null,
      lastTurnOutcome: null,
    })

    const store = {
      state,
      async setChatReadState(chatId: string, unread: boolean) {
        const chat = state.chatsById.get(chatId)
        if (!chat) throw new Error("Chat not found")
        chat.unread = unread
      },
    }

    const router = createWsRouter({
      store: store as never,
      agent: {
        getActiveStatuses: () => new Map(),
        getDrainingChatIds: () => new Set(),
        getStreamingAssistantTexts: () => new Map(),
      } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const wsA = new FakeWebSocket()
    const wsB = new FakeWebSocket()

    router.handleOpen(wsA as never)
    router.handleOpen(wsB as never)

    await router.handleMessage(
      wsA as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "sidebar-a",
        topic: { type: "sidebar" },
      })
    )
    await router.handleMessage(
      wsB as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "sidebar-b",
        topic: { type: "sidebar" },
      })
    )

    await router.handleMessage(
      wsA as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "mark-read-1",
        command: { type: "chat.markRead", chatId: "chat-1" },
      })
    )

    expect(wsA.sent.at(-2)).toEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "mark-read-1",
    })
    expect(wsA.sent.at(-1)).toEqual({
      v: PROTOCOL_VERSION,
      type: "snapshot",
      id: "sidebar-a",
      snapshot: {
        type: "sidebar",
        data: {
          projectGroups: [withSidebarGroupDefaults({
            groupKey: "project-1",
            title: "Project",
            localPath: "/tmp/project",
            chats: [{
              _id: "chat-1",
              _creationTime: 1,
              chatId: "chat-1",
              title: "Chat",
              status: "idle",
              unread: false,
              localPath: "/tmp/project",
              provider: null,
              memoryDisabled: false,
              hasAutomation: false,
            }],
          })],
        },
      },
    })
    expect(wsB.sent.at(-1)).toEqual({
      v: PROTOCOL_VERSION,
      type: "snapshot",
      id: "sidebar-b",
      snapshot: {
        type: "sidebar",
        data: {
          projectGroups: [withSidebarGroupDefaults({
            groupKey: "project-1",
            title: "Project",
            localPath: "/tmp/project",
            chats: [{
              _id: "chat-1",
              _creationTime: 1,
              chatId: "chat-1",
              title: "Chat",
              status: "idle",
              unread: false,
              localPath: "/tmp/project",
              provider: null,
              memoryDisabled: false,
              hasAutomation: false,
            }],
          })],
        },
      },
    })
  })

  test("reorders sidebar project groups on the server and rebroadcasts the snapshot", async () => {
    const state = createEmptyState()
    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project-1",
      title: "Project 1",
      createdAt: 1,
      updatedAt: 1,
    })
    state.projectsById.set("project-2", {
      id: "project-2",
      localPath: "/tmp/project-2",
      title: "Project 2",
      createdAt: 2,
      updatedAt: 2,
    })

    const setSidebarProjectOrderCalls: string[][] = []
    let sidebarProjectOrder: string[] = []
    const router = createWsRouter({
      store: {
        state,
        getSidebarProjectOrder() {
          return [...sidebarProjectOrder]
        },
        async setSidebarProjectOrder(projectIds: string[]) {
          setSidebarProjectOrderCalls.push(projectIds)
          sidebarProjectOrder = [...projectIds]
        },
      } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "sidebar-sub-1",
        topic: { type: "sidebar" },
      })
    )

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "sidebar-reorder-1",
        command: { type: "sidebar.reorderProjectGroups", projectIds: ["project-1", "project-2"] },
      })
    )

    expect(setSidebarProjectOrderCalls).toEqual([["project-1", "project-2"]])
    expect(ws.sent.at(-2)).toEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "sidebar-reorder-1",
    })
    expect(ws.sent.at(-1)).toEqual({
      v: PROTOCOL_VERSION,
      type: "snapshot",
      id: "sidebar-sub-1",
      snapshot: {
        type: "sidebar",
        data: {
          projectGroups: [
            withSidebarGroupDefaults({
              groupKey: "project-1",
              title: "Project 1",
              localPath: "/tmp/project-1",
              chats: [],
            }),
            withSidebarGroupDefaults({
              groupKey: "project-2",
              title: "Project 2",
              localPath: "/tmp/project-2",
              chats: [],
            }),
          ],
        },
      },
    })
  })

  test("forks a chat through the agent and rebroadcasts the sidebar snapshot", async () => {
    const state = createEmptyState()
    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project",
      title: "Project",
      createdAt: 1,
      updatedAt: 1,
    })
    state.chatsById.set("chat-1", {
      id: "chat-1",
      projectId: "project-1",
      title: "Chat",
      createdAt: 1,
      updatedAt: 1,
      unread: false,
      provider: "claude",
      planMode: false,
      sessionToken: "session-1",
      pendingForkSessionToken: null,
      lastTurnOutcome: null,
    })

    const forkChatCalls: string[] = []
    const router = createWsRouter({
      store: { state } as never,
      agent: {
        getActiveStatuses: () => new Map(),
        getDrainingChatIds: () => new Set(),
        getStreamingAssistantTexts: () => new Map(),
          forkChat: async (chatId: string) => {
          forkChatCalls.push(chatId)
          state.chatsById.set("chat-fork-1", {
            id: "chat-fork-1",
            projectId: "project-1",
            title: "Fork: Chat",
            createdAt: 2,
            updatedAt: 2,
            unread: false,
            provider: "claude",
            planMode: false,
            sessionToken: null,
            pendingForkSessionToken: "session-1",
            lastTurnOutcome: null,
          })
          return { chatId: "chat-fork-1" }
        },
      } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "sidebar-sub-1",
        topic: { type: "sidebar" },
      })
    )

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "fork-1",
        command: { type: "chat.fork", chatId: "chat-1" },
      })
    )

    expect(forkChatCalls).toEqual(["chat-1"])
    expect(ws.sent.at(-2)).toEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "fork-1",
      result: { chatId: "chat-fork-1" },
    })
    expect(ws.sent.at(-1)).toEqual({
      v: PROTOCOL_VERSION,
      type: "snapshot",
      id: "sidebar-sub-1",
      snapshot: {
        type: "sidebar",
        data: {
          projectGroups: [withSidebarGroupDefaults({
            groupKey: "project-1",
            title: "Project",
            localPath: "/tmp/project",
            chats: [{
              _id: "chat-fork-1",
              _creationTime: 2,
              chatId: "chat-fork-1",
              title: "Fork: Chat",
              status: "idle",
              unread: false,
              localPath: "/tmp/project",
              provider: "claude",
              canFork: true,
              memoryDisabled: false,
              hasAutomation: false,
            }, {
              _id: "chat-1",
              _creationTime: 1,
              chatId: "chat-1",
              title: "Chat",
              status: "idle",
              unread: false,
              localPath: "/tmp/project",
              provider: "claude",
              canFork: true,
              memoryDisabled: false,
              hasAutomation: false,
            }],
          })],
        },
      },
    })
  })

  test("prunes stale empty chats during explicit maintenance runs", async () => {
    const state = createEmptyState()
    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project",
      title: "Project",
      createdAt: 1,
      updatedAt: 1,
    })
    state.projectIdsByPath.set("/tmp/project", "project-1")
    state.chatsById.set("chat-stale", {
      id: "chat-stale",
      projectId: "project-1",
      title: "New Chat",
      createdAt: 1,
      updatedAt: 1,
      unread: false,
      provider: null,
      planMode: false,
      sessionToken: null,
      lastTurnOutcome: null,
    })

    let pruneCalls = 0
    const router = createWsRouter({
      store: {
        state,
        async pruneStaleEmptyChats() {
          pruneCalls += 1
          state.chatsById.delete("chat-stale")
          return ["chat-stale"]
        },
      } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()

    await router.pruneStaleEmptyChats()
    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "sidebar-sub-1",
        topic: { type: "sidebar" },
      })
    )

    expect(pruneCalls).toBe(1)
    expect(ws.sent[0]).toEqual({
      v: PROTOCOL_VERSION,
      type: "snapshot",
      id: "sidebar-sub-1",
      snapshot: {
        type: "sidebar",
        data: {
          projectGroups: [{
            ...withSidebarGroupDefaults({
              groupKey: "project-1",
              title: "Project",
              localPath: "/tmp/project",
              chats: [],
            }),
          }],
        },
      },
    })
  })

  test("protects draft-bearing chats during explicit maintenance runs", async () => {
    const state = createEmptyState()
    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project",
      title: "Project",
      createdAt: 1,
      updatedAt: 1,
    })
    state.projectIdsByPath.set("/tmp/project", "project-1")
    state.chatsById.set("chat-stale", {
      id: "chat-stale",
      projectId: "project-1",
      title: "New Chat",
      createdAt: 1,
      updatedAt: 1,
      unread: false,
      provider: null,
      planMode: false,
      sessionToken: null,
      lastTurnOutcome: null,
    })

    let capturedProtectedChatIds: string[] = []
    const router = createWsRouter({
      store: {
        state,
        async pruneStaleEmptyChats(args?: { protectedChatIds?: Iterable<string> }) {
          capturedProtectedChatIds = [...(args?.protectedChatIds ?? [])]
          return []
        },
      } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "draft-protection-1",
        command: {
          type: "chat.setDraftProtection",
          chatIds: ["chat-stale"],
        },
      })
    )

    await router.pruneStaleEmptyChats()
    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "sidebar-sub-1",
        topic: { type: "sidebar" },
      })
    )

    expect(capturedProtectedChatIds).toEqual(["chat-stale"])
    expect(ws.sent[0]).toEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "draft-protection-1",
    })
  })

  test("broadcasts background title-generation errors to connected clients", () => {
    let reportBackgroundError: ((message: string) => void) | null | undefined
    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: {
        getActiveStatuses: () => new Map(),
        setBackgroundErrorReporter: (reporter: ((message: string) => void) | null) => {
          reportBackgroundError = reporter
        },
      } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)

    reportBackgroundError?.("[title-generation] chat chat-1 failed")

    expect(ws.sent).toEqual([
      {
        v: PROTOCOL_VERSION,
        type: "error",
        message: "[title-generation] chat chat-1 failed",
      },
    ])
  })

  test("subscribes to keybindings snapshots and writes keybindings through the router", async () => {
    const initialSnapshot: KeybindingsSnapshot = DEFAULT_KEYBINDINGS_SNAPSHOT
    const keybindings = {
      snapshot: initialSnapshot,
      getSnapshot() {
        return this.snapshot
      },
      onChange: () => () => {},
      async write(bindings: KeybindingsSnapshot["bindings"]) {
        this.snapshot = { bindings, warning: null, filePathDisplay: "~/.kanna/keybindings.json" }
        return this.snapshot
      },
    }

    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: keybindings as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "keybindings-sub-1",
        topic: { type: "keybindings" },
      })
    )

    expect(ws.sent[0]).toEqual({
      v: PROTOCOL_VERSION,
      type: "snapshot",
      id: "keybindings-sub-1",
      snapshot: {
        type: "keybindings",
        data: keybindings.snapshot,
      },
    })

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "keybindings-write-1",
        command: {
          type: "settings.writeKeybindings",
          bindings: {
            toggleEmbeddedTerminal: ["cmd+k"],
            toggleLeftSidebar: ["cmd+b"],
            toggleRightSidebar: ["ctrl+shift+b"],
            openInFinder: ["cmd+shift+g"],
            openInEditor: ["cmd+shift+p"],
            addSplitTerminal: ["cmd+alt+j"],
            jumpToSidebarChat: ["cmd+alt"],
            createChatInCurrentProject: ["cmd+alt+n"],
            openAddProject: ["cmd+alt+o"],
          },
        },
      })
    )

    await Promise.resolve()
    expect(ws.sent[1]).toEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "keybindings-write-1",
      result: {
        bindings: {
          toggleEmbeddedTerminal: ["cmd+k"],
          toggleLeftSidebar: ["cmd+b"],
          toggleRightSidebar: ["ctrl+shift+b"],
          openInFinder: ["cmd+shift+g"],
          openInEditor: ["cmd+shift+p"],
          addSplitTerminal: ["cmd+alt+j"],
          jumpToSidebarChat: ["cmd+alt"],
          createChatInCurrentProject: ["cmd+alt+n"],
          openAddProject: ["cmd+alt+o"],
        },
        warning: null,
        filePathDisplay: "~/.kanna/keybindings.json",
      },
    })
  })

  test("subscribes to update snapshots and handles update.check commands", async () => {
    const updateManager = {
      snapshot: { ...DEFAULT_UPDATE_SNAPSHOT },
      getSnapshot() {
        return this.snapshot
      },
      onChange: () => () => {},
      async checkForUpdates({ force }: { force?: boolean }) {
        this.snapshot = {
          ...this.snapshot,
          latestVersion: force ? "0.13.0" : "0.12.1",
          status: "available",
          updateAvailable: true,
          lastCheckedAt: 123,
        }
        return this.snapshot
      },
      async installUpdate() {
        return {
          ok: false,
          action: "restart",
          errorCode: "version_not_live_yet",
          userTitle: "Update not live yet",
          userMessage: "This update is still propagating. Try again in a few minutes.",
        }
      },
    }

    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: updateManager as never,
    })
    const ws = new FakeWebSocket()

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "update-sub-1",
        topic: { type: "update" },
      })
    )

    expect(ws.sent[0]).toEqual({
      v: PROTOCOL_VERSION,
      type: "snapshot",
      id: "update-sub-1",
      snapshot: {
        type: "update",
        data: DEFAULT_UPDATE_SNAPSHOT,
      },
    })

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "update-check-1",
        command: {
          type: "update.check",
          force: true,
        },
      })
    )

    await Promise.resolve()
    expect(ws.sent[1]).toEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "update-check-1",
      result: {
        currentVersion: "0.12.0",
        latestVersion: "0.13.0",
        status: "available",
        updateAvailable: true,
        lastCheckedAt: 123,
        error: null,
        installAction: "restart",
        reloadRequestedAt: null,
      },
    })

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "update-install-1",
        command: {
          type: "update.install",
        },
      })
    )

    await Promise.resolve()
    expect(ws.sent[2]).toEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "update-install-1",
      result: {
        ok: false,
        action: "restart",
        errorCode: "version_not_live_yet",
        userTitle: "Update not live yet",
        userMessage: "This update is still propagating. Try again in a few minutes.",
      },
    })
  })

  test("routes discard diff file commands through the diff store and rebroadcasts chat snapshots", async () => {
    const state = createEmptyState()
    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project",
      title: "Project",
      createdAt: 1,
      updatedAt: 1,
    })
    state.projectIdsByPath.set("/tmp/project", "project-1")
    state.chatsById.set("chat-1", {
      id: "chat-1",
      projectId: "project-1",
      title: "Chat",
      createdAt: 1,
      updatedAt: 1,
      unread: false,
      provider: null,
      planMode: false,
      sessionToken: null,
      lastTurnOutcome: null,
    })

    const discardCalls: Array<{ projectId: string; projectPath: string; path: string }> = []
    const diffStore = {
      getProjectSnapshot: () => ({ status: "ready" as const, files: [], defaultBranchName: "main", originRepoSlug: "acme/repo", aheadCount: 0, behindCount: 0, lastFetchedAt: undefined }),
      refreshSnapshot: async () => false,
      syncBranch: async () => ({ ok: true as const, action: "fetch" as const, snapshotChanged: false }),
      generateCommitMessage: async () => ({ subject: "", body: "" }),
      commitFiles: async () => ({ ok: true as const, mode: "commit_only" as const, pushed: false, snapshotChanged: false }),
      discardFile: async (args: { projectId: string; projectPath: string; path: string }) => {
        discardCalls.push(args)
        return { snapshotChanged: true }
      },
      ignoreFile: async () => ({ snapshotChanged: false }),
    }

    const router = createWsRouter({
      store: {
        state,
        getChat: (chatId: string) => state.chatsById.get(chatId) ?? null,
        getProject: (projectId: string) => state.projectsById.get(projectId) ?? null,
        getRecentChatHistory: () => ({ entries: [], hasOlder: false, olderCursor: null }),
      } as never,
      diffStore: diffStore as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()

    router.handleOpen(ws as never)
    router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "subscribe",
        id: "chat-sub",
        topic: { type: "chat", chatId: "chat-1" },
      })
    )

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "discard-1",
        command: {
          type: "chat.discardDiffFile",
          chatId: "chat-1",
          path: "app.txt",
        },
      })
    )

    expect(discardCalls).toEqual([{
      projectId: "project-1",
      projectPath: "/tmp/project",
      path: "app.txt",
    }])
    expect(ws.sent).toContainEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "discard-1",
      result: { snapshotChanged: true },
    })
  })

  test("routes ignore diff file commands through the diff store", async () => {
    const state = createEmptyState()
    state.projectsById.set("project-1", {
      id: "project-1",
      localPath: "/tmp/project",
      title: "Project",
      createdAt: 1,
      updatedAt: 1,
    })
    state.projectIdsByPath.set("/tmp/project", "project-1")
    state.chatsById.set("chat-1", {
      id: "chat-1",
      projectId: "project-1",
      title: "Chat",
      createdAt: 1,
      updatedAt: 1,
      unread: false,
      provider: null,
      planMode: false,
      sessionToken: null,
      lastTurnOutcome: null,
    })

    const ignoreCalls: Array<{ projectId: string; projectPath: string; path: string }> = []
    const router = createWsRouter({
      store: {
        state,
        getChat: (chatId: string) => state.chatsById.get(chatId) ?? null,
        getProject: (projectId: string) => state.projectsById.get(projectId) ?? null,
      } as never,
      diffStore: {
        getProjectSnapshot: () => ({ status: "ready" as const, files: [], defaultBranchName: "main", originRepoSlug: "acme/repo", aheadCount: 0, behindCount: 0, lastFetchedAt: undefined }),
        refreshSnapshot: async () => false,
        syncBranch: async () => ({ ok: true as const, action: "fetch" as const, snapshotChanged: false }),
        generateCommitMessage: async () => ({ subject: "", body: "" }),
        commitFiles: async () => ({ ok: true as const, mode: "commit_only" as const, pushed: false, snapshotChanged: false }),
        discardFile: async () => ({ snapshotChanged: false }),
        ignoreFile: async (args: { projectId: string; projectPath: string; path: string }) => {
          ignoreCalls.push(args)
          return { snapshotChanged: false }
        },
      } as never,
      agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set(), getStreamingAssistantTexts: () => new Map() } as never,
      terminals: {
        getSnapshot: () => null,
        onEvent: () => () => {},
      } as never,
      keybindings: {
        getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT,
        onChange: () => () => {},
      } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Local Machine",
      updateManager: null,
    })
    const ws = new FakeWebSocket()

    await router.handleMessage(
      ws as never,
      JSON.stringify({
        v: 1,
        type: "command",
        id: "ignore-1",
        command: {
          type: "chat.ignoreDiffFile",
          chatId: "chat-1",
          path: "scratch.log",
        },
      })
    )

    expect(ignoreCalls).toEqual([{
      projectId: "project-1",
      projectPath: "/tmp/project",
      path: "scratch.log",
    }])
    expect(ws.sent).toContainEqual({
      v: PROTOCOL_VERSION,
      type: "ack",
      id: "ignore-1",
      result: { snapshotChanged: false },
    })
  })
})

describe("chat memory command routing", () => {
  test("routes the chat switch, acknowledges it, and propagates persistence errors", async () => {
    const calls: Array<[string, boolean]> = []
    let failPersistence = false
    const router = createWsRouter({
      store: { state: createEmptyState() } as never,
      agent: {
        getActiveStatuses: () => new Map(),
        getDrainingChatIds: () => new Set(),
        getStreamingAssistantTexts: () => new Map(),
        setMemoryDisabled: async (chatId: string, disabled: boolean) => {
          if (failPersistence) throw new Error("Could not save chat settings")
          calls.push([chatId, disabled])
        },
      } as never,
      terminals: { getSnapshot: () => null, onEvent: () => () => {} } as never,
      keybindings: { getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT, onChange: () => () => {} } as never,
      refreshDiscovery: async () => [], getDiscoveredProjects: () => [], machineDisplayName: "Test", updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)
    await router.handleMessage(ws as never, JSON.stringify({ v: PROTOCOL_VERSION, type: "command", id: "memory-off", command: { type: "chat.setMemoryDisabled", chatId: "chat-1", disabled: true } }))
    expect(calls).toEqual([["chat-1", true]])
    expect(ws.sent.at(-1)).toMatchObject({ type: "ack", id: "memory-off" })
    failPersistence = true
    await router.handleMessage(ws as never, JSON.stringify({ v: PROTOCOL_VERSION, type: "command", id: "failed-memory-off", command: { type: "chat.setMemoryDisabled", chatId: "chat-1", disabled: true } }))
    expect(calls).toHaveLength(1)
    expect(ws.sent.at(-1)).toMatchObject({ type: "error", id: "failed-memory-off", message: "Could not save chat settings" })
  })

  test("forwards pendingMemoryPreviewId on chat snapshots and forgets clientRequestIds on pruned empty chats", async () => {
    const state = createEmptyState()
    state.projectsById.set("proj-1", {
      id: "proj-1",
      localPath: "/tmp/proj",
      title: "Proj",
      createdAt: 1,
      updatedAt: 1,
    })
    state.chatsById.set("chat-1", {
      id: "chat-1",
      projectId: "proj-1",
      title: "Chat",
      createdAt: 1,
      updatedAt: 1,
      unread: false,
      provider: "claude",
      planMode: false,
      sessionToken: null,
      lastTurnOutcome: "failed",
    })
    const forgottenChats: string[] = []
    let prunedExpiredCalls = 0
    const router = createWsRouter({
      store: {
        state,
        getRecentChatHistory: () => ({
          messages: [],
          history: { hasOlder: false, olderCursor: null, recentLimit: 200 },
        }),
        getMessages: () => [],
        pruneStaleEmptyChats: async () => ["stale-chat-9"],
      } as never,
      agent: {
        getActiveStatuses: () => new Map(),
        getDrainingChatIds: () => new Set(),
        getStreamingAssistantTexts: () => new Map(),
        getPendingMemoryPreviewId: (chatId: string) => (chatId === "chat-1" ? "prev-99" : null),
        forgetChatClientRequests: (chatId: string) => {
          forgottenChats.push(chatId)
        },
        pruneExpiredClientRequests: () => {
          prunedExpiredCalls += 1
        },
      } as never,
      terminals: { getSnapshot: () => null, onEvent: () => () => {} } as never,
      keybindings: { getSnapshot: () => DEFAULT_KEYBINDINGS_SNAPSHOT, onChange: () => () => {} } as never,
      refreshDiscovery: async () => [],
      getDiscoveredProjects: () => [],
      machineDisplayName: "Test",
      updateManager: null,
    })
    const ws = new FakeWebSocket()
    router.handleOpen(ws as never)
    await router.handleMessage(
      ws as never,
      JSON.stringify({ v: PROTOCOL_VERSION, type: "subscribe", id: "sub-chat", topic: { type: "chat", chatId: "chat-1" } }),
    )
    expect(ws.sent).toContainEqual(
      expect.objectContaining({
        type: "snapshot",
        id: "sub-chat",
        snapshot: expect.objectContaining({
          type: "chat",
          data: expect.objectContaining({
            runtime: expect.objectContaining({
              status: "failed",
              pendingMemoryPreviewId: "prev-99",
              pendingToolId: null,
              supportsClientRequestId: true,
            }),
          }),
        }),
      }),
    )

    await router.pruneStaleEmptyChats()
    expect(forgottenChats).toEqual(["stale-chat-9"])
    expect(prunedExpiredCalls).toBe(1)
  })
})
