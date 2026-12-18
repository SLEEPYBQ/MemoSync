import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AttachmentsNotAdmittedError } from "../shared/protocol"
import type { ChatAttachment, ModelOptions, QueuedChatMessage, TranscriptEntry } from "../shared/types"
import {
  AgentCoordinator,
  ClaudeOutboundOriginTracker,
  ClaudeToolOriginResolver,
  buildAttachmentHintText,
  buildClaudeSdkRuntimeOptions,
  buildClaudeSubprocessEnv,
  buildPromptText,
  createClaudeHarnessStream,
  maxClaudeContextWindowFromModelUsage,
  normalizeClaudeAssistantUsageSnapshot,
  normalizeClaudeStreamMessage,
  normalizeClaudeUsageSnapshot,
  resolveClaudeSessionModel,
  toMemoryCandidateReferences,
} from "./agent"
import type { HarnessEvent, HarnessTurn } from "./harness-types"
import { EventStore } from "./event-store"
import { enqueueAndMaybeSteer } from "./enqueue-and-steer"
import { MemoryService } from "./memory"
import { ModelAccessService, setModelAccessService } from "./model-access/service"
import { testKeyring, fakeExecutableResolver } from "./model-access/test-fixtures"
import type { EngineRuntime } from "./model-access/runtime"
import { deleteProjectUpload, persistProjectUpload } from "./uploads"

test("slash validation refuses the upload; a failing prompt write does not prove refusal", async () => {
  const store = createFakeStore()
  const coordinator = new AgentCoordinator({
    store: store as never, onStateChange() {},
    resolvePiConnection: async () => { throw new Error("Unexpected provider boot") },
  })
  const attachments: ChatAttachment[] = [{
    id: "upload", kind: "file", displayName: "notes.txt", size: 1, mimeType: "text/plain",
    absolutePath: "/fixture/notes.txt", relativePath: "notes.txt", contentUrl: "/fixture/notes.txt",
  }]
  const options = { chatId: "chat-1", provider: "pi" as const, attachments }
  try {
    await expect(coordinator.send({ type: "chat.send", ...options, content: "/not-a-command" })).rejects.toBeInstanceOf(AttachmentsNotAdmittedError)
    await expect(coordinator.enqueue({ type: "message.enqueue", ...options, content: "/not-a-command" })).rejects.toBeInstanceOf(AttachmentsNotAdmittedError)
    expect(store.messages).toHaveLength(0)
    expect(store.queuedMessages).toHaveLength(0)
    const failure = new Error("Synthetic failure after writing")
    store.appendMessage = async (_id, entry) => { store.messages.push(entry); throw failure }
    await expect(coordinator.send({ type: "chat.send", ...options, content: "fixture" })).rejects.toBe(failure)
    expect(store.messages.at(-1)).toMatchObject({ kind: "user_prompt", attachments })
  } finally {
    await coordinator.shutdownRuntime()
  }
})

test("a stale client cannot admit a deleted or replaced managed upload to a prompt or queue", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memosync-upload-admission-"))
  const store = createFakeStore()
  store.getProject("project-1").localPath = dir
  const coordinator = new AgentCoordinator({
    store: store as never, onStateChange() {},
    resolvePiConnection: async () => { throw new Error("Unexpected provider boot") },
  })
  const upload = (text: string) => persistProjectUpload({ projectId: "project-1", localPath: dir, fileName: "notes.txt", bytes: Buffer.from(text) })
  try {
    const original = await upload("first")
    const options = { chatId: "chat-1", provider: "pi" as const, content: "Summarize this file", attachments: [original] }
    const retry = async () => {
      await expect(coordinator.send({ type: "chat.send", ...options })).rejects.toThrow("upload is missing or has changed")
      await expect(coordinator.enqueue({ type: "message.enqueue", ...options })).rejects.toThrow("upload is missing or has changed")
      expect(store.messages).toEqual([])
      expect(store.queuedMessages).toEqual([])
    }
    expect(await deleteProjectUpload({ localPath: dir, storedName: "notes.txt" })).toBe(true)
    await retry()
    const replacement = await upload("other")
    expect(replacement.contentUrl).toBe(original.contentUrl)
    expect(replacement.size).toBe(original.size)
    await retry()
    const { uploadSha256: _digest, ...legacy } = original
    options.attachments = [legacy]
    await retry()
    // Keep this admission probe parked; an ordinary enqueue now starts an idle chat.
    await coordinator.enqueue({ type: "message.enqueue", ...options, attachments: [replacement], steer: true })
    expect(store.queuedMessages).toMatchObject([{ attachments: [replacement] }])
  } finally {
    await coordinator.shutdownRuntime()
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const engine of ["claude", "codex", "pi", "opencode"] as const) {
  for (const payload of ["top-level", "legacy", "both", "default"] as const) {
    if (engine === "opencode" && payload !== "top-level" && payload !== "default") continue
    test(`${engine} chat selection resolves connection B over default A (${payload})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "chat-connection-"))
      const service = await new ModelAccessService({ keyring: testKeyring, dataDir: dir, env: { HOME: dir }, readLegacyPi: async () => null, resolveExecutable: fakeExecutableResolver }).initialize()
      const endpoints = [
        { protocol: "anthropic-messages" as const, baseUrl: "http://127.0.0.1:1234" },
        { protocol: "openai-responses" as const, baseUrl: "http://127.0.0.1:1234/v1" },
      ]
      let bootModel: string | undefined
      let bootEffort: string | undefined
      let bootRuntime: EngineRuntime | undefined
      let piBaseUrl: string | undefined
      const bootError = new Error("test-provider-boot")
      const store = createFakeStore()
      const coordinator = new AgentCoordinator({
        store: store as never,
        onStateChange: () => {},
        startClaudeSession: async args => { bootModel = args.model; bootEffort = args.effort; bootRuntime = args.engineRuntime; throw bootError },
        codexManager: { startSession: async (args: { model: string; runtime: EngineRuntime }) => { bootModel = args.model; bootRuntime = args.runtime; throw bootError } } as never,
        opencodeManager: { startTurn: async (args: { model: string; runtime: EngineRuntime }) => { bootModel = args.model; bootRuntime = args.runtime; throw bootError } } as never,
        piManager: { startTurn: async (args: { model: string; connection: { baseUrl: string } }) => { bootModel = args.model; piBaseUrl = args.connection.baseUrl; throw bootError } } as never,
      })
      try {
        const a = await service.saveConnection({ name: "A", endpoints, models: [{ id: "model-a" }] })
        const b = await service.saveConnection({ name: "B", endpoints: endpoints.map(e => ({ ...e, baseUrl: e.baseUrl.replace("1234", "5678") })), models: [{ id: "model-b", supportsReasoning: false }] })
        await service.setEngine(engine, { access: { mode: "connection", connectionId: payload === "default" ? b.id : a.id, defaultModel: payload === "default" ? "model-b" : "model-a" } })
        setModelAccessService(service)
        const modelOptions = payload === "default" ? {} : {
          ...(payload !== "legacy" ? { connectionId: b.id } : {}),
          ...(payload !== "top-level" ? { [engine]: { connectionId: payload === "both" ? a.id : b.id } } : {}),
        } as ModelOptions
        // Stop at the provider boot boundary: exercise send + runtime resolution without starting a real agent.
        await expect(coordinator.send({ type: "chat.send", chatId: "chat-1", provider: engine, model: "model-b", modelOptions, content: "hello" })).resolves.toEqual({ chatId: "chat-1" })
        expect(store.messages.filter(entry => entry.kind === "result")).toEqual([expect.objectContaining({ isError: true, result: bootError.message })])
        expect(store.turnFailures).toEqual([bootError.message])
        expect(bootModel?.replace(/\[1m\]$/, "")).toBe("model-b")
        if (engine === "claude") expect(bootEffort).toBeUndefined()
        if (engine === "pi") expect(piBaseUrl).toBe("http://127.0.0.1:5678/v1")
        else expect(bootRuntime).toMatchObject({ connectionId: b.id, model: "model-b" })
      } finally {
        setModelAccessService(undefined)
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }
}

for (const engine of ["claude", "codex"] as const) {
  for (const selection of ["exact", "alias", "versioned", "no-effort"] as const) {
    test(`${engine} account ${selection} selection reaches provider boot with current CLI capabilities`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "chat-account-model-"))
      mkdirSync(join(dir, ".codex"))
      writeFileSync(join(dir, ".codex", "auth.json"), JSON.stringify({ tokens: {} }))
      writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: {} }))
      const id = engine === "claude" ? (selection === "versioned" ? "claude-opus-4-8" : "claude-fable-5-1[1m]") : (selection === "versioned" ? "gpt-5-codex" : "gpt-live")
      const service = await new ModelAccessService({ keyring: testKeyring,
        dataDir: dir, env: { HOME: dir, CODEX_MODEL: "ambient-default" }, readLegacyPi: async () => null,
        resolveExecutable: fakeExecutableResolver,
        readEngineModels: async current => current === engine ? { defaultModel: id, models: [
          { id, label: "Native", supportsEffort: true, aliases: ["resolved-wire-id"], reasoningEfforts: ["low", "max"], defaultReasoningEffort: "max" },
          { id: "without-effort", label: "Simple", supportsEffort: false, reasoningEfforts: [] },
        ] } : null,
      }).initialize()
      let launch: { model: string; effort?: string; runtime?: EngineRuntime; engineRuntime?: EngineRuntime } | undefined
      const bootError = new Error("synthetic-boot-boundary")
      const store = createFakeStore()
      const coordinator = new AgentCoordinator({
        store: store as never, onStateChange() {},
        startClaudeSession: async args => { launch = args; throw bootError },
        codexManager: {
          startSession: async (args: NonNullable<typeof launch>) => { launch = args; return "synthetic-session" },
          startTurn: async (args: { model: string; effort?: string }) => { launch = { ...launch, ...args }; throw bootError },
          async stopAll() {},
        } as never,
      })
      try {
        await waitFor(() => Boolean(service.accountModels(engine)))
        setModelAccessService(service)
        const model = selection === "alias" ? "resolved-wire-id" : selection === "no-effort" ? "without-effort" : id
        await expect(coordinator.send({ type: "chat.send", chatId: "chat-1", provider: engine, model, modelOptions: { [engine]: { reasoningEffort: "high" } }, content: "synthetic message" })).resolves.toEqual({ chatId: "chat-1" })
        expect(store.messages.filter(entry => entry.kind === "result")).toEqual([expect.objectContaining({ isError: true, result: bootError.message })])
        expect(store.turnFailures).toEqual([bootError.message])
        const expectedModel = selection === "no-effort" ? "without-effort" : id
        expect(launch?.model).toBe(expectedModel)
        expect((launch?.engineRuntime ?? launch?.runtime)?.model).toBe(expectedModel)
        expect(launch?.effort).toBe(selection === "no-effort" ? undefined : "max")
      } finally {
        await coordinator.shutdownRuntime()
        setModelAccessService(undefined)
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }
}

function timestamped<T extends Omit<TranscriptEntry, "_id" | "createdAt">>(entry: T): TranscriptEntry {
  return {
    _id: crypto.randomUUID(),
    createdAt: Date.now(),
    ...entry,
  } as TranscriptEntry
}

async function waitFor(condition: () => boolean, timeoutMs = 2000) {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition")
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = []
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = []
  private closed = false

  push(value: T) {
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter({ done: false, value })
      return
    }
    this.values.push(value)
  }

  close() {
    this.closed = true
    while (this.waiters.length > 0) {
      this.waiters.shift()?.({ done: true, value: undefined as never })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async () => {
        if (this.values.length > 0) {
          return { done: false, value: this.values.shift() as T }
        }
        if (this.closed) {
          return { done: true, value: undefined as never }
        }
        return await new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve)
        })
      },
    }
  }
}

test("memory candidate transcript references never duplicate draft content", () => {
  const candidates = [{ id: "M-01", content: "sk-secret", detail: "person@example.com" }]
  const references = toMemoryCandidateReferences(candidates)

  expect(references).toEqual([{ id: "M-01" }])
  expect(JSON.stringify(references)).not.toContain("sk-secret")
  expect(JSON.stringify(references)).not.toContain("person@example.com")
})

for (const latestFirst of [false, true]) {
  test(`auto acceptance applies only one competing capture update (latest first: ${latestFirst})`, () => {
    const dir = mkdtempSync(join(tmpdir(), "memosync-competing-updates-"))
    const memory = new MemoryService({ dbPath: ":memory:", dataDir: dir })
    try {
      memory.store.setKv("evolution_policy", { mode: "auto" })
      const target = memory.store.create({ content: "Use port 3000", scope: "personal", type: "fact" }, { actor: "user" })
      const first = memory.store.createRevisionProposal(
        { content: "Use port 4000", scope: "personal", type: "fact" }, target.id, { actor: "agent" },
      )!
      const second = memory.store.createCaptureUpdateProposal(
        { content: "Use port 5000", scope: "personal", type: "fact" }, target.id, { actor: "agent" },
      )!.item
      const proposals = latestFirst ? [second, first] : [first, second]
      const coordinator = new AgentCoordinator({ store: createFakeStore() as never, onStateChange: () => {}, memory })
      const applied: Set<string> = (coordinator as any).autoApplyProposals(proposals, { chatId: "chat-1", turnNumber: 1 })
      expect([...applied]).toEqual([proposals[0]!.id])
      expect(memory.store.list({ status: "active" }).map(({ id }) => id)).toEqual([proposals[0]!.id])
      expect(memory.store.getById(target.id)!.status).toBe("archived")
      expect(memory.store.getById(proposals[1]!.id)!.status).toBe("candidate")
      const retry: Set<string> = (coordinator as any).autoApplyProposals([proposals[1]!], { chatId: "chat-1", turnNumber: 2 })
      expect(retry.size).toBe(0)
      expect(memory.store.getById(proposals[1]!.id)!.content).toBe(proposals[1]!.content)
    } finally {
      memory.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test("DeepSeek chat selection takes precedence over the configured fallback model", () => {
  expect(resolveClaudeSessionModel("deepseek-v4-pro", "deepseek-v4-flash")).toBe("deepseek-v4-pro")
  expect(resolveClaudeSessionModel("deepseek-v4-flash", "deepseek-v4-pro")).toBe("deepseek-v4-flash")
  expect(resolveClaudeSessionModel("claude-opus-4-8", "deepseek-v4-flash")).toBe("deepseek-v4-flash")
})

test("an own-Anthropic configured model overrides the catalog's deepseek ids", () => {
  // MEMOSYNC_USE_OWN_ANTHROPIC=1 keeps the user's ANTHROPIC_MODEL; the picker
  // still only offers deepseek-* ids, so the configured model must win.
  expect(resolveClaudeSessionModel("deepseek-v4-flash", "claude-opus-4-8")).toBe("claude-opus-4-8")
  expect(resolveClaudeSessionModel("deepseek-v4-pro", "")).toBe("deepseek-v4-pro")
})

test("DeepSeek Claude options use the 1M selector and a 768k compact budget", () => {
  const baseEnv = {
    ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
    ANTHROPIC_MODEL: "deepseek-v4-flash",
  }

  const options = buildClaudeSdkRuntimeOptions({
    requestedModel: "deepseek-v4-flash",
    configuredModel: baseEnv.ANTHROPIC_MODEL,
    env: baseEnv,
  })

  // The [1m] selector lifts the CLI's 200k unknown-model assumption — without
  // it the preflight rejects prompts at ~152k ("Prompt is too long") and the
  // compact-window env below is ignored entirely.
  expect(options.model).toBe("deepseek-v4-flash[1m]")
  expect(options.settings).toEqual({
    autoMemoryEnabled: false,
    autoDreamEnabled: false,
  })
  expect(options.env).toMatchObject({
    ANTHROPIC_MODEL: "deepseek-v4-flash",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "786432",
  })
  // Auto-compact stays enabled: no kill switches.
  expect("DISABLE_AUTO_COMPACT" in options.env).toBe(false)
  expect("CLAUDE_CODE_MAX_CONTEXT_TOKENS" in options.env).toBe(false)
  expect(baseEnv).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW")
})

test("an operator-supplied [1m] suffix is normalized, never doubled", () => {
  const options = buildClaudeSdkRuntimeOptions({
    requestedModel: "deepseek-v4-pro[1m]",
    configuredModel: "",
    env: {},
  })
  expect(options.model).toBe("deepseek-v4-pro[1m]")
  expect(options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("786432")
})

test("compact-window overrides stay scoped to DeepSeek models", () => {
  const options = buildClaudeSdkRuntimeOptions({
    requestedModel: "claude-opus-4-8",
    configuredModel: "",
    env: {},
  })

  expect(options.model).toBe("claude-opus-4-8")
  expect(options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()
})

test("a GLM chat overrides the ANTHROPIC_* bundle for its own subprocess", () => {
  // The boot env is DeepSeek's; a GLM pick must repoint just this session.
  const bootEnv = {
    ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
    ANTHROPIC_MODEL: "deepseek-v4-flash",
    ANTHROPIC_AUTH_TOKEN: "ds-key",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "786432",
    GLM_API_KEY: "glm-key",
  }
  const options = buildClaudeSdkRuntimeOptions({
    requestedModel: "glm-5.3-flash",
    configuredModel: bootEnv.ANTHROPIC_MODEL,
    env: bootEnv,
  })

  // The CLI strips this documented selector before sending the API model id.
  expect(options.model).toBe("glm-5.3-flash[1m]")
  expect(options.env).toMatchObject({
    ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api/anthropic",
    ANTHROPIC_AUTH_TOKEN: "glm-key",
    ANTHROPIC_API_KEY: "glm-key",
    ANTHROPIC_MODEL: "glm-5.3-flash",
    CLAUDE_CODE_SUBAGENT_MODEL: "glm-5.3-flash",
    // GLM's own window, not the DeepSeek boot value that was in env.
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000",
  })
})

test("a GLM pick wins over the DeepSeek env default model", () => {
  // resolveClaudeSessionModel must not let the boot ANTHROPIC_MODEL hijack it.
  expect(resolveClaudeSessionModel("glm-5.3-flash", "deepseek-v4-flash")).toBe("glm-5.3-flash")
})

test("an inherited official model cannot hijack an explicit GLM vendor selection", () => {
  const options = buildClaudeSdkRuntimeOptions({
    requestedModel: "glm-5.3-flash",
    env: { ANTHROPIC_MODEL: "claude-opus-4-6", ANTHROPIC_AUTH_TOKEN: "old-key", GLM_API_KEY: "test-glm-key" },
  })
  expect(options.model).toBe("glm-5.3-flash[1m]")
  expect(options.env.ANTHROPIC_BASE_URL).toBe("https://open.bigmodel.cn/api/anthropic")
  expect(options.env.ANTHROPIC_AUTH_TOKEN).toBe("test-glm-key")
})

test("Claude Bash preserves the product environment while scrubbing parent CLI session state", () => {
  const env = buildClaudeSubprocessEnv({
    localPath: "/workspace/car",
    baseEnv: {
      PORT: "3210",
      NODE_ENV: "production",
      CLAUDECODE: "nested-session-marker",
      CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/leaked.sock",
      CLAUDE_CODE_SESSION_ID: "leaked-session",
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "786432",
      ANTHROPIC_AUTH_TOKEN: "secret",
    },
  })

  expect(env).toMatchObject({
    NODE_ENV: "production",
    ANTHROPIC_AUTH_TOKEN: "secret",
    // Deliberate engine config survives the session-variable scrub.
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "786432",
  })
  expect(env.PORT).toBe("3210")
  expect(env.CLAUDECODE).toBeUndefined()
  // Session-internal CLAUDE_* leakage from a Claude Code shell is dropped.
  expect(env.CLAUDE_CODE_MESSAGING_SOCKET).toBeUndefined()
  expect(env.CLAUDE_CODE_SESSION_ID).toBeUndefined()
})

describe("createClaudeHarnessStream", () => {
  test("partial text deltas become assistant_delta events; subagent and thinking deltas stay invisible", async () => {
    const origins = new ClaudeOutboundOriginTracker(true)
    origins.beginHumanTurn(1, "fixture-prompt")
    async function* sdkMessages() {
      yield { type: "user", uuid: "fixture-prompt", message: { role: "user", content: "fixture" } }
      yield { type: "stream_event", session_id: "s-1", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg-1" } } }
      yield { type: "stream_event", session_id: "s-1", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } } }
      yield { type: "stream_event", session_id: "s-1", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello, " } } }
      yield { type: "stream_event", session_id: "s-1", parent_tool_use_id: "tool-1", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SUBAGENT" } } }
      yield { type: "stream_event", session_id: "s-1", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world." } } }
      yield {
        type: "assistant",
        uuid: "msg-1",
        session_id: "s-1",
        message: { content: [{ type: "text", text: "Hello, world." }] },
      }
    }

    const events: unknown[] = []
    for await (const event of createClaudeHarnessStream(sdkMessages() as never, undefined, undefined, origins)) {
      events.push(event)
    }

    const deltas = events.filter((event) => (event as { type: string }).type === "assistant_delta") as Array<{ itemId?: string; delta?: string }>
    expect(deltas.map((event) => event.delta)).toEqual(["Hello, ", "world."])
    expect(deltas.every((event) => event.itemId === "msg-1")).toBe(true)
    expect(deltas).toMatchObject([{ assistantPromptId: "fixture-prompt" }, { assistantPromptId: "fixture-prompt" }])

    const texts = events.filter((event) => {
      const candidate = event as { type: string; entry?: TranscriptEntry }
      return candidate.type === "transcript" && candidate.entry?.kind === "assistant_text"
    })
    expect(texts).toHaveLength(1)
  })

  test("inherits task-notification origin across tool results and every assistant event", async () => {
    async function* sdkMessages() {
      yield {
        type: "user",
        session_id: "s-bg",
        parent_tool_use_id: null,
        origin: { kind: "task-notification" },
        message: { role: "user", content: "background listener completed" },
      }
      yield {
        type: "stream_event",
        session_id: "s-bg",
        parent_tool_use_id: null,
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "background delta" } },
      }
      yield {
        type: "assistant",
        session_id: "s-bg",
        message: { content: [{ type: "tool_use", id: "tool-bg", name: "Bash", input: { command: "pwd" } }] },
      }
      yield {
        type: "user",
        session_id: "s-bg",
        parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-bg", content: "ok" }] },
      }
      yield {
        type: "assistant",
        session_id: "s-bg",
        message: { content: [{ type: "text", text: "background final" }] },
      }
      yield {
        type: "result",
        session_id: "s-bg",
        origin: { kind: "task-notification" },
        subtype: "success",
        is_error: false,
        duration_ms: 1,
        result: "background done",
      }
    }

    const events = []
    const originChanges: Array<string | undefined> = []
    const resolver = new ClaudeToolOriginResolver()
    const controller = new AbortController()
    // Model the SDK race: canUseTool is already waiting before readMessages
    // consumes the assistant frame that carries this exact tool_use id.
    const pendingToolOrigin = resolver.take("tool-bg", controller.signal, 1_000)
    for await (const event of createClaudeHarnessStream(
      sdkMessages() as never,
      (origin) => originChanges.push(origin),
      (toolUseId, origin) => resolver.register(toolUseId, origin),
    )) events.push(event)
    const turnEvents = events.filter((event) => event.type !== "session_token")
    expect(turnEvents.length).toBeGreaterThan(0)
    expect(turnEvents.every((event) => event.origin === "task-notification")).toBe(true)
    expect(originChanges).toEqual(["task-notification", undefined])
    const backgroundOrigin = await pendingToolOrigin
    expect(backgroundOrigin).toBe("task-notification")
    resolver.register("tool-human", "human")
    expect(await resolver.take("tool-human", controller.signal, 10)).toBe("human")
    expect(await resolver.take("tool-unknown", controller.signal, 1)).not.toBe("human")
    const closing = resolver.take("tool-closing", controller.signal, 1_000)
    resolver.clear()
    expect(await closing).toBeUndefined()
    resolver.register("tool-after-close", "human")
    expect(await resolver.take("tool-after-close", controller.signal, 10)).toBeUndefined()
  })

  test("does not promote an originless late event after a completed turn to human", async () => {
    async function* sdkMessages() {
      yield {
        type: "user",
        origin: { kind: "human" },
        parent_tool_use_id: null,
        message: { role: "user", content: "user prompt" },
      }
      yield {
        type: "result",
        origin: { kind: "human" },
        subtype: "success",
        is_error: false,
        duration_ms: 1,
        result: "done",
      }
      yield {
        type: "assistant",
        message: { content: [{ type: "text", text: "late background output" }] },
      }
    }

    const events = []
    for await (const event of createClaudeHarnessStream(sdkMessages() as never)) events.push(event)
    const late = events.find((event) => event.type === "transcript" && event.entry?.kind === "assistant_text")
    expect(late?.origin).toBe("unknown")
    expect(late?.origin).not.toBe("human")
  })

  test("isolates interleaved nested tool lineages and registers subagent tools before authorization", async () => {
    async function* sdkMessages() {
      yield {
        type: "user",
        session_id: "s-lineage",
        origin: { kind: "human" },
        parent_tool_use_id: null,
        message: { role: "user", content: "user prompt" },
      }
      yield {
        type: "stream_event",
        session_id: "s-lineage",
        parent_tool_use_id: null,
        event: { type: "content_block_start", content_block: { type: "tool_use", id: "agent-human" } },
      }
      yield {
        type: "user",
        session_id: "s-lineage",
        origin: { kind: "peer" },
        parent_tool_use_id: "agent-peer",
        message: { role: "user", content: "peer continuation" },
      }
      yield {
        type: "stream_event",
        session_id: "s-lineage",
        parent_tool_use_id: "agent-peer",
        event: { type: "content_block_start", content_block: { type: "tool_use", id: "nested-peer" } },
      }
      yield {
        type: "stream_event",
        session_id: "s-lineage",
        parent_tool_use_id: "agent-human",
        event: { type: "content_block_start", content_block: { type: "tool_use", id: "nested-human" } },
      }
    }

    const resolver = new ClaudeToolOriginResolver()
    const controller = new AbortController()
    const peer = resolver.take("nested-peer", controller.signal, 1_000)
    const human = resolver.take("nested-human", controller.signal, 1_000)
    for await (const _event of createClaudeHarnessStream(
      sdkMessages() as never,
      undefined,
      (toolUseId, origin) => resolver.register(toolUseId, origin),
    )) {
      // Drain the SDK frames; provenance registration happens before yields.
    }
    expect(await peer).toBe("peer")
    expect(await human).toBe("human")
  })

  test("does not let a late task child borrow the next user root after its lineage is cleared", async () => {
    const outbound = new ClaudeOutboundOriginTracker()
    async function* sdkMessages() {
      yield {
        type: "user",
        origin: { kind: "task-notification" },
        parent_tool_use_id: null,
        message: { role: "user", content: "background task continuation" },
      }
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "old-child-parent", name: "Task", input: {} }] },
      }
      yield {
        type: "result",
        origin: { kind: "task-notification" },
        subtype: "success",
        is_error: false,
        result: "background done",
      }

      // The next user prompt has been queued, but the SDK has not
      // echoed its user frame when the old background child speaks again.
      outbound.beginHumanTurn()
      yield {
        type: "assistant",
        parent_tool_use_id: "old-child-parent",
        message: { content: [{ type: "tool_use", id: "late-child-tool", name: "Edit", input: {} }] },
      }
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "next-human-tool", name: "Edit", input: {} }] },
      }
      yield { type: "result", subtype: "success", is_error: false, result: "second done" }
    }

    const resolver = new ClaudeToolOriginResolver()
    const controller = new AbortController()
    const lateChild = resolver.take("late-child-tool", controller.signal, 1_000)
    const nextHuman = resolver.take("next-human-tool", controller.signal, 1_000)
    for await (const _event of createClaudeHarnessStream(
      sdkMessages() as never,
      undefined,
      (toolUseId, origin) => resolver.register(toolUseId, origin),
      outbound,
    )) {
      // Drain both turns.
    }

    expect(await lateChild).not.toBe("human")
    expect(await nextHuman).toBe("human")
    expect(outbound.current()).toBe("unknown")
  })

  test("a background result does not erase a still-live user parent lineage", async () => {
    const outbound = new ClaudeOutboundOriginTracker()
    async function* sdkMessages() {
      yield {
        type: "user",
        origin: { kind: "human" },
        parent_tool_use_id: null,
        message: { role: "user", content: "user prompt" },
      }
      yield {
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          content_block: { type: "tool_use", id: "live-human-parent", name: "Task", input: {} },
        },
      }
      yield {
        type: "user",
        origin: { kind: "task-notification" },
        parent_tool_use_id: null,
        message: { role: "user", content: "unrelated task completed" },
      }
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "background-tool", name: "Bash", input: {} }] },
      }
      yield {
        type: "result",
        origin: { kind: "task-notification" },
        subtype: "success",
        is_error: false,
        result: "background done",
      }
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "live-human-parent", name: "Task", input: {} }] },
      }
      yield {
        type: "assistant",
        parent_tool_use_id: "live-human-parent",
        message: { content: [{ type: "tool_use", id: "live-human-child", name: "Edit", input: {} }] },
      }
      yield { type: "result", origin: { kind: "human" }, subtype: "success", is_error: false, result: "human done" }
    }

    outbound.beginHumanTurn()
    const resolver = new ClaudeToolOriginResolver()
    const controller = new AbortController()
    const humanParent = resolver.take("live-human-parent", controller.signal, 1_000)
    const background = resolver.take("background-tool", controller.signal, 1_000)
    const liveHuman = resolver.take("live-human-child", controller.signal, 1_000)
    for await (const _event of createClaudeHarnessStream(
      sdkMessages() as never,
      undefined,
      (toolUseId, origin) => resolver.register(toolUseId, origin),
      outbound,
    )) {
      // Drain the interleaved roots.
    }

    expect(await humanParent).toBe("human")
    expect(await background).not.toBe("human")
    expect(await liveHuman).toBe("human")
    expect(await resolver.take("live-human-parent", controller.signal, 1)).toBeUndefined()
    expect(outbound.current()).toBe("unknown")
  })

  test("fails closed for missing and mixed top-level tool-result lineages", async () => {
    async function* sdkMessages() {
      yield {
        type: "user",
        origin: { kind: "human" },
        parent_tool_use_id: null,
        message: { role: "user", content: "user prompt" },
      }
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "human-tool", name: "Edit", input: {} }] },
      }
      yield {
        type: "user",
        origin: { kind: "peer" },
        parent_tool_use_id: "peer-parent",
        message: { role: "user", content: "peer work" },
      }
      yield {
        type: "assistant",
        parent_tool_use_id: "peer-parent",
        message: { content: [{ type: "tool_use", id: "peer-tool", name: "Bash", input: {} }] },
      }
      yield {
        type: "user",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "human-tool", content: "ok" },
            { type: "tool_result", tool_use_id: "peer-tool", content: "ok" },
          ],
        },
      }
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "after-mixed", name: "Edit", input: {} }] },
      }
      yield {
        type: "user",
        parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "missing-tool", content: "?" }] },
      }
      yield {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "after-missing", name: "Write", input: {} }] },
      }
    }

    const resolver = new ClaudeToolOriginResolver()
    const controller = new AbortController()
    const afterMixed = resolver.take("after-mixed", controller.signal, 1_000)
    const afterMissing = resolver.take("after-missing", controller.signal, 1_000)
    for await (const _event of createClaudeHarnessStream(
      sdkMessages() as never,
      undefined,
      (toolUseId, origin) => resolver.register(toolUseId, origin),
    )) {
      // Drain the interleaved frames.
    }

    expect(await afterMixed).not.toBe("human")
    expect(await afterMissing).not.toBe("human")
  })

  test("seeds a human turn from the outbound prompt when the SDK omits its user echo", async () => {
    async function* sdkMessages() {
      yield {
        type: "system",
        subtype: "init",
        session_id: "s-no-echo",
        model: "claude-opus",
        tools: [],
        slash_commands: [],
        mcp_servers: [],
      }
      yield {
        type: "assistant",
        session_id: "s-no-echo",
        message: { content: [{ type: "tool_use", id: "human-no-echo", name: "Edit", input: {} }] },
      }
      yield { type: "result", session_id: "s-no-echo", subtype: "success", is_error: false, result: "done" }
    }

    const outbound = new ClaudeOutboundOriginTracker()
    const resolver = new ClaudeToolOriginResolver()
    const controller = new AbortController()
    outbound.beginHumanTurn()
    const toolOrigin = resolver.take("human-no-echo", controller.signal, 1_000)
    const events = []
    for await (const event of createClaudeHarnessStream(
      sdkMessages() as never,
      undefined,
      (toolUseId, origin) => resolver.register(toolUseId, origin),
      outbound,
    )) events.push(event)
    expect(events.filter((event) => event.type !== "session_token").every((event) => event.origin === "human")).toBe(true)
    expect(await toolOrigin).toBe("human")
    expect(outbound.current()).toBe("unknown")
  })

  test("does not promote an originless synthetic SDK user frame to a user turn", async () => {
    async function* sdkMessages() {
      yield {
        type: "user",
        isSynthetic: true,
        parent_tool_use_id: null,
        message: { role: "user", content: "internal continuation" },
      }
      yield {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "synthetic-tool", name: "Edit", input: {} }] },
      }
      yield { type: "result", subtype: "success", is_error: false, result: "internal done" }
    }

    const outbound = new ClaudeOutboundOriginTracker()
    const resolver = new ClaudeToolOriginResolver()
    const controller = new AbortController()
    const toolOrigin = resolver.take("synthetic-tool", controller.signal, 1_000)
    const events = []
    for await (const event of createClaudeHarnessStream(
      sdkMessages() as never,
      undefined,
      (toolUseId, origin) => resolver.register(toolUseId, origin),
      outbound,
    )) events.push(event)

    expect(events.filter((event) => event.type !== "session_token").every((event) => event.origin === "unknown")).toBe(true)
    expect(await toolOrigin).not.toBe("human")
    expect(outbound.current()).toBe("unknown")
  })

  test("preserves a queued human turn across an older task-notification result", async () => {
    async function* sdkMessages() {
      yield {
        type: "user",
        origin: { kind: "task-notification" },
        parent_tool_use_id: null,
        message: { role: "user", content: "old task completed" },
      }
      yield {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "old-task-tool", name: "Bash", input: {} }] },
      }
      yield { type: "result", subtype: "success", is_error: false, result: "old task done" }
      yield {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "queued-human-tool", name: "Edit", input: {} }] },
      }
      yield { type: "result", subtype: "success", is_error: false, result: "user done" }
    }

    const outbound = new ClaudeOutboundOriginTracker()
    const resolver = new ClaudeToolOriginResolver()
    const controller = new AbortController()
    outbound.beginHumanTurn()
    const oldTask = resolver.take("old-task-tool", controller.signal, 1_000)
    const human = resolver.take("queued-human-tool", controller.signal, 1_000)
    for await (const _event of createClaudeHarnessStream(
      sdkMessages() as never,
      undefined,
      (toolUseId, origin) => resolver.register(toolUseId, origin),
      outbound,
    )) {
      // Drain both sequential SDK turns.
    }
    expect(await oldTask).toBe("task-notification")
    expect(await human).toBe("human")
    expect(outbound.current()).toBe("unknown")
  })
})

test("Board invalidation wakes only the exact coordinator-owned gate without a user decision", () => {
  const coordinator = new AgentCoordinator({
    store: createFakeStore() as never,
    onStateChange: () => {},
  })
  const wakes: string[] = []
  coordinator.pendingTransferGates.set("chat-1", {
    transferId: "transfer-1",
    published: true,
    respond: (decision) => wakes.push(`user:${decision}`),
    invalidate: () => wakes.push("transfer:invalidated"),
  })
  coordinator.pendingCheckupGates.set("chat-2", {
    checkupId: "checkup-1",
    published: true,
    respond: (decision) => wakes.push(`user:${decision}`),
    invalidate: () => wakes.push("checkup:invalidated"),
  })

  coordinator.invalidateMemoryGate({ kind: "transfer", chatId: "chat-1", gateId: "other" })
  coordinator.invalidateMemoryGate({ kind: "checkup", chatId: "chat-1", gateId: "checkup-1" })
  coordinator.invalidateMemoryGate({ kind: "transfer", chatId: "chat-1", gateId: "transfer-1" })
  coordinator.invalidateMemoryGate({ kind: "checkup", chatId: "chat-2", gateId: "checkup-1" })

  expect(wakes).toEqual(["transfer:invalidated", "checkup:invalidated"])
  expect(wakes.some((wake) => wake.startsWith("user:"))).toBe(false)
})

describe("normalizeClaudeStreamMessage", () => {
  test("normalizes assistant tool calls", () => {
    const entries = normalizeClaudeStreamMessage({
      type: "assistant",
      uuid: "msg-1",
      message: {
        content: [
          {
            type: "tool_use",
            id: "tool-1",
            name: "Bash",
            input: {
              command: "pwd",
              timeout: 1000,
            },
          },
        ],
      },
    })

    expect(entries).toHaveLength(1)
    expect(entries[0]?.kind).toBe("tool_call")
    if (entries[0]?.kind !== "tool_call") throw new Error("unexpected entry")
    expect(entries[0].tool.toolKind).toBe("bash")
  })

  test("normalizes result messages", () => {
    const entries = normalizeClaudeStreamMessage({
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 3210,
      result: "done",
    })

    expect(entries).toHaveLength(1)
    expect(entries[0]?.kind).toBe("result")
    if (entries[0]?.kind !== "result") throw new Error("unexpected entry")
    expect(entries[0].durationMs).toBe(3210)
  })

  test("normalizes Claude usage snapshots from SDK usage payloads", () => {
    const snapshot = normalizeClaudeUsageSnapshot({
      input_tokens: 4,
      cache_creation_input_tokens: 2715,
      cache_read_input_tokens: 21144,
      output_tokens: 679,
      tool_uses: 2,
      duration_ms: 654,
    }, 200_000)

    expect(snapshot).toEqual({
      usedTokens: 24_542,
      inputTokens: 23_863,
      cachedInputTokens: 21_144,
      outputTokens: 679,
      lastUsedTokens: 24_542,
      lastInputTokens: 23_863,
      lastCachedInputTokens: 21_144,
      lastOutputTokens: 679,
      toolUses: 2,
      durationMs: 654,
      maxTokens: 200_000,
      compactsAutomatically: true,
    })
  })

  test("reads current context usage from the nested assistant message instead of turn totals", () => {
    const snapshot = normalizeClaudeAssistantUsageSnapshot({
      type: "assistant",
      message: {
        id: "assistant-1",
        usage: {
          input_tokens: 417,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 25_344,
          output_tokens: 0,
        },
      },
      // The SDK result for this tool-heavy turn later reports 546,874
      // cumulative tokens; that value is not the current context window.
      usage: {
        input_tokens: 4_847,
        cache_read_input_tokens: 532_864,
        output_tokens: 9_163,
      },
    }, 200_000)

    expect(snapshot).toMatchObject({
      usedTokens: 25_761,
      inputTokens: 25_761,
      maxTokens: 200_000,
    })
  })

  test("reads the max Claude context window from modelUsage", () => {
    expect(maxClaudeContextWindowFromModelUsage({
      "claude-opus-4-6": {
        contextWindow: 200_000,
      },
      "claude-opus-4-6[1m]": {
        contextWindow: 1_000_000,
      },
    })).toBe(1_000_000)
  })
})

describe("attachment prompt helpers", () => {
  test("appends a structured attachment hint block for all attachment kinds", () => {
    const attachments: ChatAttachment[] = [
      {
        id: "image-1",
        kind: "image",
        displayName: "shot.png",
        absolutePath: "/tmp/project/.memosync/uploads/shot.png",
        relativePath: "./.memosync/uploads/shot.png",
        contentUrl: "/api/projects/project-1/uploads/shot.png/content",
        mimeType: "image/png",
        size: 512,
      },
      {
        id: "file-1",
        kind: "file",
        displayName: "spec.pdf",
        absolutePath: "/tmp/project/.memosync/uploads/spec.pdf",
        relativePath: "./.memosync/uploads/spec.pdf",
        contentUrl: "/api/projects/project-1/uploads/spec.pdf/content",
        mimeType: "application/pdf",
        size: 1234,
      },
    ]

    const prompt = buildPromptText("Review these", attachments)
    expect(prompt).toContain("<memosync-attachments>")
    expect(prompt).toContain('path="/tmp/project/.memosync/uploads/shot.png"')
    expect(prompt).toContain('project_path="./.memosync/uploads/spec.pdf"')
  })

  test("supports attachment-only prompts", () => {
    const attachments: ChatAttachment[] = [{
      id: "file-1",
      kind: "file",
      displayName: "todo.txt",
      absolutePath: "/tmp/project/.memosync/uploads/todo.txt",
      relativePath: "./.memosync/uploads/todo.txt",
      contentUrl: "/api/projects/project-1/uploads/todo.txt/content",
      mimeType: "text/plain",
      size: 32,
    }]

    expect(buildPromptText("", attachments)).toContain("Please inspect the attached files.")
  })

  test("escapes xml attribute values for attachment hint markup", () => {
    const hint = buildAttachmentHintText([{
      id: "file-1",
      kind: "file",
      displayName: "\"report\" <draft>.txt",
      absolutePath: "/tmp/project/.memosync/uploads/report.txt",
      relativePath: "./.memosync/uploads/report.txt",
      contentUrl: "/api/projects/project-1/uploads/report.txt/content",
      mimeType: "text/plain",
      size: 64,
    }])

    expect(hint).toContain("&quot;report&quot; &lt;draft&gt;.txt")
  })
})

describe("AgentCoordinator codex integration", () => {
  test("startup keeps a fresh send behind recovered prompts while legacy rejection is pending", async () => {
    const store = createFakeStore()
    const legacy = await store.enqueueMessage("chat-1", { content: " \t/compact", provider: "codex" })
    const next = await store.enqueueMessage("chat-1", { content: "continue the synthetic task", provider: "codex" })
    let releaseRejection!: () => void
    let rejectionStarted = false
    const rejectionGate = new Promise<void>((resolve) => { releaseRejection = resolve })
    const rejectQueuedNativeCommand = store.rejectQueuedNativeCommand.bind(store)
    store.rejectQueuedNativeCommand = async (chatId, rowId) => {
      rejectionStarted = true
      await rejectionGate
      await rejectQueuedNativeCommand(chatId, rowId)
    }
    const queues: Array<AsyncEventQueue<HarnessEvent>> = []
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: {
        async startSession() {},
        async startTurn() {
          const queue = new AsyncEventQueue<HarnessEvent>()
          queues.push(queue)
          return { provider: "codex", stream: queue, interrupt: async () => {}, close: () => queue.close() }
        },
        getCommandRuntime: () => ({
          session: "fixture-session", instance: "fixture-instance", version: "test", alive: () => true,
          compact: async () => {}, restore: async () => {},
        }),
      } as never,
    })
    const prompts = () => store.messages.filter((entry) => entry.kind === "user_prompt").map((entry) => entry.content)
    const finish = (queue: AsyncEventQueue<HarnessEvent>) => {
      queue.push({ type: "transcript", entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" }) })
      queue.close()
    }

    try {
      const recovery = coordinator.drainOrphanedQueues()
      await waitFor(() => rejectionStarted)
      const fresh = "check the synthetic build"
      expect(await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: fresh })).toMatchObject({ queued: true })
      expect(prompts()).toEqual([])
      releaseRejection()
      await recovery
      expect(prompts()).toEqual([next.content])
      await waitFor(() => queues.length === 1)
      finish(queues[0]!)
      await waitFor(() => queues.length === 2)
      expect(prompts()).toEqual([next.content, fresh])
      finish(queues[1]!)
      await waitFor(() => coordinator.getCommandCatalog("chat-1").compact.status === "available")

      expect(store.getQueuedMessages()).toEqual([{ ...legacy, rejection: "stale_native_command" }])
      await expect(coordinator.enqueue({ type: "message.enqueue", chatId: "chat-1", content: "/compact" })).rejects.toThrow("current command catalog")
      await expect(coordinator.steer({ type: "message.steer", chatId: "chat-1", queuedMessageId: legacy.id })).rejects.toThrow("resubmitted")
      expect(store.messages.some((entry) => entry.kind === "interrupted")).toBe(false)
    } finally {
      releaseRejection()
      for (const queue of queues) queue.close()
    }
  })

  test("closes an idle Codex session when its chat is closed", async () => {
    const stopped: string[] = []
    const coordinator = new AgentCoordinator({
      store: createFakeStore() as never,
      onStateChange: () => {},
      codexManager: { stopSession: (chatId: string) => stopped.push(chatId) } as never,
    })
    await coordinator.closeChat("chat-1")
    expect(stopped).toEqual(["chat-1"])
  })

  test("stops idle Codex sessions during server shutdown", async () => {
    let stopped = false
    const coordinator = new AgentCoordinator({
      store: createFakeStore() as never,
      onStateChange: () => {},
      codexManager: { stopAll: () => { stopped = true } } as never,
    })
    await coordinator.shutdownRuntime()
    expect(stopped).toBe(true)
  })

  test("aborts a queued Codex session start when its chat closes", async () => {
    let sessionStarted!: () => void
    const startGate = new Promise<void>((resolve) => { sessionStarted = resolve })
    let sessionSignal: AbortSignal | undefined
    let turnStarted = false
    const stopped: string[] = []
    const coordinator = new AgentCoordinator({
      store: createFakeStore() as never,
      onStateChange: () => {},
      codexManager: {
        async startSession(args: { signal?: AbortSignal }) {
          sessionSignal = args.signal
          sessionStarted()
          return await new Promise((_resolve, reject) => {
            args.signal?.addEventListener("abort", () => reject(new Error("startup aborted")), { once: true })
          })
        },
        async startTurn() {
          turnStarted = true
          throw new Error("turn must not start")
        },
        stopSession: (chatId: string) => stopped.push(chatId),
      } as never,
    })
    const sendResult = coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "first message",
    }).catch((error) => error)
    await startGate

    await coordinator.cancel("chat-1", { hideInterrupted: true })
    await coordinator.closeChat("chat-1")

    expect(sessionSignal?.aborted).toBe(true)
    await expect(sendResult).resolves.toBeInstanceOf(Error)
    expect(turnStarted).toBe(false)
    expect(stopped).toContain("chat-1")
  })

  test("aborts a pending Codex turn-start response instead of waiting for it", async () => {
    let turnRequested!: () => void
    const turnStart = new Promise<void>((resolve) => { turnRequested = resolve })
    let turnSignal: AbortSignal | undefined
    const stopped: string[] = []
    const coordinator = new AgentCoordinator({
      store: createFakeStore() as never,
      onStateChange: () => {},
      codexManager: {
        async startSession() {
          return "codex-session-1"
        },
        async startTurn(args: { signal?: AbortSignal }) {
          turnSignal = args.signal
          turnRequested()
          return await new Promise((_resolve, reject) => {
            args.signal?.addEventListener("abort", () => reject(new Error("turn-start aborted")), { once: true })
          })
        },
        stopSession: (chatId: string) => stopped.push(chatId),
      } as never,
    })
    const sendResult = coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "first message",
    }).catch((error) => error)
    await turnStart

    await coordinator.cancel("chat-1", { hideInterrupted: true })

    expect(turnSignal?.aborted).toBe(true)
    await expect(sendResult).resolves.not.toBeInstanceOf(Error)
    expect(stopped).toContain("chat-1")
  })

  test("aborts a queued Codex session start during server shutdown", async () => {
    let sessionStarted!: () => void
    const startGate = new Promise<void>((resolve) => { sessionStarted = resolve })
    let sessionSignal: AbortSignal | undefined
    let turnStarted = false
    let stopAll = false
    const coordinator = new AgentCoordinator({
      store: createFakeStore() as never,
      onStateChange: () => {},
      codexManager: {
        async startSession(args: { signal?: AbortSignal }) {
          sessionSignal = args.signal
          sessionStarted()
          return await new Promise((_resolve, reject) => {
            args.signal?.addEventListener("abort", () => reject(new Error("startup aborted")), { once: true })
          })
        },
        async startTurn() {
          turnStarted = true
          throw new Error("turn must not start")
        },
        stopAll: () => { stopAll = true },
      } as never,
    })
    const sendResult = coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "first message",
    }).catch((error) => error)
    await startGate

    await coordinator.shutdownRuntime()

    expect(sessionSignal?.aborted).toBe(true)
    await expect(sendResult).resolves.toBeInstanceOf(Error)
    expect(turnStarted).toBe(false)
    expect(stopAll).toBe(true)
  })

  test("generates a chat title in the background on the first user message", async () => {
    let releaseTitle!: () => void
    const titleGate = new Promise<void>((resolve) => {
      releaseTitle = resolve
    })
    const fakeCodexManager = {
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "",
            }),
          }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
      generateTitle: async () => {
        await titleGate
        return {
          title: "Generated title",
          usedFallback: false,
          failureMessage: null,
        }
      },
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "first message",
      model: "gpt-5.4",
    })

    expect(store.chat.title).toBe("first message")
    releaseTitle()
    await waitFor(() => store.chat.title === "Generated title")
    expect(store.messages[0]?.kind).toBe("user_prompt")
  })

  test("does not overwrite a manual rename when background title generation finishes later", async () => {
    let releaseTitle!: () => void
    const titleGate = new Promise<void>((resolve) => {
      releaseTitle = resolve
    })
    const fakeCodexManager = {
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "",
            }),
          }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
      generateTitle: async () => {
        await titleGate
        return {
          title: "Generated title",
          usedFallback: false,
          failureMessage: null,
        }
      },
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "first message",
      model: "gpt-5.4",
    })

    await store.renameChat("chat-1", "Manual title")
    releaseTitle()
    await waitFor(() => store.turnFinishedCount === 1)

    expect(store.chat.title).toBe("Manual title")
  })

  test("reports provider failure without a second rename after the optimistic title", async () => {
    const fakeCodexManager = {
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "",
            }),
          }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const backgroundErrors: string[] = []
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
      generateTitle: async () => ({
        title: "first message",
        usedFallback: true,
        failureMessage: "claude failed conversation title generation: Not authenticated",
      }),
    })
    coordinator.setBackgroundErrorReporter((message) => {
      backgroundErrors.push(message)
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "first message",
      model: "gpt-5.4",
    })

    expect(store.chat.title).toBe("first message")
    await waitFor(() => store.turnFinishedCount === 1)
    expect(store.chat.title).toBe("first message")
    expect(backgroundErrors).toEqual([
      "[title-generation] chat chat-1 failed provider title generation: claude failed conversation title generation: Not authenticated",
    ])
  })

  test("binds codex provider and reuses the session token on later turns", async () => {
    const sessionCalls: Array<{ chatId: string; sessionToken: string | null }> = []
    const fakeCodexManager = {
      async startSession(args: { chatId: string; sessionToken: string | null }) {
        sessionCalls.push({ chatId: args.chatId, sessionToken: args.sessionToken })
      },
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield { type: "session_token" as const, sessionToken: "thread-1" }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "",
            }),
          }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "first",
    })

    await waitFor(() => store.turnFinishedCount === 1)
    expect(store.chat.provider).toBe("codex")
    expect(store.chat.sessionToken).toBe("thread-1")
    expect(sessionCalls).toEqual([{ chatId: "chat-1", sessionToken: null }])

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      content: "second",
    })

    await waitFor(() => store.turnFinishedCount === 2)
    expect(sessionCalls).toEqual([
      { chatId: "chat-1", sessionToken: null },
      { chatId: "chat-1", sessionToken: "thread-1" },
    ])
  })

  test("omits effort for a non-reasoning Codex model and retains the service tier", async () => {
    const sessionCalls: Array<{ chatId: string; sessionToken: string | null; serviceTier?: string }> = []
    const turnCalls: Array<{ effort?: string; serviceTier?: string }> = []

    const fakeCodexManager = {
      async startSession(args: { chatId: string; sessionToken: string | null; serviceTier?: string }) {
        sessionCalls.push({
          chatId: args.chatId,
          sessionToken: args.sessionToken,
          serviceTier: args.serviceTier,
        })
      },
      async startTurn(args: { effort?: string; serviceTier?: string }): Promise<HarnessTurn> {
        turnCalls.push({
          effort: args.effort,
          serviceTier: args.serviceTier,
        })

        async function* stream() {
          yield { type: "session_token" as const, sessionToken: "thread-1" }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "",
            }),
          }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "opt in",
      modelOptions: {
        codex: {
          reasoningEffort: "xhigh",
          fastMode: true,
        },
      },
    })

    await waitFor(() => store.turnFinishedCount === 1)

    expect(sessionCalls).toEqual([{ chatId: "chat-1", sessionToken: null, serviceTier: "fast" }])
    expect(turnCalls).toEqual([{ effort: undefined, serviceTier: "fast" }])
  })

  test("approving synthetic codex ExitPlanMode starts a hidden follow-up turn and can clear context", async () => {
    const sessionCalls: Array<{ chatId: string; sessionToken: string | null }> = []
    const startTurnCalls: Array<{ content: string; planMode: boolean }> = []
    let turnCount = 0

    const fakeCodexManager = {
      async startSession(args: { chatId: string; sessionToken: string | null }) {
        sessionCalls.push({ chatId: args.chatId, sessionToken: args.sessionToken })
      },
      async startTurn(args: {
        content: string
        planMode: boolean
        onToolRequest: (request: any) => Promise<unknown>
      }): Promise<HarnessTurn> {
        startTurnCalls.push({ content: args.content, planMode: args.planMode })
        turnCount += 1

        async function* firstStream() {
          yield { type: "session_token" as const, sessionToken: "thread-1" }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "tool_call",
              tool: {
                kind: "tool",
                toolKind: "exit_plan_mode",
                toolName: "ExitPlanMode",
                toolId: "exit-1",
                input: {
                  plan: "## Plan\n\n- [ ] Ship it",
                  summary: "Plan summary",
                },
              },
            }),
          }
          await args.onToolRequest({
            tool: {
              kind: "tool",
              toolKind: "exit_plan_mode",
              toolName: "ExitPlanMode",
              toolId: "exit-1",
              input: {
                plan: "## Plan\n\n- [ ] Ship it",
                summary: "Plan summary",
              },
            },
          })
        }

        async function* secondStream() {
          yield { type: "session_token" as const, sessionToken: "thread-2" }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "",
            }),
          }
        }

        return {
          provider: "codex",
          stream: turnCount === 1 ? firstStream() : secondStream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "plan this",
      planMode: true,
    })

    await waitFor(() => coordinator.getPendingTool("chat-1")?.toolKind === "exit_plan_mode")

    const receiptId = coordinator.getPendingTool("chat-1")!.toolUseId
    expect(receiptId).not.toBe("exit-1")
    expect(store.messages).toContainEqual(expect.objectContaining({
      kind: "tool_call",
      tool: expect.objectContaining({ toolId: receiptId, toolKind: "exit_plan_mode" }),
    }))
    const response = {
      type: "chat.respondTool" as const,
      chatId: "chat-1",
      toolUseId: receiptId,
      result: {
        confirmed: true,
        clearContext: true,
        message: "Use the fast path",
      },
    }
    // The synthetic native id is not the policy-scoped id shown to the client.
    await expect(coordinator.respondTool({ ...response, toolUseId: "exit-1" }))
      .rejects.toThrow("Tool response does not match active request")
    expect(coordinator.getPendingTool("chat-1")?.toolUseId).toBe(receiptId)
    expect(store.chat.sessionToken).toBe("thread-1")
    expect(store.messages.some((entry) => entry.kind === "context_cleared")).toBe(false)
    expect(startTurnCalls).toHaveLength(1)

    await coordinator.respondTool(response)

    await waitFor(() => store.turnFinishedCount === 1)
    expect(store.messages.filter((entry) => entry.kind === "tool_result")).toEqual([
      expect.objectContaining({ toolId: receiptId, content: response.result }),
    ])

    expect(startTurnCalls).toEqual([
      { content: "plan this", planMode: true },
      { content: "Proceed with the approved plan. Additional guidance: Use the fast path\n\n## Plan\n\n- [ ] Ship it", planMode: false },
    ])
    expect(sessionCalls).toEqual([
      { chatId: "chat-1", sessionToken: null },
      { chatId: "chat-1", sessionToken: null },
    ])
    expect(store.messages.filter((entry) => entry.kind === "user_prompt")).toHaveLength(1)
    expect(store.messages.some((entry) => entry.kind === "context_cleared")).toBe(true)
    expect(store.chat.sessionToken).toBe("thread-2")
  })

  test("a delayed system_init cannot hide a question already awaiting a user", async () => {
    const store = createFakeStore()
    const stream = new AsyncEventQueue<HarnessEvent>()
    let ask!: (request: any) => Promise<unknown>
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange() {},
      codexManager: {
        async startSession() {},
        async startTurn(args: { onToolRequest: typeof ask }): Promise<HarnessTurn> {
          ask = args.onToolRequest
          return { provider: "codex", stream, interrupt: async () => stream.close(), close: () => stream.close() }
        },
        async stopAll() { stream.close() },
        stopSession() {},
      } as never,
    })
    try {
      await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "Review the sample" })
      const answer = ask({ tool: {
        kind: "tool", toolKind: "ask_user_question", toolName: "AskUserQuestion", toolId: "confirm",
        input: { questions: [{ question: "Proceed?", allowCustomAnswer: false, options: [{ label: "Deny" }] }] },
      } })
      await waitFor(() => !!coordinator.getPendingTool("chat-1"))
      const toolUseId = coordinator.getPendingTool("chat-1")!.toolUseId
      stream.push({ type: "transcript", entry: timestamped({
        kind: "system_init", provider: "codex", model: "gpt-5.4", tools: [], agents: [], slashCommands: [], mcpServers: [],
      }) })
      // The next frame is a barrier: init has been processed, not just appended.
      stream.push({ type: "transcript", entry: timestamped({ kind: "assistant_text", text: "Waiting for a decision" }) })
      await waitFor(() => store.messages.some(entry => entry.kind === "assistant_text"))
      expect(coordinator.getActiveStatuses().get("chat-1")).toBe("waiting_for_user")
      expect(coordinator.getActiveStatuses({ forSidebar: true }).get("chat-1")).toBe("waiting_for_user")
      const result = { answers: { "Proceed?": ["Deny"] } }
      await coordinator.respondTool({ type: "chat.respondTool", chatId: "chat-1", toolUseId, result })
      expect(await answer).toEqual(result)
      expect(coordinator.getPendingTool("chat-1")).toBeNull()
      expect(coordinator.getActiveStatuses().get("chat-1")).toBe("running")
    } finally {
      stream.close()
      await coordinator.shutdownRuntime()
    }
  })

  test("cancelling a waiting ask-user-question records a discarded tool result", async () => {
    let releaseInterrupt!: () => void
    const interrupted = new Promise<void>((resolve) => {
      releaseInterrupt = resolve
    })

    const fakeCodexManager = {
      async startSession() {},
      async startTurn(args: {
        onToolRequest: (request: any) => Promise<unknown>
      }): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          void args.onToolRequest({
            tool: {
              kind: "tool",
              toolKind: "ask_user_question",
              toolName: "AskUserQuestion",
              toolId: "question-1",
              input: {
                questions: [{ question: "Provider?" }],
              },
            },
          })
          await interrupted
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {
            releaseInterrupt()
          },
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "ask me something",
    })

    await waitFor(() => coordinator.getPendingTool("chat-1")?.toolKind === "ask_user_question")
    const receiptId = coordinator.getPendingTool("chat-1")!.toolUseId
    await coordinator.cancel("chat-1")

    const discardedResult = store.messages.find((entry) => entry.kind === "tool_result" && entry.toolId === receiptId)
    expect(discardedResult).toBeDefined()
    if (!discardedResult || discardedResult.kind !== "tool_result") {
      throw new Error("missing discarded ask-user-question result")
    }
    expect(discardedResult.content).toEqual({ discarded: true, answers: {} })
    expect(store.messages.some((entry) => entry.kind === "interrupted")).toBe(true)
  })

  test("UI unblocks immediately when result arrives even if stream stays open", async () => {
    let resolveStream!: () => void

    const fakeCodexManager = {
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          // Produce the result event
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 120_000,
              result: "done",
            }),
          }
          // Stream stays open (simulates background tasks still running)
          await new Promise<void>((resolve) => {
            resolveStream = resolve
          })
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {
            resolveStream?.()
          },
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "run something with a background task",
    })

    // Wait for the result message to be persisted
    await waitFor(() => store.messages.some((entry) => entry.kind === "result"))

    // The active turn should be removed even though the stream is still open.
    // This is the key assertion: the UI should show idle (not "Running...")
    // so the user can send new messages without hitting stop.
    expect(coordinator.getActiveStatuses().has("chat-1")).toBe(false)
    expect(store.turnFinishedCount).toBe(1)

    // The stream is still open, so it should be draining
    expect(coordinator.getDrainingChatIds().has("chat-1")).toBe(true)

    // Clean up the hanging stream
    resolveStream()

    // After the stream closes, draining should stop
    await waitFor(() => !coordinator.getDrainingChatIds().has("chat-1"))
  })

  test("stopDraining closes the stream and removes from draining set", async () => {
    let resolveStream!: () => void
    let streamClosed = false

    const fakeCodexManager = {
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "done",
            }),
          }
          await new Promise<void>((resolve) => {
            resolveStream = resolve
          })
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {
            streamClosed = true
            resolveStream?.()
          },
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "work",
    })

    await waitFor(() => coordinator.getDrainingChatIds().has("chat-1"))

    await coordinator.stopDraining("chat-1")

    expect(coordinator.getDrainingChatIds().has("chat-1")).toBe(false)
    expect(streamClosed).toBe(true)
  })

  test("cancel immediately removes active turn so UI shows idle", async () => {
    let resolveInterrupt!: () => void
    const interruptCalled = new Promise<void>((resolve) => {
      resolveInterrupt = resolve
    })
    // interrupt() that hangs until we resolve it — simulating a slow SDK
    let interruptDone = false

    const fakeCodexManager = {
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          // Stream that never ends (simulates the SDK hanging)
          await new Promise(() => {})
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {
            resolveInterrupt()
            // Hang to simulate a slow interrupt
            await new Promise<void>((resolve) => {
              setTimeout(() => {
                interruptDone = true
                resolve()
              }, 100)
            })
          },
          close: () => {},
        }
      },
    }

    const stateChanges: number[] = []
    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {
        stateChanges.push(Date.now())
      },
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "do something",
    })

    // Wait for the turn to be running
    await waitFor(() => coordinator.getActiveStatuses().get("chat-1") === "running")

    // Cancel — this should immediately remove from active turns
    const cancelPromise = coordinator.cancel("chat-1")

    // The turn should be removed from activeTurns immediately,
    // BEFORE interrupt() resolves
    await interruptCalled
    expect(coordinator.getActiveStatuses().has("chat-1")).toBe(false)
    expect(interruptDone).toBe(false) // interrupt is still in progress

    await cancelPromise

    // Verify only one "interrupted" message was appended
    const interruptedMessages = store.messages.filter((entry) => entry.kind === "interrupted")
    expect(interruptedMessages).toHaveLength(1)
  })

  test("concurrent Stop requests retain one copy of the exact Codex partial reply", async () => {
    let resolveStream!: () => void

    const fakeCodexManager = {
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield { type: "assistant_delta" as const, itemId: "fixture-item", delta: "  Incomplete" }
          yield { type: "assistant_delta" as const, itemId: "fixture-item", delta: "\nreply " }
          await new Promise<void>((resolve) => {
            resolveStream = resolve
          })
          yield { type: "transcript" as const, itemId: "fixture-item", entry: timestamped({
            kind: "assistant_text", text: "  Incomplete\nreply with late text",
          }) }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {
            resolveStream()
          },
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "work",
    })

    await waitFor(() => coordinator.getStreamingAssistantTexts().get("chat-1") === "  Incomplete\nreply ")

    // Fire multiple cancel calls concurrently (simulating repeated stop button clicks)
    await Promise.all([
      coordinator.cancel("chat-1", { preserveStreamingText: true }),
      coordinator.cancel("chat-1", { preserveStreamingText: true }),
      coordinator.cancel("chat-1", { preserveStreamingText: true }),
    ])

    // Only one "interrupted" message should exist
    const interruptedMessages = store.messages.filter((entry) => entry.kind === "interrupted")
    expect(interruptedMessages).toEqual([expect.objectContaining({ assistantText: "  Incomplete\nreply " })])
    expect(store.messages.some((entry) => entry.kind === "assistant_text")).toBe(false)
    expect(coordinator.getStreamingAssistantTexts().has("chat-1")).toBe(false)
  })

  test("a failed Stop write releases the cancelled Codex turn and stops its stream", async () => {
    const store = createFakeStore()
    const appendMessage = store.appendMessage.bind(store)
    store.appendMessage = async (chatId, message) => {
      if (message.kind === "interrupted") throw new Error("fixture: cancellation write failed")
      return await appendMessage(chatId, message)
    }
    const queues: Array<AsyncEventQueue<HarnessEvent>> = []
    let interrupts = 0
    const coordinator = new AgentCoordinator({
      store: store as never, onStateChange() {},
      codexManager: {
        async startSession() {},
        async startTurn() {
          const queue = new AsyncEventQueue<HarnessEvent>()
          queues.push(queue)
          return {
            provider: "codex", stream: queue,
            interrupt: async () => {
              interrupts += 1
              queue.push({ type: "assistant_delta", delta: "late fixture text" })
            },
            close: () => queue.close(),
          }
        },
      } as never,
    })
    const send = (content: string) => coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content })

    try {
      await send("first fixture task")
      queues[0]!.push({ type: "assistant_delta", delta: "partial fixture text" })
      await waitFor(() => coordinator.getStreamingAssistantTexts().has("chat-1"))
      await expect(coordinator.cancel("chat-1", { preserveStreamingText: true })).rejects.toThrow("cancellation write failed")
      expect(interrupts).toBe(1)
      expect(coordinator.getActiveStatuses().has("chat-1")).toBe(false)
      expect(coordinator.getStreamingAssistantTexts().has("chat-1")).toBe(false)

      store.appendMessage = appendMessage
      await send("second fixture task")
      expect(queues).toHaveLength(2)
      expect(store.messages.filter((message) => message.kind === "user_prompt").map((message) => message.content))
        .toEqual(["first fixture task", "second fixture task"])
    } finally {
      for (const queue of queues) queue.close()
    }
  })

  test("runTurn stops processing events after cancel", async () => {
    let resolveStream!: () => void

    const fakeCodexManager = {
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          // Wait for cancel, then yield another event that should be ignored
          await new Promise<void>((resolve) => {
            resolveStream = resolve
          })
          // This event arrives after cancel — should not be processed
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "assistant_text",
              text: "this should be ignored after cancel",
            }),
          }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {
            resolveStream()
          },
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "work",
    })

    await waitFor(() => coordinator.getActiveStatuses().get("chat-1") === "running")

    const messageCountBefore = store.messages.filter((entry) => entry.kind === "assistant_text").length
    await coordinator.cancel("chat-1")

    // Give the stream time to yield the extra event
    await new Promise((resolve) => setTimeout(resolve, 50))

    const postCancelTextMessages = store.messages.filter((entry) => entry.kind === "assistant_text")
    expect(postCancelTextMessages.length).toBe(messageCountBefore)
  })

  test("cancelling a waiting codex exit-plan prompt discards it without starting a follow-up turn", async () => {
    let releaseInterrupt!: () => void
    const interrupted = new Promise<void>((resolve) => {
      releaseInterrupt = resolve
    })
    const startTurnCalls: string[] = []

    const fakeCodexManager = {
      async startSession() {},
      async startTurn(args: {
        content: string
        onToolRequest: (request: any) => Promise<unknown>
      }): Promise<HarnessTurn> {
        startTurnCalls.push(args.content)

        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "tool_call",
              tool: {
                kind: "tool",
                toolKind: "exit_plan_mode",
                toolName: "ExitPlanMode",
                toolId: "exit-1",
                input: {
                  plan: "## Plan",
                },
              },
            }),
          }
          await args.onToolRequest({
            tool: {
              kind: "tool",
              toolKind: "exit_plan_mode",
              toolName: "ExitPlanMode",
              toolId: "exit-1",
              input: {
                plan: "## Plan",
              },
            },
          })
          await interrupted
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {
            releaseInterrupt()
          },
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "plan this",
      planMode: true,
    })

    await waitFor(() => coordinator.getPendingTool("chat-1")?.toolKind === "exit_plan_mode")
    const receiptId = coordinator.getPendingTool("chat-1")!.toolUseId
    await coordinator.cancel("chat-1")

    const discardedResult = store.messages.find((entry) => entry.kind === "tool_result" && entry.toolId === receiptId)
    expect(discardedResult).toBeDefined()
    if (!discardedResult || discardedResult.kind !== "tool_result") {
      throw new Error("missing discarded exit-plan result")
    }
    expect(discardedResult.content).toEqual({ discarded: true })
    expect(startTurnCalls).toEqual(["plan this"])
  })
})

describe("AgentCoordinator claude integration", () => {
  test("cancels a deferred Claude startup once and allows a later turn", async () => {
    let releaseStartup!: () => void
    let markStartupEntered!: () => void
    const startupEntered = new Promise<void>((resolve) => {
      markStartupEntered = resolve
    })
    const deferredStartup = new Promise<void>((resolve) => {
      releaseStartup = resolve
    })
    let startupCount = 0
    let firstSessionCloseCount = 0
    const prompts: string[] = []
    const firstEvents = new AsyncEventQueue<any>()
    const secondEvents = new AsyncEventQueue<any>()
    const createSession = (events: AsyncEventQueue<any>, close: () => void) => ({
      provider: "claude" as const,
      stream: events,
      getAccountInfo: async () => null,
      interrupt: async () => {},
      close,
      setModel: async () => {},
      setPermissionMode: async () => {},
      sendPrompt: async (content: string) => {
        prompts.push(content)
        events.push({
          type: "transcript" as const,
          entry: timestamped({
            kind: "result",
            subtype: "success",
            isError: false,
            durationMs: 0,
            result: "done",
          }),
        })
      },
    })
    const store = createFakeStore()
    store.chat.title = "Existing Chat"
    let cancelledCount = 0
    let failedCount = 0
    store.recordTurnCancelled = async () => {
      cancelledCount += 1
    }
    store.recordTurnFailed = async () => {
      failedCount += 1
      return undefined as never
    }
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => {
        startupCount += 1
        if (startupCount === 1) {
          markStartupEntered()
          await deferredStartup
          return createSession(firstEvents, () => {
            firstSessionCloseCount += 1
          })
        }
        return createSession(secondEvents, () => {})
      },
    })

    const firstSend = coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "cancel before startup completes",
      model: "claude-opus-4-1",
    })
    await startupEntered
    await Promise.all([coordinator.cancel("chat-1"), coordinator.cancel("chat-1")])
    releaseStartup()
    await firstSend

    expect(prompts).toEqual([])
    expect(firstSessionCloseCount).toBe(1)
    expect(cancelledCount).toBe(1)
    expect(failedCount).toBe(0)
    expect(store.messages.filter((entry) => entry.kind === "interrupted")).toHaveLength(1)

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "later successful turn",
      model: "claude-opus-4-1",
    })
    await waitFor(() => store.turnFinishedCount === 1)

    expect(prompts).toEqual(["later successful turn"])
    expect(failedCount).toBe(0)
    firstEvents.close()
    secondEvents.close()
  })

  test("cancels while Codex session startup is pending without dispatching a turn", async () => {
    let releaseStartup!: () => void
    let markStartupEntered!: () => void
    const startupEntered = new Promise<void>((resolve) => {
      markStartupEntered = resolve
    })
    const deferredStartup = new Promise<void>((resolve) => {
      releaseStartup = resolve
    })
    let startTurnCount = 0
    let stopSessionCount = 0
    const store = createFakeStore()
    store.chat.title = "Existing Chat"
    let cancelledCount = 0
    store.recordTurnCancelled = async () => {
      cancelledCount += 1
    }
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      codexManager: {
        startSession: async () => {
          markStartupEntered()
          await deferredStartup
          return "thread-1"
        },
        startTurn: async () => {
          startTurnCount += 1
          throw new Error("unexpected Codex dispatch")
        },
        stopSession: () => {
          stopSessionCount += 1
        },
      } as never,
    })

    const send = coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "cancel before dispatch",
      model: "gpt-5.4",
    })
    await startupEntered
    await Promise.all([coordinator.cancel("chat-1"), coordinator.cancel("chat-1")])
    releaseStartup()
    await send

    expect(startTurnCount).toBe(0)
    expect(stopSessionCount).toBe(1)
    expect(cancelledCount).toBe(1)
    expect(store.messages.filter((entry) => entry.kind === "interrupted")).toHaveLength(1)
  })

  test("closes cancelled Codex turn startup without waiting for an interrupt acknowledgement and drains the queue", async () => {
    const store = createFakeStore()
    store.chat.title = "Existing Chat"
    let releaseStartup!: () => void
    let markStartupEntered!: () => void
    let releaseInterrupt!: () => void
    const startupEntered = new Promise<void>((resolve) => { markStartupEntered = resolve })
    const startupGate = new Promise<void>((resolve) => { releaseStartup = resolve })
    const interruptGate = new Promise<void>((resolve) => { releaseInterrupt = resolve })
    const firstEvents = new AsyncEventQueue<any>()
    const nextEvents = new AsyncEventQueue<any>()
    const prompts: string[] = []
    let stopSessionCount = 0
    let interruptCount = 0
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: {
        startSession: async () => "thread-1",
        startTurn: async (args: { content: string }) => {
          prompts.push(args.content)
          if (prompts.length === 1) {
            markStartupEntered()
            await startupGate
            return {
              provider: "codex",
              stream: firstEvents,
              interrupt: async () => { interruptCount += 1; await interruptGate },
              close: () => firstEvents.close(),
            }
          }
          nextEvents.push({
            type: "transcript",
            entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" }),
          })
          nextEvents.close()
          return {
            provider: "codex",
            stream: nextEvents,
            interrupt: async () => {},
            close: () => nextEvents.close(),
          }
        },
        stopSession: () => { stopSessionCount += 1; firstEvents.close() },
      } as never,
    })
    const send = coordinator.send({
      type: "chat.send", chatId: "chat-1", provider: "codex", content: "cancel during turn start", model: "gpt-5.4",
    })
    try {
      await startupEntered
      const queued = await coordinator.send({
        type: "chat.send", chatId: "chat-1", provider: "codex", content: "next queued turn", model: "gpt-5.4",
      })
      expect(queued).toMatchObject({ queued: true })
      await coordinator.cancel("chat-1")
      releaseStartup()
      await waitFor(() => stopSessionCount === 1, 7_000)
      await send
      await waitFor(() => store.turnFinishedCount === 1)
      expect(interruptCount).toBe(0)
      expect(prompts).toEqual(["cancel during turn start", "next queued turn"])
      expect(store.queuedMessages).toHaveLength(0)
      expect(store.messages.filter((entry) => entry.kind === "interrupted")).toHaveLength(1)
    } finally {
      releaseStartup()
      releaseInterrupt()
      firstEvents.close()
      nextEvents.close()
      await send
    }
  }, 10_000)

  test("reuses a persistent Claude session across turns", async () => {
    const events = new AsyncEventQueue<any>()
    const startSessionCalls: Array<{ model: string; planMode: boolean; sessionToken: string | null }> = []
    const prompts: string[] = []

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        startSessionCalls.push({
          model: args.model,
          planMode: args.planMode,
          sessionToken: args.sessionToken,
        })

        return {
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (content: string) => {
            prompts.push(content)
            if (prompts.length === 1) {
              events.push({ type: "session_token" as const, sessionToken: "claude-session-1" })
              events.push({
                type: "transcript" as const,
                entry: timestamped({
                  kind: "system_init",
                  provider: "claude",
                  model: "claude-opus-4-1",
                  tools: [],
                  agents: [],
                  slashCommands: [],
                  mcpServers: [],
                }),
              })
            }
            events.push({
              type: "transcript" as const,
              entry: timestamped({
                kind: "result",
                subtype: "success",
                isError: false,
                durationMs: 0,
                result: "done",
              }),
            })
          },
        }
      },
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "start background task",
      model: "claude-opus-4-1",
    })
    await waitFor(() => store.turnFinishedCount === 1)

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "check task output",
      model: "claude-opus-4-1",
    })
    await waitFor(() => store.turnFinishedCount === 2)

    expect(startSessionCalls).toHaveLength(1)
    expect(startSessionCalls[0]?.planMode).toBe(false)
    expect(startSessionCalls[0]?.sessionToken).toBeNull()
    expect(prompts).toEqual(["start background task", "check task output"])
    expect(store.chat.sessionToken).toBe("claude-session-1")

    events.close()
  })

  test("keeps reused Claude configuration caches in sync when cancellation races a setter", async () => {
    for (const setting of ["model", "permission"] as const) {
      const events = new AsyncEventQueue<any>()
      const store = createFakeStore()
      const prompts: string[] = []
      let runtimeModel = "opus"
      let runtimePlanMode = false
      let releaseSetter!: () => void
      let setterEntered!: () => void
      const setterStarted = new Promise<void>((resolve) => { setterEntered = resolve })
      const setterGate = new Promise<void>((resolve) => { releaseSetter = resolve })
      let setterCalls = 0

      const coordinator = new AgentCoordinator({
        claudeSessionFileExists: () => true,
        store: store as never,
        onStateChange: () => {},
        startClaudeSession: async () => ({
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => {},
          setModel: async (model: string) => {
            setterCalls += 1
            runtimeModel = model
            if (setting === "model" && setterCalls === 1) {
              setterEntered()
              await setterGate
            }
          },
          setPermissionMode: async (planMode: boolean) => {
            setterCalls += 1
            runtimePlanMode = planMode
            if (setting === "permission" && setterCalls === 1) {
              setterEntered()
              await setterGate
            }
          },
          sendPrompt: async (content: string) => {
            prompts.push(content)
            events.push({
              type: "transcript" as const,
              entry: timestamped({
                kind: "result",
                subtype: "success",
                isError: false,
                durationMs: 0,
                result: "done",
              }),
            })
          },
        }),
      })

      await coordinator.send({
        type: "chat.send",
        chatId: "chat-1",
        provider: "claude",
        content: "initial",
        model: "opus",
        planMode: false,
      })
      await waitFor(() => store.turnFinishedCount === 1)
      await Bun.sleep(10)

      const cancelled = coordinator.send({
        type: "chat.send",
        chatId: "chat-1",
        provider: "claude",
        content: "cancelled",
        model: setting === "model" ? "sonnet" : "opus",
        planMode: setting === "permission",
      })
      await setterStarted
      const cancelling = coordinator.cancel("chat-1")
      releaseSetter()
      await Promise.all([cancelled, cancelling])

      expect(prompts).toEqual(["initial"])
      expect(setting === "model" ? runtimeModel : runtimePlanMode).toBe(
        setting === "model" ? "sonnet" : true,
      )

      await coordinator.send({
        type: "chat.send",
        chatId: "chat-1",
        provider: "claude",
        content: "restored",
        model: "opus",
        planMode: false,
      })
      await waitFor(() => store.turnFinishedCount === 2)
      expect(prompts).toEqual(["initial", "restored"])
      expect(setting === "model" ? runtimeModel : runtimePlanMode).toBe(setting === "model" ? "opus" : false)
      events.close()
    }
  })

  test("does not duplicate cancellation while active sendPrompt is pending", async () => {
    const events = new AsyncEventQueue<any>()
    const store = createFakeStore()
    let cancellationCount = 0
    store.recordTurnCancelled = async () => {
      cancellationCount += 1
    }
    let releasePrompt!: () => void
    let promptStarted!: () => void
    const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve })
    const promptEntered = new Promise<void>((resolve) => { promptStarted = resolve })
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => events.close(),
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async () => {
          promptStarted()
          await promptGate
        },
      }),
    })

    const send = coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "pending",
      model: "claude-opus-4-1",
    })
    await promptEntered
    await coordinator.cancel("chat-1")
    await coordinator.cancel("chat-1")
    expect(store.messages.filter((entry) => entry.kind === "interrupted")).toHaveLength(1)
    expect(cancellationCount).toBe(1)
    releasePrompt()
    await send
    events.close()
  })

  test("drains a queued message after canceled SDK startup fully unwinds", async () => {
    const events = new AsyncEventQueue<any>()
    const store = createFakeStore()
    let releaseStartup!: () => void
    let startupEntered!: () => void
    const startupGate = new Promise<void>((resolve) => { releaseStartup = resolve })
    const startupReady = new Promise<void>((resolve) => { startupEntered = resolve })
    let startCalls = 0
    let closeCount = 0
    const prompts: string[] = []
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => {
        startCalls += 1
        if (startCalls === 1) {
          startupEntered()
          await startupGate
        }
        return {
          provider: "claude" as const,
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => { closeCount += 1 },
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (content: string) => {
            prompts.push(content)
            events.push({
              type: "transcript" as const,
              entry: timestamped({
                kind: "result",
                subtype: "success",
                isError: false,
                durationMs: 0,
                result: "done",
              }),
            })
          },
        }
      },
    })

    const first = coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "first",
      model: "claude-opus-4-1",
    })
    await startupReady
    const second = await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "second",
      model: "claude-opus-4-1",
    })
    expect("queuedMessageId" in second).toBe(true)
    await coordinator.cancel("chat-1")
    releaseStartup()
    await first
    await waitFor(() => store.turnFinishedCount === 1)
    expect(prompts).toEqual(["second"])
    expect(startCalls).toBe(2)
    expect(closeCount).toBe(1)
    expect(coordinator.getActiveStatuses().has("chat-1")).toBe(false)
    events.close()
  })

  test("Claude final results clear running state without using draining mode", async () => {
    const events = new AsyncEventQueue<any>()

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async () => {
          events.push({
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "claude",
              model: "claude-opus-4-1",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          })
          events.push({
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "done",
            }),
          })
        },
      }),
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "run something",
      model: "claude-opus-4-1",
    })

    await waitFor(() => store.turnFinishedCount === 1)
    expect(coordinator.getActiveStatuses().has("chat-1")).toBe(false)
    expect(coordinator.getDrainingChatIds().has("chat-1")).toBe(false)

    events.close()
  })

  test("task-notification results do not consume the user FIFO or finish its turn", async () => {
    const events = new AsyncEventQueue<any>()
    const store = createFakeStore()
    const diagnostics: string[] = []
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => events.close(),
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async () => {},
      }),
    })
    coordinator.setBackgroundErrorReporter((message) => diagnostics.push(message))

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "user work",
      model: "claude-opus-4-1",
    })

    events.push({
      type: "transcript",
      origin: "task-notification",
      entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 10, result: "background done" }),
    })
    await waitFor(() => diagnostics.some((message) => message.includes("claude-background-event")))
    expect(store.messages.some((entry) => entry.kind === "result" && entry.result === "background done")).toBe(false)
    expect(coordinator.getActiveStatuses().has("chat-1")).toBe(true)
    expect(store.turnFinishedCount).toBe(0)

    events.push({
      type: "transcript",
      origin: "human",
      entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 20, result: "user done" }),
    })
    await waitFor(() => store.turnFinishedCount === 1)
    expect(coordinator.getActiveStatuses().has("chat-1")).toBe(false)
    events.close()
  })

  test("started Stop no-result releases only its exact outbound provenance reservation", async () => {
    const sdkEvents = new AsyncEventQueue<any>()
    const outboundOrigins = new ClaudeOutboundOriginTracker()
    const toolOrigins = new ClaudeToolOriginResolver()
    const discardedSeqs: number[][] = []
    const store = createFakeStore()
    let promptCount = 0
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        stream: createClaudeHarnessStream(
          sdkEvents as never,
          undefined,
          (toolUseId, origin) => toolOrigins.register(toolUseId, origin),
          outboundOrigins,
        ),
        getAccountInfo: async () => null,
        // Reproduce the exceptional path: Stop receives no cancelled result.
        interrupt: async () => {},
        close: () => sdkEvents.close(),
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async (_content, context) => {
          outboundOrigins.beginHumanTurn(context?.promptSeq)
          promptCount += 1
          sdkEvents.push({
            type: "system",
            subtype: "init",
            session_id: "persistent-stop-session",
            model: "claude-opus-4-1",
            tools: [],
            slash_commands: [],
            mcp_servers: [],
          })
        },
        discardHumanTurnReservations: (promptSeqs) => {
          discardedSeqs.push([...promptSeqs])
          return outboundOrigins.discardHumanTurnReservations(promptSeqs)
        },
      }),
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "first user prompt",
      model: "claude-opus-4-1",
    })
    await waitFor(() => store.messages.filter((entry) => entry.kind === "system_init").length === 1)
    await coordinator.cancel("chat-1")

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "second user prompt",
      model: "claude-opus-4-1",
    })
    await waitFor(() => discardedSeqs.length === 1)
    expect(promptCount).toBe(2)
    expect(discardedSeqs).toEqual([[1]])
    // Sequence 1 was discarded, but sequence 2 still owns human provenance.
    expect(outboundOrigins.current()).toBe("human")

    sdkEvents.push({
      type: "result",
      session_id: "persistent-stop-session",
      subtype: "success",
      is_error: false,
      duration_ms: 1,
      result: "second turn done",
    })
    await waitFor(() => store.turnFinishedCount === 1)
    await waitFor(() => outboundOrigins.current() === "unknown")

    // With both exact user reservations settled, a later originless
    // synthetic root cannot borrow human authority for its tool call.
    const controller = new AbortController()
    const syntheticToolOrigin = toolOrigins.take("post-stop-synthetic-tool", controller.signal, 1_000)
    sdkEvents.push({
      type: "user",
      isSynthetic: true,
      parent_tool_use_id: null,
      message: { role: "user", content: "internal continuation" },
    })
    sdkEvents.push({
      type: "assistant",
      session_id: "persistent-stop-session",
      message: {
        content: [{ type: "tool_use", id: "post-stop-synthetic-tool", name: "Edit", input: {} }],
      },
    })
    expect(await syntheticToolOrigin).not.toBe("human")
    await waitFor(() => !store.messages.some((entry) => (
      entry.kind === "tool_call" && entry.tool.toolId === "post-stop-synthetic-tool"
    )))
    sdkEvents.close()
  })

  function createStopHarness(opts: { emitInitForFirstPrompt: boolean }) {
    const order: string[] = []
    const sessions: AsyncEventQueue<any>[] = []
    const startTokens: Array<string | null> = []
    const prompts: string[] = []
    const store = createFakeStore()
    const init = (events: AsyncEventQueue<any>) => events.push({
      type: "transcript" as const,
      origin: "human",
      entry: timestamped({
        kind: "system_init",
        provider: "claude",
        model: "claude-opus-4-1",
        tools: [],
        agents: [],
        slashCommands: [],
        mcpServers: [],
      }),
    })
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        const sessionNumber = sessions.length + 1
        startTokens.push(args.sessionToken)
        const events = new AsyncEventQueue<any>()
        sessions.push(events)
        async function* stream() {
          try {
            yield* events
          } finally {
            order.push(`pump-ended:${sessionNumber}`)
          }
        }
        let closed = false
        return {
          provider: "claude",
          stream: stream(),
          getAccountInfo: async () => null,
          // Deliberately emit no result/interrupted acknowledgement for a
          // cancelled prompt: the CLI normally acknowledges within 100 ms, but
          // the coordinator must stay correct when it does not.
          interrupt: async () => {},
          close: () => {
            if (closed) return
            closed = true
            order.push(`query-close:${sessionNumber}`)
            events.close()
          },
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (content: string) => {
            prompts.push(content)
            if (prompts.length === 1) {
              events.push({ type: "session_token" as const, sessionToken: "resume-after-stop", origin: "human" })
              if (opts.emitInitForFirstPrompt) init(events)
              return
            }
            init(events)
            events.push({
              type: "transcript" as const,
              origin: "human",
              entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 1, result: "second turn done" }),
            })
          },
        }
      },
    })
    return { order, sessions, startTokens, prompts, store, coordinator }
  }

  test("Stop on a started Claude turn keeps the Claude Query; an unacknowledged cancel is realigned at the next prompt's system_init", async () => {
    const h = createStopHarness({ emitInitForFirstPrompt: true })

    await h.coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "first prompt",
      model: "claude-opus-4-1",
    })
    await waitFor(() => h.store.chat.sessionToken === "resume-after-stop")
    await waitFor(() => h.store.messages.some((entry) => entry.kind === "system_init"))

    await h.coordinator.cancel("chat-1")

    // The provider had started the turn, so the persistent Query survives Stop.
    expect(h.coordinator.claudeSessions.has("chat-1")).toBe(true)
    expect(h.order).toEqual([])

    await h.coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "second prompt",
      model: "claude-opus-4-1",
    })
    // The cancelled prompt was never acknowledged; the next turn's system_init
    // drops that orphaned FIFO entry so this result finishes the right turn.
    await waitFor(() => h.store.turnFinishedCount === 1)

    expect(h.sessions).toHaveLength(1)
    expect(h.startTokens).toEqual([null])
    expect(h.store.messages.filter((entry) => entry.kind === "interrupted")).toHaveLength(1)
    h.sessions[0]!.close()
  })


  test("Stop before Claude started the turn retires the Claude Query and resumes the saved session", async () => {
    const h = createStopHarness({ emitInitForFirstPrompt: false })

    await h.coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "first prompt",
      model: "claude-opus-4-1",
    })
    await waitFor(() => h.store.chat.sessionToken === "resume-after-stop")

    await h.coordinator.cancel("chat-1")

    // No system_init: a positional FIFO cannot tell this turn's late frames
    // from the next turn's, so the Query is retired fail-closed.
    expect(h.order.indexOf("query-close:1")).toBeLessThan(h.order.indexOf("pump-ended:1"))
    expect(h.coordinator.claudeSessions.has("chat-1")).toBe(false)

    await h.coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "second prompt",
      model: "claude-opus-4-1",
    })
    await waitFor(() => h.store.turnFinishedCount === 1)

    expect(h.startTokens).toEqual([null, "resume-after-stop"])
    expect(h.store.messages.filter((entry) => entry.kind === "interrupted")).toHaveLength(1)
    h.sessions[1]!.close()
  })

  test("Claude steer interrupts the active run and immediately sends the steered message", async () => {
    const events = new AsyncEventQueue<any>()
    const prompts: string[] = []

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async (content: string) => {
          prompts.push(content)
          // The run being steered has started (system_init seen).
          if (prompts.length === 1) {
            events.push({ type: "transcript" as const, entry: timestamped({ kind: "system_init", provider: "claude", model: "claude-opus-4-1", tools: [], agents: [], slashCommands: [], mcpServers: [] }) })
          }
        },
      }),
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "first prompt",
      model: "claude-opus-4-1",
    })

    expect(prompts).toEqual(["first prompt"])
    const queued = await coordinator.enqueue({ type: "message.enqueue", chatId: "chat-1", content: "queued follow up", model: "claude-opus-4-1" })
    await coordinator.steer({
      type: "message.steer",
      chatId: "chat-1",
      queuedMessageId: queued.queuedMessageId,
    })

    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toEqual("first prompt")
    expect(prompts[1]).toContain("queued follow up")
    expect(prompts[1]).toContain("<system-message>")
    expect(prompts[1]).toContain("</system-message>")
    expect(store.messages.some((entry) => entry.kind === "interrupted")).toBe(true)

    events.push({
      type: "transcript" as const,
      entry: timestamped({
        kind: "interrupted",
      }),
    })
    expect(coordinator.getActiveStatuses().get("chat-1")).toBe("running")

    events.close()
  })

  test("uses Claude forkSession when starting a forked chat", async () => {
    const startSessionCalls: Array<{ sessionToken: string | null; forkSession: boolean }> = []
    const events = new AsyncEventQueue<any>()
    const store = createFakeStore()
    store.chat.provider = "claude"
    store.chat.pendingForkSessionToken = "claude-parent-1"

    const coordinator = new AgentCoordinator({
      claudeSessionFileExists: () => true,
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        startSessionCalls.push({
          sessionToken: args.sessionToken,
          forkSession: args.forkSession,
        })

        return {
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async () => {
            events.push({ type: "session_token" as const, sessionToken: "claude-fork-1" })
            events.push({
              type: "transcript" as const,
              entry: timestamped({
                kind: "system_init",
                provider: "claude",
                model: "claude-opus-4-1",
                tools: [],
                agents: [],
                slashCommands: [],
                mcpServers: [],
              }),
            })
            events.push({
              type: "transcript" as const,
              entry: timestamped({
                kind: "result",
                subtype: "success",
                isError: false,
                durationMs: 0,
                result: "done",
              }),
            })
          },
        }
      },
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "branch this",
      model: "claude-opus-4-1",
    })

    await waitFor(() => store.turnFinishedCount === 1)

    expect(startSessionCalls).toEqual([{
      sessionToken: "claude-parent-1",
      forkSession: true,
    }])
    expect(store.chat.pendingForkSessionToken).toBeNull()
    events.close()
  })
})

describe("AgentCoordinator Pi startup cancellation", () => {
  test.each(["stop", "close", "shutdown"] as const)("%s during connection resolution cannot start Pi afterwards", async (action) => {
    const store = createFakeStore()
    let entered!: () => void
    let release!: () => void
    const resolving = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    let starts = 0
    const coordinator = new AgentCoordinator({
      store: store as never, onStateChange: () => {},
      resolvePiConnection: async () => { entered(); await gate; return null },
      generateTitle: async () => ({ title: "t", usedFallback: true, failureMessage: null }),
      piManager: {
        startTurn: async () => { starts += 1; throw new Error("cancelled startup dispatched") },
        closeChat() {}, dispose() {},
      } as never,
    })
    const sending = coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "pi", content: "cancel before Pi starts" })
    await resolving
    if (action === "stop") await coordinator.cancel("chat-1")
    else if (action === "close") await coordinator.closeChat("chat-1")
    else await coordinator.shutdownRuntime()
    release()
    await sending
    expect(starts).toBe(0)
    expect(store.messages.some((entry) => entry.kind === "result")).toBe(false)
    expect(coordinator.getActiveStatuses().has("chat-1")).toBe(false)
    await coordinator.shutdownRuntime()
  })

  test("a late aborted Pi turn closes only itself while a newer turn stays active", async () => {
    const store = createFakeStore()
    let entered!: () => void
    let release!: () => void
    const starting = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    const staleEvents = new AsyncEventQueue<any>()
    const freshEvents = new AsyncEventQueue<any>()
    let staleCloses = 0
    let freshCloses = 0
    let attempts = 0
    let startupSignal: AbortSignal | undefined
    const coordinator = new AgentCoordinator({
      store: store as never, onStateChange: () => {},
      generateTitle: async () => ({ title: "t", usedFallback: true, failureMessage: null }),
      resolvePiConnection: async () => ({ provider: "custom", baseUrl: "https://example.test/v1", apiKey: "test" }),
      piManager: {
        startTurn: async (args: { signal?: AbortSignal }) => {
          if (++attempts === 1) {
            startupSignal = args.signal
            entered()
            await gate
            return { provider: "pi", stream: staleEvents, interrupt: async () => {}, close: () => { staleCloses += 1; staleEvents.close() } }
          }
          return { provider: "pi", stream: freshEvents, interrupt: async () => {}, close: () => { freshCloses += 1; freshEvents.close() } }
        },
        closeChat() {}, dispose() {},
      } as never,
    })
    const staleSend = coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "pi", content: "stale prompt" })
    try {
      await starting
      await coordinator.cancel("chat-1")
      expect(startupSignal?.aborted).toBe(true)
      await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "pi", content: "fresh prompt" })
      const freshOwner = coordinator.activeTurns.get("chat-1")
      expect(freshOwner).toBeDefined()
      release()
      await staleSend
      expect(staleCloses).toBe(1)
      expect(freshCloses).toBe(0)
      expect(coordinator.activeTurns.get("chat-1")).toBe(freshOwner)
      expect(store.messages.filter((entry) => entry.kind === "interrupted")).toHaveLength(1)
    } finally {
      release()
      await staleSend
      await coordinator.cancel("chat-1")
      await coordinator.shutdownRuntime()
    }
  })
})

describe("durable queued startup", () => {
  test.each([false, true])("restart never resends a persisted prompt with no provider outcome (queue row removed: %s)", async removed => {
    const directory = mkdtempSync(join(tmpdir(), "queued-store-recovery-"))
    const path = join(directory, "events")
    const store = new EventStore(path)
    await store.initialize()
    const project = await store.openProject(directory, "fixture")
    const chat = await store.createChat(project.id)
    await store.enqueueMessage(chat.id, { id: "persisted-queue", content: "saved task", attachments: [], provider: "codex" })
    await store.appendMessage(chat.id, {
      _id: "persisted-queue", createdAt: Date.now(), kind: "user_prompt", content: "saved task", attachments: [],
    })
    if (removed) await store.removeQueuedMessage(chat.id, "persisted-queue")
    const reloaded = new EventStore(path)
    await reloaded.initialize()
    let starts = 0
    const coordinator = new AgentCoordinator({
      store: reloaded, onStateChange() {},
      codexManager: { async startSession() { starts += 1; throw new Error("must not boot") }, async stopAll() {} } as never,
    })
    try {
      await coordinator.drainOrphanedQueues()
      expect(starts).toBe(0)
      expect(reloaded.getQueuedMessages(chat.id)).toEqual([])
      expect(reloaded.getMessages(chat.id)).toEqual([
        expect.objectContaining({ kind: "user_prompt", _id: "persisted-queue", content: "saved task" }),
      ])
    } finally { await coordinator.shutdownRuntime(); rmSync(directory, { recursive: true, force: true }) }
  })

  function queueAgent(store: EventStore) {
    const queues: Array<AsyncEventQueue<HarnessEvent>> = []
    const starts: unknown[] = []
    const runtimes: Array<EngineRuntime | undefined> = []
    const coordinator = new AgentCoordinator({
      store,
      onStateChange: () => {},
      getMemorySettings: () => ({ enabled: false, learn: false }),
      generateTitle: async () => ({ title: "fixture", usedFallback: true, failureMessage: null }),
      codexManager: {
        async startSession(args: { runtime?: EngineRuntime }) { runtimes.push(args.runtime) },
        async startTurn(args: unknown) {
          starts.push(args)
          const queue = new AsyncEventQueue<HarnessEvent>()
          queues.push(queue)
          return { provider: "codex", stream: queue, interrupt: async () => {}, close: () => queue.close() }
        },
        async stopAll() { for (const queue of queues) queue.close() },
        stopSession() {},
      } as never,
    })
    return { coordinator, queues, starts, runtimes }
  }

  function harness(store = createFakeStore()) {
    const directory = mkdtempSync(join(tmpdir(), "queued-recovery-"))
    let projectAvailable = true
    store.getProject = () => projectAvailable ? { id: "project-1", localPath: directory } : undefined as never
    const { coordinator, queues, starts, runtimes } = queueAgent(store as never)
    const drain = () => (coordinator as unknown as { maybeStartNextQueuedMessage(chatId: string): Promise<boolean> }).maybeStartNextQueuedMessage("chat-1")
    return {
      store, coordinator, starts, runtimes, drain,
      finish() { queues.at(-1)?.close() },
      setProjectAvailable(value: boolean) { projectAvailable = value },
      async cleanup() { for (const queue of queues) queue.close(); await coordinator.shutdownRuntime(); rmSync(directory, { recursive: true, force: true }) },
    }
  }

  async function persistedQueue() {
    const directory = mkdtempSync(join(tmpdir(), "queue-admission-"))
    const store = new EventStore(join(directory, "events"))
    await store.initialize()
    const project = await store.openProject(directory, "fixture")
    const { id: chatId } = await store.createChat(project.id)
    const { coordinator, queues } = queueAgent(store)
    return {
      store, coordinator, queues, chatId,
      send: (content: string) => coordinator.send({ type: "chat.send", chatId, content, provider: "codex" }),
      enqueue: (content: string) => coordinator.enqueue({ type: "message.enqueue", chatId, content, provider: "codex" }),
      prompts: () => store.getMessages(chatId).filter(entry => entry.kind === "user_prompt"),
      result: () => queues.at(-1)!.push({ type: "transcript", entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" }) }),
      async cleanup() { await coordinator.shutdownRuntime(); rmSync(directory, { recursive: true, force: true }) },
    }
  }

  function queuedId(ack: { chatId: string } | { queuedMessageId: string }) {
    if (!("queuedMessageId" in ack)) throw new Error("Expected a queued acknowledgement")
    return ack.queuedMessageId
  }

  test.each(["message.enqueue", "chat.send"] as const)("%s wakes the queue when the turn ends before its insert is durable", async channel => {
    const h = await persistedQueue()
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const enqueue = h.store.enqueueMessage.bind(h.store)
    h.store.enqueueMessage = async (...args) => { entered.resolve(); await release.promise; return enqueue(...args) }
    try {
      await h.send("first")
      const pending = channel === "message.enqueue" ? h.enqueue("second") : h.send("second")
      await entered.promise
      h.result()
      await waitFor(() => h.coordinator.getDrainingChatIds().has(h.chatId))
      await h.coordinator.stopDraining(h.chatId)
      expect(h.store.getQueuedMessages(h.chatId)).toEqual([])
      release.resolve()
      const ack = await pending
      await waitFor(() => h.queues.length === 2)
      expect(h.prompts().slice(1)).toEqual([expect.objectContaining({ _id: queuedId(ack), content: "second" })])
      expect(h.store.getQueuedMessages(h.chatId)).toEqual([])
    } finally { release.resolve(); await h.cleanup() }
  })

  test("a fresh send cannot overtake the durable head while the previous stream is draining", async () => {
    const h = await persistedQueue()
    try {
      await h.send("first")
      const older = await h.enqueue("older")
      h.result() // A result makes this chat idle, but does not end its stream.
      await waitFor(() => h.coordinator.getDrainingChatIds().has(h.chatId))
      const fresh = await h.send("fresh")
      expect(fresh).toMatchObject({ queued: true })
      await waitFor(() => h.queues.length === 2)
      expect(h.prompts().at(-1)?._id).toBe(older.queuedMessageId)
      h.queues[1]!.close()
      await waitFor(() => h.queues.length === 3)
      expect(h.prompts().slice(1).map(entry => entry._id)).toEqual([older.queuedMessageId, queuedId(fresh)])
    } finally { await h.cleanup() }
  })

  test("a fresh send cannot overtake an earlier enqueue writing to disk", async () => {
    const h = await persistedQueue()
    try {
      const first = h.enqueue("older")
      expect(h.store.getQueuedMessages(h.chatId)).toEqual([])
      const [older, fresh] = await Promise.all([first, h.send("fresh")])
      expect(fresh).toMatchObject({ queued: true })
      await waitFor(() => h.queues.length === 1)
      expect(h.prompts().map(entry => entry._id)).toEqual([older.queuedMessageId])
      h.queues[0]!.close()
      await waitFor(() => h.queues.length === 2)
      expect(h.prompts().map(entry => entry._id)).toEqual([older.queuedMessageId, queuedId(fresh)])
    } finally { await h.cleanup() }
  })

  test("a successful policy change wakes a queue whose normal completion was blocked by the change", async () => {
    const h = await persistedQueue()
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const persist = h.store.setExecutionPolicyState.bind(h.store)
    h.store.setExecutionPolicyState = async (...args) => {
      if (args[2]) { entered.resolve(); await release.promise }
      await persist(...args)
    }
    try {
      await h.send("first")
      const queued = await h.enqueue("second")
      const changed = h.coordinator.setExecutionPolicy({
        type: "chat.setExecutionPolicy", chatId: h.chatId, expectedRevision: 1,
        policy: { engine: "codex", approvalPolicy: "never", approvalsReviewer: "user", sandbox: "read-only" },
      })
      await entered.promise
      h.result()
      h.queues[0]!.close()
      await waitFor(() => !h.coordinator.getActiveStatuses().has(h.chatId))
      expect(h.store.getQueuedMessage(h.chatId, queued.queuedMessageId)).not.toBeNull()
      release.resolve()
      expect((await changed).desiredRevision).toBe(2)
      await waitFor(() => h.queues.length === 2)
      expect(h.prompts().slice(1)).toEqual([expect.objectContaining({ _id: queued.queuedMessageId })])
    } finally { release.resolve(); await h.cleanup() }
  })

  test("Stop leaves the queue parked and enqueue-and-steer sends the selected row ahead of it", async () => {
    const h = await persistedQueue()
    try {
      await h.send("first")
      const older = await h.enqueue("older")
      await h.coordinator.cancel(h.chatId)
      // Changing settings while idle is not a request to resume a stopped queue.
      await h.coordinator.setExecutionPolicy({
        type: "chat.setExecutionPolicy", chatId: h.chatId, expectedRevision: 1,
        policy: { engine: "codex", approvalPolicy: "never", approvalsReviewer: "user", sandbox: "read-only" },
      })
      expect(h.queues).toHaveLength(1)
      const selected = await enqueueAndMaybeSteer({
        type: "message.enqueue", chatId: h.chatId, content: "selected", steer: true,
      }, {
        enqueue: command => h.coordinator.enqueue(command), steer: command => h.coordinator.steer(command),
        isQueued: (id, row) => Boolean(h.store.getQueuedMessage(id, row)),
        hasPrompt: (id, row) => h.store.getMessages(id).some(entry => entry.kind === "user_prompt" && entry._id === row),
        remove: (id, row) => h.store.removeQueuedMessage(id, row),
      })
      expect(h.prompts().slice(1)).toEqual([expect.objectContaining({ _id: selected.queuedMessageId, steered: true })])
      expect(h.store.getQueuedMessages(h.chatId).map(row => row.id)).toEqual([older.queuedMessageId])
    } finally { await h.cleanup() }
  })

  test("a failed dispatch leaves the acknowledged row queued without retrying its prompt write", async () => {
    const h = await persistedQueue()
    const errors: string[] = []
    h.coordinator.setBackgroundErrorReporter(message => errors.push(message))
    const append = h.store.appendMessage.bind(h.store)
    h.store.appendMessage = async (...args) => {
      if (args[1].kind === "user_prompt") throw new Error("fixture write failed")
      return append(...args)
    }
    try {
      const queued = await h.enqueue("undelivered")
      await waitFor(() => errors.length > 0)
      expect(errors).toEqual([expect.stringContaining("fixture write failed")])
      expect(h.queues).toHaveLength(0)
      expect(h.store.getQueuedMessages(h.chatId).map(row => row.id)).toEqual([queued.queuedMessageId])
    } finally { await h.cleanup() }
  })

  test("a plain enqueue does not take over while Send now is interrupting the old turn", async () => {
    const h = await persistedQueue()
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    try {
      await h.send("first")
      const older = await h.enqueue("older")
      const selected = await h.enqueue("selected")
      h.coordinator.activeTurns.get(h.chatId)!.turn.interrupt = async () => { entered.resolve(); await release.promise }
      const steering = h.coordinator.steer({ type: "message.steer", chatId: h.chatId, queuedMessageId: selected.queuedMessageId })
      await entered.promise
      const fresh = await h.enqueue("fresh")
      release.resolve()
      await steering
      expect(h.prompts().slice(1)).toEqual([expect.objectContaining({ _id: selected.queuedMessageId, steered: true })])
      expect(h.store.getQueuedMessages(h.chatId).map(row => row.id)).toEqual([older.queuedMessageId, fresh.queuedMessageId])
    } finally { release.resolve(); await h.cleanup() }
  })

  test("keeps the head and following row intact until the prompt is durable", async () => {
    const h = harness()
    const attachment: ChatAttachment = {
      id: "fixture-file", kind: "file", displayName: "notes.txt", absolutePath: "/tmp/fixture/notes.txt",
      relativePath: "notes.txt", contentUrl: "/fixture/notes.txt", mimeType: "text/plain", size: 5,
    }
    const first = await h.store.enqueueMessage("chat-1", { id: "first", content: "first task", attachments: [attachment],
      provider: "codex", model: "gpt-5.4", modelOptions: { codex: { reasoningEffort: "high", fastMode: true } }, planMode: true })
    const second = await h.store.enqueueMessage("chat-1", { id: "second", content: "second task", provider: "codex" })
    try {
      h.setProjectAvailable(false)
      await expect(h.drain()).rejects.toThrow("Project not found")
      expect(h.store.getQueuedMessages()).toEqual([first, second])
      expect(h.store.messages.filter(entry => entry.kind === "user_prompt")).toHaveLength(0)
      h.setProjectAvailable(true)
      expect(await h.drain()).toBe(true)
      expect(h.store.messages.filter(entry => entry.kind === "user_prompt")).toEqual([
        expect.objectContaining({ _id: "first", content: "first task", attachments: [attachment] }),
      ])
      expect(h.store.getQueuedMessages()).toEqual([second])
      expect(h.starts).toHaveLength(1)
      expect(h.store.chat.planMode).toBe(true)
    } finally { await h.cleanup() }
  })

  test("deleting a queued connection keeps FIFO until the user selects another row", async () => {
    const directory = mkdtempSync(join(tmpdir(), "queue-deleted-connection-"))
    const service = await new ModelAccessService({
      keyring: testKeyring, dataDir: directory, env: { HOME: directory },
      readLegacyPi: async () => null, resolveExecutable: fakeExecutableResolver,
    }).initialize()
    const endpoints = [{ protocol: "openai-responses" as const, baseUrl: "http://127.0.0.1:1234/v1" }]
    const a = await service.saveConnection({ name: "A", endpoints, models: [{ id: "model-a" }] })
    const b = await service.saveConnection({ name: "B", endpoints, models: [{ id: "model-b" }] })
    await service.setEngine("codex", { access: { mode: "connection", connectionId: a.id } })
    setModelAccessService(service)
    const h = harness()
    try {
      await h.coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "first task" })
      const queue = (connectionId: string, model: string, content: string) => h.coordinator.enqueue({
        type: "message.enqueue", chatId: "chat-1", provider: "codex", modelOptions: { connectionId }, model, content,
      })
      const blocked = await queue(b.id, "model-b", "Use B first")
      const valid = await queue(a.id, "model-a", "Then use A")
      await service.deleteConnection(b.id)
      h.finish()
      await waitFor(() => h.store.turnFailures.includes("connection-missing"))
      expect(h.starts).toHaveLength(1)
      expect(h.store.getQueuedMessages().map(row => row.id)).toEqual([blocked.queuedMessageId, valid.queuedMessageId])
      await expect(h.drain()).rejects.toThrow("connection-missing")
      expect(h.starts).toHaveLength(1)
      await h.coordinator.steer({ type: "message.steer", chatId: "chat-1", queuedMessageId: valid.queuedMessageId })
      expect(h.runtimes.at(-1)).toMatchObject({ connectionId: a.id, model: "model-a" })
      expect(h.store.messages.filter(m => m.kind === "user_prompt").map(m => m.participantContent)).toEqual(["first task", "Then use A"])
      expect(h.store.getQueuedMessages()).toEqual([expect.objectContaining({
        id: blocked.queuedMessageId, content: "Use B first", model: "model-b", modelOptions: { connectionId: b.id },
      })])
      await h.coordinator.dequeue({ type: "message.dequeue", chatId: "chat-1", queuedMessageId: blocked.queuedMessageId })
      expect(h.store.getQueuedMessages()).toEqual([])
    } finally {
      await h.cleanup()
      setModelAccessService(undefined)
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("a durable prompt with failed queue cleanup is never replayed, including direct steer", async () => {
    const h = harness()
    const first = await h.store.enqueueMessage("chat-1", { id: "first", content: "first task", provider: "codex" })
    const second = await h.store.enqueueMessage("chat-1", { id: "second", content: "second task", provider: "codex" })
    const remove = h.store.removeQueuedMessage.bind(h.store)
    let failCleanup = true
    h.store.removeQueuedMessage = async (chatId, id) => {
      if (id === first.id && failCleanup) throw new Error("fixture cleanup failure")
      await remove(chatId, id)
    }
    const restarted = harness(h.store)
    try {
      expect(await h.drain()).toBe(true)
      expect(h.starts).toHaveLength(1)
      expect(h.store.getQueuedMessages()).toEqual([first, second])
      expect(h.store.messages.filter(entry => entry.kind === "user_prompt")).toEqual([
        expect.objectContaining({ _id: first.id }),
      ])
      await restarted.coordinator.steer({ type: "message.steer", chatId: "chat-1", queuedMessageId: first.id })
      expect(restarted.starts).toHaveLength(0)
      expect(await restarted.drain()).toBe(false)
      expect(restarted.starts).toHaveLength(0)
      failCleanup = false
      expect(await restarted.drain()).toBe(true)
      expect(restarted.starts).toHaveLength(1)
      expect(h.store.messages.filter(entry => entry.kind === "user_prompt").map(entry => entry._id)).toEqual(["first", "second"])
    } finally { await h.cleanup(); await restarted.cleanup() }
  })

  test("Stop before the serialized append records a tombstone and never resurrects the row", async () => {
    const h = harness()
    const first = await h.store.enqueueMessage("chat-1", { id: "first", content: "first task", provider: "codex" })
    let release!: () => void
    let markWaiting!: () => void
    const waiting = new Promise<void>(resolve => { markWaiting = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const append = h.store.appendMessage.bind(h.store)
    h.store.appendMessage = async (chatId, entry, options) => {
      if (entry.kind === "user_prompt") { markWaiting(); await gate }
      return append(chatId, entry, options)
    }
    const remove = h.store.removeQueuedMessage.bind(h.store)
    let allowRemoval = false
    h.store.removeQueuedMessage = async (chatId, id) => {
      if (id === first.id && !allowRemoval) throw new Error("fixture cleanup failure")
      await remove(chatId, id)
    }
    const dispatch = h.drain()
    try {
      await waiting
      await expect(h.coordinator.steer({ type: "message.steer", chatId: "chat-1", queuedMessageId: first.id })).resolves.toBeUndefined()
      expect(h.store.getQueuedMessage("chat-1", first.id)).toEqual(first)
      expect(h.store.messages.filter(entry => entry.kind === "interrupted")).toHaveLength(0)
      expect(h.coordinator.getActiveStatuses().get("chat-1")).toBe("starting")
      const stop = h.coordinator.cancel("chat-1")
      release()
      await Promise.all([dispatch, stop])
      expect(h.store.messages.filter(entry => entry.kind === "user_prompt")).toHaveLength(0)
      expect(h.store.messages.filter(entry => entry.kind === "interrupted")).toEqual([
        expect.objectContaining({ cancelledQueuedMessageId: first.id }),
      ])
      expect(h.starts).toHaveLength(0)
      expect(h.store.getQueuedMessage("chat-1", first.id)).toEqual(first)
      const restarted = harness(h.store)
      try {
        await restarted.coordinator.drainOrphanedQueues()
        expect(restarted.starts).toHaveLength(0)
        allowRemoval = true
        await restarted.coordinator.drainOrphanedQueues()
        expect(h.store.getQueuedMessage("chat-1", first.id)).toBeNull()
        expect(restarted.starts).toHaveLength(0)
      }
      finally { await restarted.cleanup() }
    } finally { release(); await h.cleanup() }
  })

  test("an explicit dequeue before the serialized append prevents delivery", async () => {
    const h = harness()
    const first = await h.store.enqueueMessage("chat-1", { id: "first", content: "first task", provider: "codex" })
    let release!: () => void
    let markWaiting!: () => void
    const waiting = new Promise<void>(resolve => { markWaiting = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const append = h.store.appendMessage.bind(h.store)
    h.store.appendMessage = async (chatId, entry, options) => {
      if (entry.kind === "user_prompt") { markWaiting(); await gate }
      return append(chatId, entry, options)
    }
    const dispatch = h.drain()
    try {
      await waiting
      await h.coordinator.dequeue({ type: "message.dequeue", chatId: "chat-1", queuedMessageId: first.id })
      release()
      expect(await dispatch).toBe(false)
      expect(h.store.messages.filter(entry => entry.kind === "user_prompt")).toHaveLength(0)
      expect(h.starts).toHaveLength(0)
    } finally { release(); await h.cleanup() }
  })

  test("a dequeued preflight cannot associate a new selection with an older cached runtime", async () => {
    const directory = mkdtempSync(join(tmpdir(), "queue-runtime-cache-"))
    const service = await new ModelAccessService({
      keyring: testKeyring, dataDir: directory, env: { HOME: directory },
      readLegacyPi: async () => null, resolveExecutable: fakeExecutableResolver,
    }).initialize()
    const endpoints = [{ protocol: "openai-responses" as const, baseUrl: "http://127.0.0.1:1234/v1" }]
    const a = await service.saveConnection({ name: "A", endpoints, models: [{ id: "model-a" }] })
    const b = await service.saveConnection({ name: "B", endpoints, models: [{ id: "model-b" }] })
    await service.setEngine("codex", { access: { mode: "connection", connectionId: a.id, defaultModel: "model-a" } })
    setModelAccessService(service)
    const h = harness()
    let release!: () => void
    let markWaiting!: () => void
    const waiting = new Promise<void>(resolve => { markWaiting = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    try {
      await h.coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", model: "model-a", content: "first" })
      expect(h.runtimes[0]).toMatchObject({ connectionId: a.id, model: "model-a" })
      h.finish()
      await waitFor(() => !h.coordinator.getActiveStatuses().has("chat-1"))
      const row = await h.store.enqueueMessage("chat-1", {
        id: "aborted-b", content: "aborted", provider: "codex", model: "model-b", modelOptions: { connectionId: b.id },
      })
      const append = h.store.appendMessage.bind(h.store)
      h.store.appendMessage = async (chatId, entry, options) => {
        if (entry._id === row.id) { markWaiting(); await gate }
        return append(chatId, entry, options)
      }
      const dispatch = h.drain()
      await waiting
      await h.coordinator.dequeue({ type: "message.dequeue", chatId: "chat-1", queuedMessageId: row.id })
      release()
      expect(await dispatch).toBe(false)
      await h.store.enqueueMessage("chat-1", {
        id: "valid-b", content: "second", provider: "codex", model: "model-b", modelOptions: { connectionId: b.id },
      })
      expect(await h.drain()).toBe(true)
      expect(h.runtimes.at(-1)).toMatchObject({ connectionId: b.id, model: "model-b" })
    } finally {
      release?.()
      await h.cleanup()
      setModelAccessService(undefined)
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("enqueue-and-steer leaves a row claimed by auto-dispatch in place", async () => {
    const h = harness()
    let release!: () => void
    let markWaiting!: () => void
    const waiting = new Promise<void>(resolve => { markWaiting = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const append = h.store.appendMessage.bind(h.store)
    h.store.appendMessage = async (chatId, entry, options) => {
      if (entry.kind === "user_prompt") { markWaiting(); await gate }
      return append(chatId, entry, options)
    }
    let dispatch: Promise<boolean> | undefined
    try {
      const result = await enqueueAndMaybeSteer({
        type: "message.enqueue", chatId: "chat-1", content: "claimed task", provider: "codex", steer: true,
      }, {
        enqueue: async command => {
          const queued = await h.coordinator.enqueue(command)
          dispatch = h.drain()
          await waiting
          return queued
        },
        steer: command => h.coordinator.steer(command),
        isQueued: (chatId, id) => Boolean(h.store.getQueuedMessage(chatId, id)),
        hasPrompt: (_chatId, id) => h.store.messages.some(entry => entry.kind === "user_prompt" && entry._id === id),
        remove: (chatId, id) => h.store.removeQueuedMessage(chatId, id),
      })
      expect(h.store.getQueuedMessage("chat-1", result.queuedMessageId)).toMatchObject({ content: "claimed task" })
      expect(h.store.messages.filter(entry => entry.kind === "interrupted")).toHaveLength(0)
      expect(h.coordinator.getActiveStatuses().get("chat-1")).toBe("starting")
      release()
      expect(await dispatch).toBe(true)
      expect(h.store.messages.filter(entry => entry.kind === "user_prompt")).toEqual([
        expect.objectContaining({ _id: result.queuedMessageId, content: "claimed task" }),
      ])
      expect(h.starts).toHaveLength(1)
    } finally { release(); await dispatch?.catch(() => false); await h.cleanup() }
  })

  test("reacquires the dispatch lease before scanning after a removed head", async () => {
    const h = harness()
    const first = await h.store.enqueueMessage("chat-1", { id: "first", content: "first", provider: "codex" })
    await h.store.enqueueMessage("chat-1", { id: "second", content: "second", provider: "codex" })
    let releasePrompt!: () => void
    let promptWaiting!: () => void
    const promptEntered = new Promise<void>(resolve => { promptWaiting = resolve })
    const promptGate = new Promise<void>(resolve => { releasePrompt = resolve })
    const append = h.store.appendMessage.bind(h.store)
    h.store.appendMessage = async (chatId, entry, options) => {
      if (entry.kind === "user_prompt" && entry._id === first.id) { promptWaiting(); await promptGate }
      return append(chatId, entry, options)
    }
    const internals = h.coordinator as unknown as {
      queueDispatches: ReadonlyMap<string, unknown>
      nextDispatchableQueuedMessage(chatId: string): Promise<QueuedChatMessage | null>
    }
    const scan = internals.nextDispatchableQueuedMessage.bind(h.coordinator)
    let scans = 0
    let releaseScan!: () => void
    let scanWaiting!: () => void
    const scanEntered = new Promise<void>(resolve => { scanWaiting = resolve })
    const scanGate = new Promise<void>(resolve => { releaseScan = resolve })
    internals.nextDispatchableQueuedMessage = async chatId => {
      if (++scans === 2) { scanWaiting(); await scanGate }
      return scan(chatId)
    }
    const dispatch = h.drain()
    try {
      await promptEntered
      await h.coordinator.dequeue({ type: "message.dequeue", chatId: "chat-1", queuedMessageId: first.id })
      releasePrompt()
      await scanEntered
      expect(internals.queueDispatches.has("chat-1")).toBe(true)
      expect(await h.drain()).toBe(false)
      releaseScan()
      expect(await dispatch).toBe(true)
      expect(h.store.messages.filter(entry => entry.kind === "user_prompt").map(entry => entry._id)).toEqual(["second"])
      expect(h.starts).toHaveLength(1)
    } finally { releasePrompt(); releaseScan(); await dispatch.catch(() => false); await h.cleanup() }
  })

  test("does not take or release a competing dispatcher's lease after a removed head", async () => {
    const h = harness()
    const first = await h.store.enqueueMessage("chat-1", { id: "first", content: "first", provider: "codex" })
    await h.store.enqueueMessage("chat-1", { id: "second", content: "second", provider: "codex" })
    let releasePrompt!: () => void
    let promptWaiting!: () => void
    const promptEntered = new Promise<void>(resolve => { promptWaiting = resolve })
    const promptGate = new Promise<void>(resolve => { releasePrompt = resolve })
    const append = h.store.appendMessage.bind(h.store)
    h.store.appendMessage = async (chatId, entry, options) => {
      if (entry.kind === "user_prompt" && entry._id === first.id) { promptWaiting(); await promptGate }
      return append(chatId, entry, options)
    }
    const internals = h.coordinator as unknown as {
      queueDispatches: ReadonlyMap<string, unknown>
      nextDispatchableQueuedMessage(chatId: string): Promise<QueuedChatMessage | null>
      dequeueAndStartQueuedMessage(chatId: string, row: QueuedChatMessage, options?: { releaseDispatch?: () => void }): Promise<"started" | "cancelled" | "missing">
    }
    const scan = internals.nextDispatchableQueuedMessage.bind(h.coordinator)
    const start = internals.dequeueAndStartQueuedMessage.bind(h.coordinator)
    let scans = 0
    let releaseScan!: () => void
    let scanWaiting!: () => void
    const scanEntered = new Promise<void>(resolve => { scanWaiting = resolve })
    const scanGate = new Promise<void>(resolve => { releaseScan = resolve })
    internals.nextDispatchableQueuedMessage = async chatId => {
      if (++scans === 2) { scanWaiting(); await scanGate }
      return scan(chatId)
    }
    let competing: Promise<boolean> | undefined
    internals.dequeueAndStartQueuedMessage = async (chatId, row, options) => {
      const outcome = await start(chatId, row, options)
      if (outcome === "missing") {
        competing = h.drain()
        await scanEntered
      }
      return outcome
    }
    const dispatch = h.drain()
    try {
      await promptEntered
      await h.coordinator.dequeue({ type: "message.dequeue", chatId: "chat-1", queuedMessageId: first.id })
      releasePrompt()
      expect(await dispatch).toBe(false)
      expect(internals.queueDispatches.has("chat-1")).toBe(true)
      expect(h.starts).toHaveLength(0)
      releaseScan()
      expect(await competing).toBe(true)
      expect(h.store.messages.filter(entry => entry.kind === "user_prompt").map(entry => entry._id)).toEqual(["second"])
      expect(h.starts).toHaveLength(1)
    } finally {
      releasePrompt(); releaseScan()
      await dispatch.catch(() => false); await competing?.catch(() => false); await h.cleanup()
    }
  })
})

test("native command startup keeps its rejecting caller contract after prompt persistence", async () => {
  const store = createFakeStore()
  const coordinator = new AgentCoordinator({
    store: store as never, onStateChange() {},
    getMemorySettings: () => ({ enabled: false, learn: false }),
    codexManager: { async startSession() { throw new Error("native fixture boot failed") }, async stopAll() {} } as never,
  })
  try {
    await expect(coordinator.send(
      { type: "chat.send", chatId: "chat-1", provider: "codex", content: "native command" },
      undefined, true,
    )).rejects.toThrow("native fixture boot failed")
    expect(store.messages.filter(entry => entry.kind === "user_prompt")).toHaveLength(1)
    expect(store.messages.filter(entry => entry.kind === "result" && entry.isError)).toHaveLength(1)
    expect(store.turnFailures).toEqual(["native fixture boot failed"])
  } finally { await coordinator.shutdownRuntime() }
})

function createFakeStore() {
  const chat = {
    id: "chat-1",
    projectId: "project-1",
    title: "New Chat",
    provider: null as "claude" | "codex" | null,
    planMode: false,
    sessionToken: null as string | null,
    pendingForkSessionToken: null as string | null,
  }
  const project = {
    id: "project-1",
    localPath: "/tmp/project",
  }
  return {
    chat,
    turnFinishedCount: 0,
    turnFailures: [] as string[],
    messages: [] as TranscriptEntry[],
    queuedMessages: [] as any[],
    requireChat(chatId: string) {
      expect(chatId).toBe("chat-1")
      return chat
    },
    getChat(chatId: string) {
      expect(chatId).toBe("chat-1")
      return chat
    },
    getProject(projectId: string) {
      expect(projectId).toBe("project-1")
      return project
    },
    getMessages() {
      return this.messages
    },
    async setChatProvider(_chatId: string, provider: "claude" | "codex") {
      chat.provider = provider
    },
    async setPlanMode(_chatId: string, planMode: boolean) {
      chat.planMode = planMode
    },
    async renameChat(_chatId: string, title: string) {
      chat.title = title
    },
    async appendMessage(_chatId: string, entry: TranscriptEntry, options?: { shouldAppend?: () => boolean }) {
      if (options?.shouldAppend && !options.shouldAppend()) return false
      this.messages.push(entry)
      return true
    },
    async recordTurnStarted() {},
    async recordTurnFinished() {
      this.turnFinishedCount += 1
    },
    async recordTurnFailed(_chatId: string, message: string) {
      this.turnFailures.push(message)
    },
    async recordTurnCancelled() {},
    async setSessionToken(_chatId: string, sessionToken: string | null) {
      chat.sessionToken = sessionToken
    },
    async setPendingForkSessionToken(_chatId: string, pendingForkSessionToken: string | null) {
      chat.pendingForkSessionToken = pendingForkSessionToken
    },
    async createChat() {
      return chat
    },
    async forkChat() {
      return {
        ...chat,
        id: "chat-fork-1",
        title: "Fork: New Chat",
        sessionToken: null,
        pendingForkSessionToken: chat.sessionToken ?? chat.pendingForkSessionToken,
      }
    },
    async enqueueMessage(_chatId: string, message: any) {
      const queuedMessage = {
        id: message.id ?? crypto.randomUUID(),
        content: message.content,
        attachments: message.attachments ?? [],
        createdAt: message.createdAt ?? Date.now(),
        provider: message.provider,
        model: message.model,
        modelOptions: message.modelOptions,
        planMode: message.planMode,
      }
      this.queuedMessages.push(queuedMessage)
      return queuedMessage
    },
    getQueuedMessages() {
      return [...this.queuedMessages]
    },
    getChatIdsWithQueuedMessages() {
      return this.queuedMessages.length ? [chat.id] : []
    },
    getQueuedMessage(_chatId: string, queuedMessageId: string) {
      return this.queuedMessages.find((entry) => entry.id === queuedMessageId) ?? null
    },
    async rejectQueuedNativeCommand(_chatId: string, queuedMessageId: string) {
      const row = this.getQueuedMessage(_chatId, queuedMessageId)
      if (row) row.rejection = "stale_native_command"
    },
    async removeQueuedMessage(_chatId: string, queuedMessageId: string) {
      this.queuedMessages = this.queuedMessages.filter((entry) => entry.id !== queuedMessageId)
    },
  }
}

describe("Claude debugRaw contract", () => {
  // debugRaw contract: raw SDK JSON is stamped ONLY where the client reads it
  // (KannaTranscript's first-system-message raw view and parseTranscript's
  // tool_use_result extraction). Stamping more doubles transcript size; stamping
  // less breaks those two read paths. This test pins the exact set.
  test("stamps debugRaw on exactly system_init and tool_result entries", () => {
    const systemInit = {
      type: "system",
      subtype: "init",
      uuid: "sys-1",
      model: "claude-opus-4-8",
      tools: ["Bash"],
      agents: [],
      slash_commands: [],
      mcp_servers: [],
    }
    const assistant = {
      type: "assistant",
      uuid: "msg-1",
      message: {
        content: [
          { type: "text", text: "Running it now." },
          { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "pwd" } },
        ],
      },
    }
    const toolResult = {
      type: "user",
      uuid: "msg-2",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tool-1", content: "/tmp", is_error: false },
        ],
      },
      tool_use_result: { stdout: "/tmp" },
    }
    const result = { type: "result", subtype: "success", is_error: false, duration_ms: 10, result: "done" }
    const status = { type: "system", subtype: "status", status: "compacting" }
    const compactBoundary = { type: "system", subtype: "compact_boundary" }

    const stamped = [
      ...normalizeClaudeStreamMessage(systemInit),
      ...normalizeClaudeStreamMessage(toolResult),
    ]
    const unstamped = [
      ...normalizeClaudeStreamMessage(assistant),
      ...normalizeClaudeStreamMessage(result),
      ...normalizeClaudeStreamMessage(status),
      ...normalizeClaudeStreamMessage(compactBoundary),
    ]

    expect(stamped.map((entry) => entry.kind)).toEqual(["system_init", "tool_result"])
    for (const entry of stamped) {
      expect((entry as { debugRaw?: string }).debugRaw).toBeString()
    }
    // The stamped payload must round-trip to the exact raw SDK message: the
    // client JSON.parses it to pull tool_use_result.
    const parsedToolResultRaw = JSON.parse((stamped[1] as { debugRaw: string }).debugRaw)
    expect(parsedToolResultRaw).toEqual(toolResult)
    expect(parsedToolResultRaw.tool_use_result).toEqual({ stdout: "/tmp" })

    expect(unstamped.map((entry) => entry.kind)).toEqual(["assistant_text", "tool_call", "result", "status", "compact_boundary"])
    for (const entry of unstamped) {
      expect(entry).not.toHaveProperty("debugRaw")
    }
  })
})


test("Claude streaming deltas and unstamped entries never serialize raw SDK messages", () => {
  const messages = [
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "delta" } } },
    { type: "assistant", message: { content: [{ type: "text", text: "hello" }] } },
    { type: "result", subtype: "cancelled" },
    { type: "system", subtype: "context_cleared" },
    { type: "user", message: { role: "user", content: "This session is being continued from an earlier conversation" } },
  ]
  for (const message of messages) {
    Object.defineProperty(message, "toJSON", { value: () => { throw new Error("unexpected raw serialization") } })
    const entries = normalizeClaudeStreamMessage(message)
    for (const entry of entries) expect(entry).not.toHaveProperty("debugRaw")
  }
})

describe("Claude prompt UUID lifecycle", () => {
  function harness(sdkStream = false) {
    const events = new AsyncEventQueue<any>()
    const store = createFakeStore()
    const prompts: Array<{ promptId: string; promptSeq: number }> = []
    const passes: any[] = []
    const coordinator = new AgentCoordinator({
      store: store as never, onStateChange: () => {}, claudeSessionFileExists: () => true,
      startClaudeSession: async () => ({
        provider: "claude", echoesPromptIds: true,
        stream: sdkStream ? createClaudeHarnessStream(events as never) : events,
        close: () => events.close(), interrupt: async () => {},
        setModel: async () => {}, setPermissionMode: async () => {},
        sendPrompt: async (_content: string, context: any) => { prompts.push(context) },
      }),
    })
    ;(coordinator as any).launchPostTurnMemoryPasses = (args: any) => passes.push(args)
    const send = (content: string) => coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content })
    const init = (sessionToken?: string) => {
      if (sdkStream) {
        events.push({ type: "system", subtype: "init", session_id: sessionToken, model: "test", tools: [], slash_commands: [], mcp_servers: [] })
      } else {
        events.push({ type: "transcript", entry: timestamped({ kind: "system_init", provider: "claude", model: "test", tools: [], agents: [], slashCommands: [], mcpServers: [] }) })
      }
    }
    const result = (promptIds?: string[], text = "done") => events.push({ type: "transcript", promptIds, entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 1, result: text }) })
    const flush = async () => {
      // A tool frame provides an ordering barrier even when the user turn
      // has ended and assistant text can no longer belong to that turn.
      const marker = crypto.randomUUID()
      if (sdkStream) {
        events.push({ type: "assistant", uuid: marker, message: { content: [{ type: "tool_use", id: marker, name: "Read", input: {} }] } })
      } else {
        events.push({ type: "transcript", entry: { kind: "status", status: "barrier", _id: marker, createdAt: Date.now() } })
      }
      await waitFor(() => store.messages.some(m => sdkStream ? m.messageId === marker : m._id === marker))
    }
    return { events, store, prompts, passes, coordinator, send, init, result, flush }
  }

  test("cancelled SDK result cannot overwrite a newer turn's session token", async () => {
    const h = harness(true)
    try {
      await h.send("first")
      h.init("first-token")
      await h.flush()
      await h.coordinator.cancel("chat-1")
      await h.send("second")
      h.init("second-token")
      await h.flush()
      h.passes.splice(0)
      const second = h.coordinator.activeTurns.get("chat-1")
      h.events.push({ type: "result", subtype: "success", is_error: false,
        user_message_uuid: h.prompts[0]!.promptId, session_id: "late-first-token", result: "late first" })
      await h.flush()
      expect(h.store.chat.sessionToken).toBe("second-token")
      const session = h.coordinator.claudeSessions.get("chat-1")!
      expect(session.sessionToken).toBe("second-token")
      expect(session.pendingPrompts.map(p => p.id)).toEqual([h.prompts[1]!.promptId])
      expect(session.cancelledPromptSeqs.size).toBe(0)
      expect(h.coordinator.activeTurns.get("chat-1")).toBe(second)
      expect(h.store.messages.filter(m => m.kind === "result")).toHaveLength(0)
      expect(h.passes).toHaveLength(0)
    } finally { h.events.close() }
  })

  test("cancelled SDK result cannot overwrite the current turn's context usage", async () => {
    const h = harness(true)
    try {
      await h.send("first")
      h.init()
      await h.flush()
      await h.coordinator.cancel("chat-1")
      await h.send("second")
      h.init()
      h.events.push({ type: "assistant", message: { id: "second-usage", content: [], usage: { input_tokens: 80, output_tokens: 20 } } })
      await h.flush()
      const usage = h.store.messages.filter(m => m.kind === "context_window_updated")
      expect(usage).toHaveLength(1)
      h.passes.splice(0)
      h.events.push({ type: "result", subtype: "success", is_error: false,
        user_message_uuids: [h.prompts[0]!.promptId], usage: { input_tokens: 10, output_tokens: 1 },
        modelUsage: { test: { contextWindow: 12345 } }, result: "late first" })
      await h.flush()
      expect(h.store.messages.filter(m => m.kind === "context_window_updated")).toEqual(usage)
      expect(h.coordinator.activeTurns.has("chat-1")).toBe(true)
      expect(h.store.turnFinishedCount).toBe(0)
      expect(h.passes).toHaveLength(0)
    } finally { h.events.close() }
  })

  for (const startNext of [false, true]) {
    test(`cancelled SDK result preserves the newest session token (next prompt: ${startNext})`, async () => {
      const h = harness(true)
      try {
        await h.send("first")
        h.init("initial-token")
        await h.flush()
        await h.coordinator.cancel("chat-1")
        if (startNext) await h.send("second")
        h.events.push({ type: "result", subtype: "success", is_error: false,
          user_message_uuid: h.prompts[0]!.promptId, session_id: "newest-token",
          usage: { input_tokens: 10, output_tokens: 1 }, result: "cancelled first" })
        await h.flush()
        expect(h.store.chat.sessionToken).toBe("newest-token")
        expect(h.coordinator.claudeSessions.get("chat-1")!.sessionToken).toBe("newest-token")
        expect(h.store.messages.filter(m => m.kind === "context_window_updated")).toHaveLength(0)
        expect(h.store.messages.filter(m => m.kind === "result")).toHaveLength(0)
        expect(h.store.turnFinishedCount).toBe(0)
      } finally { h.events.close() }
    })
  }

  test("mixed cancelled and active SDK result keeps the active prompt's metadata", async () => {
    const h = harness(true)
    try {
      await h.send("first")
      h.init("first-token")
      await h.flush()
      await h.coordinator.cancel("chat-1")
      await h.send("second")
      h.init("second-token")
      await h.flush()
      h.passes.splice(0)
      h.events.push({ type: "result", subtype: "success", is_error: false,
        user_message_uuids: h.prompts.map(p => p.promptId), session_id: "batched-token",
        usage: { input_tokens: 80, output_tokens: 20 }, result: "second done" })
      await h.flush()
      expect(h.store.chat.sessionToken).toBe("batched-token")
      expect(h.store.messages.filter(m => m.kind === "context_window_updated")).toMatchObject([
        { usage: { usedTokens: 100 } },
      ])
      expect(h.store.turnFinishedCount).toBe(1)
      expect(h.passes).toHaveLength(1)
      const session = h.coordinator.claudeSessions.get("chat-1")!
      expect(session.pendingPrompts).toHaveLength(0)
      expect(session.cancelledPromptSeqs.size).toBe(0)
    } finally { h.events.close() }
  })

  test("UUID result cannot finish a different prompt or launch its memory passes", async () => {
    const h = harness()
    try {
      await h.send("first")
      h.init()
      await h.flush()
      await h.coordinator.cancel("chat-1")
      await h.send("second")
      h.init()
      await h.flush()
      h.passes.splice(0)
      const second = h.coordinator.activeTurns.get("chat-1")!
      h.result([h.prompts[0]!.promptId], "late first result")
      await h.flush()
      expect(h.coordinator.activeTurns.get("chat-1")).toBe(second)
      expect(h.store.turnFinishedCount).toBe(0)
      expect(h.passes).toHaveLength(0)
      h.result([h.prompts[1]!.promptId])
      await waitFor(() => h.store.turnFinishedCount === 1)
      expect(h.passes).toHaveLength(1)
      expect(h.passes[0]).toMatchObject({ userText: "second", turnId: second.turnId, turnNumber: second.turnNumber })
      expect(h.prompts[0]!.promptId).toMatch(/^[0-9a-f-]{36}$/)
      expect(h.prompts[1]!.promptId).not.toBe(h.prompts[0]!.promptId)
    } finally { h.events.close() }
  })

  test("unrelated and id-less success results leave an UUID turn and queued drain pending", async () => {
    const h = harness()
    try {
      await h.send("first")
      await h.send("queued")
      h.result(["unrelated"])
      h.result()
      await h.flush()
      expect(h.store.turnFinishedCount).toBe(0)
      expect(h.prompts).toHaveLength(1)
      h.result([h.prompts[0]!.promptId])
      await waitFor(() => h.prompts.length === 2)
      h.result([h.prompts[1]!.promptId])
      await waitFor(() => h.store.turnFinishedCount === 2)
    } finally { h.events.close() }
  })

  test("batched UUID results finish the steered prompt even if its predecessor never returned", async () => {
    const h = harness()
    try {
      await h.send("first")
      h.init()
      await h.flush()
      const queued = await h.coordinator.enqueue({ type: "message.enqueue", chatId: "chat-1", content: "steered" })
      await h.coordinator.steer({ type: "message.steer", chatId: "chat-1", queuedMessageId: queued.queuedMessageId })
      h.result(h.prompts.map(p => p.promptId))
      await waitFor(() => h.store.turnFinishedCount === 1)
      expect(h.coordinator.activeTurns.has("chat-1")).toBe(false)
    } finally { h.events.close() }
  })

  test("a UUID result session keeps the next reply when Stop receives no acknowledgement or input echo", async () => {
    const h = harness(true)
    const emitDelta = (text: string) => h.events.push({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text } },
    })
    const emitAssistant = (text: string) => h.events.push({
      type: "assistant", uuid: crypto.randomUUID(), message: { content: [{ type: "text", text }] },
    })
    try {
      await h.send("first fixture task")
      h.init()
      emitDelta("Stopped partial")
      await waitFor(() => h.coordinator.getStreamingAssistantTexts().get("chat-1") === "Stopped partial")
      await h.coordinator.cancel("chat-1", { preserveStreamingText: true })

      await h.send("second fixture task")
      emitAssistant("Late predecessor text")
      h.init()
      emitDelta("Next fixture")
      await waitFor(() => h.coordinator.getStreamingAssistantTexts().get("chat-1") === "Next fixture")
      emitAssistant("Next fixture reply")
      h.events.push({ type: "result", subtype: "success", is_error: false, user_message_uuid: h.prompts[1]!.promptId })
      await waitFor(() => h.store.turnFinishedCount === 1)

      expect(h.store.messages.filter((message) => message.kind === "assistant_text").map((message) => message.text)).toEqual(["Next fixture reply"])
      expect(h.store.messages.filter((message) => message.kind === "interrupted")).toEqual([
        expect.objectContaining({ assistantText: "Stopped partial" }),
      ])
      expect(h.coordinator.claudeSessions.get("chat-1")?.cancelledPromptSeqs.has(h.prompts[0]!.promptSeq)).toBe(true)
    } finally {
      h.events.close()
    }
  })

  test("result UUID metadata survives normalization and releases only matching origin reservations", async () => {
    const tracker = new ClaudeOutboundOriginTracker()
    ;(tracker.beginHumanTurn as any)(1, "first")
    ;(tracker.beginHumanTurn as any)(2, "second")
    async function* sdk() {
      yield { type: "result", subtype: "success", is_error: false, user_message_uuids: ["second"], result: "second" }
      yield { type: "result", subtype: "success", is_error: false, user_message_uuid: "second", result: "duplicate" }
    }
    const results = []
    for await (const event of createClaudeHarnessStream(sdk() as never, undefined, undefined, tracker)) {
      if (event.entry?.kind === "result") results.push(event as any)
    }
    expect(results.map(event => event.promptIds)).toEqual([["second"], ["second"]])
    expect(tracker.current()).toBe("human")
    expect(tracker.discardHumanTurnReservations([1])).toBe(1)
    expect(tracker.current()).toBe("unknown")
  })

  for (const ids of ["single", "missing", "mixed"] as const) {
    test(`cancel interrupt errors are attributed without hiding the next real error (${ids})`, async () => {
      const h = harness()
      let failures = 0
      ;(h.store as any).recordTurnFailed = async () => { failures++ }
      try {
        await h.send("cancel me")
        h.init()
        await h.flush()
        await h.coordinator.cancel("chat-1")
        await h.send("next turn")
        const cancelledIds = ids === "missing" ? undefined : [h.prompts[0]!.promptId]
        h.events.push({ type: "transcript", promptIds: cancelledIds,
          entry: timestamped({ kind: "result", subtype: "error_during_execution", isError: true, durationMs: 1, result: "interrupt error" }) })
        await h.flush()
        expect(h.store.messages.filter(m => m.kind === "result" && m.isError)).toHaveLength(0)
        expect(h.store.messages.filter(m => m.kind === "interrupted")).toHaveLength(1)
        expect(failures).toBe(0)
        expect(h.coordinator.activeTurns.has("chat-1")).toBe(true)
        h.events.push({ type: "transcript", promptIds: ids === "mixed" ? h.prompts.map(p => p.promptId) : [h.prompts[1]!.promptId],
          entry: timestamped({ kind: "result", subtype: "error_during_execution", isError: true, durationMs: 1, result: "real later failure" }) })
        await waitFor(() => failures === 1)
        expect(h.store.messages.filter(m => m.kind === "result" && m.isError)).toHaveLength(1)
        expect(h.coordinator.activeTurns.has("chat-1")).toBe(false)
      } finally { h.events.close() }
    })
  }

  test("a replaced Claude stream throwing cannot fail or clear the successor", async () => {
    const h = harness()
    let rejectStream!: (error: Error) => void
    try {
      await h.send("successor")
      const active = h.coordinator.activeTurns.get("chat-1")
      const session = h.coordinator.claudeSessions.get("chat-1")!
      let failures = 0
      ;(h.store as any).recordTurnFailed = async () => { failures++ }
      async function* obsoleteStream() { await new Promise((_, reject) => { rejectStream = reject }); yield {} }
      const obsolete = { ...session, id: "obsolete", session: { ...session.session, stream: obsoleteStream(), close: () => {} } }
      const pump = (h.coordinator as any).runClaudeSession(obsolete)
      rejectStream(new Error("old transport failed"))
      await pump
      expect(failures).toBe(0)
      expect(h.coordinator.activeTurns.get("chat-1")).toBe(active)
      expect(h.coordinator.claudeSessions.get("chat-1")).toBe(session)
    } finally { h.events.close() }
  })
})

test("UUID Stop revokes human authority even when the cancelled prompt never returns a result", async () => {
  const sdk = new AsyncEventQueue<any>()
  const tracker = new ClaudeOutboundOriginTracker(true)
  const store = createFakeStore()
  const prompts: Array<{ promptId: string; promptSeq: number }> = []
  const toolOrigins: unknown[] = []
  const coordinator = new AgentCoordinator({
    store: store as never, onStateChange() {}, claudeSessionFileExists: () => true,
    startClaudeSession: async () => ({
      provider: "claude", echoesPromptIds: true,
      stream: createClaudeHarnessStream(sdk as never, undefined, (_id, origin) => toolOrigins.push(origin), tracker),
      close: () => sdk.close(), interrupt: async () => {}, setModel: async () => {}, setPermissionMode: async () => {},
      revokeHumanTurnReservation: (seq: number) => (tracker as any).revokeHumanTurn?.(seq),
      sendPrompt: async (_content: string, context: any) => {
        prompts.push(context)
        tracker.beginHumanTurn(context.promptSeq, context.promptId)
        sdk.push({ type: "system", subtype: "init", tools: [], slash_commands: [], mcp_servers: [], model: "test" })
      },
    }),
  })
  try {
    await coordinator.send({ type: "chat.send", chatId: "chat-1", content: "first", provider: "claude" })
    await waitFor(() => store.messages.some(m => m.kind === "system_init"))
    await coordinator.cancel("chat-1")
    expect(tracker.current()).toBe("unknown")
    await coordinator.send({ type: "chat.send", chatId: "chat-1", content: "second", provider: "claude" })
    sdk.push({ type: "result", subtype: "success", is_error: false, result: "second done", user_message_uuid: prompts[1]!.promptId })
    await waitFor(() => store.turnFinishedCount === 1)
    await Bun.sleep(10)
    expect(tracker.current()).toBe("unknown")
    // The old prompt remains an attribution tombstone, never authority for tools.
    sdk.push({ type: "assistant", message: { content: [{ type: "tool_use", id: "late-tool", name: "Edit", input: {} }] } })
    await waitFor(() => toolOrigins.length === 1)
    expect(toolOrigins).toEqual(["unknown"])
    sdk.push({ type: "result", subtype: "error_during_execution", is_error: true, user_message_uuid: prompts[0]!.promptId })
    await Bun.sleep(10)
    expect(store.turnFinishedCount).toBe(1)
    expect(store.messages.filter(m => m.kind === "result" && m.isError)).toHaveLength(0)
  } finally { sdk.close() }
})

test("UUID origin reservations settle id-less cancelled SDK results before the next error", async () => {
  const tracker = new ClaudeOutboundOriginTracker(true)
  tracker.beginHumanTurn(1, "cancelled")
  tracker.revokeHumanTurn(1)
  tracker.beginHumanTurn(2, "next")
  async function* sdk() {
    yield { type: "result", subtype: "cancelled" }
    yield { type: "result", subtype: "error_during_execution", is_error: true }
  }
  for await (const _event of createClaudeHarnessStream(sdk() as never, undefined, undefined, tracker)) { /* drain both results */ }
  expect(tracker.current()).toBe("unknown")
  expect(tracker.discardHumanTurnReservations([1, 2])).toBe(0)
})
