import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { z } from "zod"
import type { MemoryToolSpec } from "./memory/tools"
import {
  buildRegistryModel,
  extractPiToolResultContent,
  MISSING_PI_CONNECTION_MESSAGE,
  normalizePiUsage,
  PiAgentManager,
  PI_TOOL_NAMES,
  resolvePiConnection,
  scrubPiShellEnv,
  translatePiTool,
} from "./pi-agent"
import type { HarnessEvent } from "./harness-types"
import type { RegistryModelCard } from "../shared/model-capabilities"

function cachedModels(cards: RegistryModelCard[]) {
  return Object.assign(async () => cards, { peek: (_connection: unknown, id: string) => cards.find(card => card.id === id) })
}

const tempDirs: string[] = []
const previousOpenRouterKey = process.env.OPENROUTER_API_KEY

afterEach(async () => {
  if (previousOpenRouterKey === undefined) {
    delete process.env.OPENROUTER_API_KEY
  } else {
    process.env.OPENROUTER_API_KEY = previousOpenRouterKey
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function collectEvents(stream: AsyncIterable<HarnessEvent>) {
  const events: HarnessEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function fakeSession() {
  const calls = { prompts: 0, aborts: 0, disposals: 0 }
  return {
    calls,
    isStreaming: false,
    sessionFile: "/test/pi-session.jsonl",
    subscribe: () => () => {},
    prompt: async () => { calls.prompts += 1 },
    abort: async () => { calls.aborts += 1 },
    dispose: () => { calls.disposals += 1 },
  }
}

function fakeSdk(options: {
  reload?: () => Promise<void>
  create?: () => Promise<ReturnType<typeof fakeSession>>
} = {}) {
  return {
    ModelRuntime: { create: async () => ({ setRuntimeApiKey: async () => {}, registerProvider() {}, getModel: () => undefined }) },
    SettingsManager: { inMemory: () => ({}) },
    DefaultResourceLoader: class { async reload() { await options.reload?.() } },
    SessionManager: { create: () => ({}) },
    createAgentSession: async () => ({ session: await options.create?.() ?? fakeSession() }),
  }
}

const startupArgs = {
  chatId: "startup-chat", cwd: "/tmp", content: "hello", model: "test-model",
  effort: "medium" as const, sessionToken: null, forkSession: false, toolNames: [],
  connection: { provider: "custom" as const, baseUrl: "https://example.test/v1", apiKey: "test-key" },
}

test('preparing Pi loads native resources without a prompt or model registry request, then reuses the session', async () => {
  let creations = 0, registryRequests = 0
  const session = { ...fakeSession(), agent: {}, sessionId: 'prepared-pi',
    promptTemplates: [{ name: 'fixture', description: 'Fixture' }],
    resourceLoader: { reload: async () => {}, getSkills: () => ({ skills: [] }) } }
  const sdk = fakeSdk({ create: async () => { creations++; return session } })
  const manager = new PiAgentManager({ loadSdk: async () => sdk as never, loadModels: async () => { registryRequests++; return [] } })
  try {
    await manager.prepareSession(startupArgs)
    expect(session.calls.prompts).toBe(0)
    expect(registryRequests).toBe(0)
    const prepared = manager.getCommandRuntime(startupArgs.chatId)!
    expect((await prepared.discover()).commands.items.map(c => c.name)).toEqual(['fixture'])
    const turn = await manager.startTurn(startupArgs)
    await collectEvents(turn.stream)
    expect(creations).toBe(1)
    expect(manager.getCommandRuntime(startupArgs.chatId)!.instance).toBe(prepared.instance)
    expect(session.calls.prompts).toBe(1)
  } finally { manager.dispose() }
})

describe("Pi execution gates", () => {
  test("a policy expiring during a native extension hook blocks dispatch", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "pi-policy-")); tempDirs.push(dataDir)
    const entered = deferred(), nativeGate = deferred()
    let current = true, checks = 0
    const session = { ...fakeSession(), agent: { beforeToolCall: async () => { entered.resolve(); await nativeGate.promise; return undefined } } }
    const sdk = fakeSdk({ create: async () => session })
    const manager = new PiAgentManager({ dataDir, loadModels: async () => [], loadSdk: async () => sdk as never })
    try {
      await manager.startTurn({ ...startupArgs, beforeToolCall: async () => { checks++; return undefined }, isPolicyCurrent: () => current })
      const hook = session.agent.beforeToolCall as (context: unknown, signal?: AbortSignal) => Promise<unknown>
      const result = hook({ toolCall: { name: "bash" }, args: { command: "synthetic" } })
      await entered.promise
      current = false
      nativeGate.resolve()
      expect(await result).toMatchObject({ block: true })
      expect(checks).toBe(1)
    } finally { manager.dispose() }
  })

  test("a reused SDK session without a native tool hook cannot claim gated execution", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "pi-no-gate-")); tempDirs.push(dataDir)
    const session = fakeSession(), sdk = fakeSdk({ create: async () => session })
    const manager = new PiAgentManager({ dataDir, loadModels: async () => [], loadSdk: async () => sdk as never })
    try {
      const first = await manager.startTurn(startupArgs)
      await collectEvents(first.stream)
      const denied = await manager.startTurn({ ...startupArgs, beforeToolCall: async () => undefined })
      const events = await collectEvents(denied.stream)
      expect(events.at(-1)?.entry).toMatchObject({ kind: "result", isError: true, result: expect.stringContaining("tool gating is unavailable") })
      expect(session.calls.prompts).toBe(1)
    } finally { manager.dispose() }
  })
})

describe("Pi stable definitions", () => {
  const spec = (): MemoryToolSpec => ({ name: "memory_probe", description: "Read memory", schema: {
    selection: z.enum(["alpha", "beta"]),
    options: z.object({ detail: z.string().min(2).describe("Detail key") }).strict(),
  }, handler: async () => ({ text: "unused handler" }) })

  test.each(["system", "description", "enum", "nested-schema", "required", "additional-properties"] as const)("changed %s rebuilds the session with current definitions", async change => {
    const created: any[] = [], sessions: any[] = []
    const sdk = { ...fakeSdk(), createAgentSession: async (options: any) => {
      const session = { ...fakeSession(), sessionFile: undefined, agent: {} }
      created.push(options); sessions.push(session)
      return { session }
    } }
    const manager = new PiAgentManager({ loadSdk: async () => sdk as never, loadModels: async () => [] })
    const first = spec(), second = spec()
    if (change === "description") second.description = "Read the current selected memory"
    if (change === "enum") second.schema = { ...second.schema, selection: z.enum(["alpha", "gamma"]) }
    if (change === "nested-schema") second.schema = { ...second.schema, options: z.object({ detail: z.string().min(5).describe("Updated detail key") }).strict() }
    if (change === "required") second.schema = { ...second.schema, selection: z.enum(["alpha", "beta"]).optional() }
    if (change === "additional-properties") second.schema = { ...second.schema, options: z.object({ detail: z.string().min(2).describe("Detail key") }).loose() }
    try {
      await collectEvents((await manager.startTurn({ ...startupArgs, systemPrompt: "SYSTEM_A", memorySpecs: [first] })).stream)
      await collectEvents((await manager.startTurn({ ...startupArgs, systemPrompt: change === "system" ? "SYSTEM_B" : "SYSTEM_A", memorySpecs: [second] })).stream)
      expect(created).toHaveLength(2)
      expect(sessions[0].calls.disposals).toBe(1)
      expect(sessions[1].calls.prompts).toBe(1)
      if (change === "system") {
        expect((await sessions[1].agent.transformContext([{ role: "system", content: "native prompt" }]))[0].content).toBe("SYSTEM_B")
      } else {
        const previous = created[0].customTools[0], current = created[1].customTools[0]
        expect({ description: current.description, parameters: current.parameters }).not.toEqual({ description: previous.description, parameters: previous.parameters })
      }
    } finally { manager.dispose() }
  })

  test("equivalent definitions retain the session and rebind dispatch and tool gates", async () => {
    const created: any[] = []
    const session = { ...fakeSession(), agent: {} as any }
    const sdk = { ...fakeSdk(), createAgentSession: async (options: any) => { created.push(options); return { session } } }
    const manager = new PiAgentManager({ loadSdk: async () => sdk as never, loadModels: async () => [] })
    const base = { ...startupArgs, systemPrompt: "STABLE" }
    try {
      const results: unknown[] = []
      session.prompt = async () => { results.push(await created[0].customTools[0].execute(`call-${results.length + 1}`, {}, undefined)) }
      await collectEvents((await manager.startTurn({ ...base, memorySpecs: [spec()], memoryDispatch: async () => ({ text: "turn one" }) })).stream)
      const execute = created[0].customTools[0].execute
      expect(results[0]).toMatchObject({ content: [{ text: "turn one" }] })
      await expect(execute("late-first-call", {}, undefined)).rejects.toThrow("not available for this turn")
      await collectEvents((await manager.startTurn({ ...base, memorySpecs: [spec()], memoryDispatch: async () => ({ text: "turn two" }),
        beforeToolCall: async () => ({ block: true, reason: "current gate" }) })).stream)
      expect(created).toHaveLength(1)
      expect(results[1]).toMatchObject({ content: [{ text: "turn two" }] })
      await expect(execute("late-second-call", {}, undefined)).rejects.toThrow("not available for this turn")
      session.prompt = async () => {}
      expect(await session.agent.beforeToolCall({ toolCall: { name: "write" }, args: {} })).toMatchObject({ reason: "current gate" })
      await collectEvents((await manager.startTurn({ ...base, memorySpecs: [spec()] })).stream)
      await expect(execute("call-3", {}, undefined)).rejects.toThrow("not available for this turn")
      expect(created).toHaveLength(1)
    } finally { manager.dispose() }
  })

  test("installed Pi sends updated system/schema while preserving native history across rebuilds", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pi-context-wire-")); tempDirs.push(root)
    const requests: any[] = []
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const body = await request.json() as any
      requests.push(body)
      const chunk = (content: string, finish: string | null) => `data: ${JSON.stringify({ id: "local-fixture", object: "chat.completion.chunk", model: body.model,
        choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: finish }] })}\n\n`
      return new Response(chunk("LOCAL_REPLY", null) + chunk("", "stop") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    } })
    const manager = new PiAgentManager({ dataDir: path.join(root, "pi"), loadModels: async () => [] })
    const connection = { provider: "custom" as const, baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "synthetic-local-only" }
    let token: string | null = null
    async function run(systemPrompt: string, memorySpec: MemoryToolSpec, content: string) {
      const events = await collectEvents((await manager.startTurn({ ...startupArgs, cwd: root, connection, content, sessionToken: token,
        systemPrompt, memorySpecs: [memorySpec], signal: AbortSignal.timeout(15_000) })).stream)
      expect(events.filter(e => e.entry?.kind === "result").at(-1)?.entry).toMatchObject({ isError: false })
      token = events.find(e => e.type === "session_token")?.sessionToken ?? null
      expect(token).toBeTruthy()
    }
    try {
      await run("SYSTEM_A", spec(), "TURN_ONE")
      const previousToken = token
      const updated = spec()
      updated.description = "SCHEMA_B"
      updated.schema = { ...updated.schema, selection: z.enum(["gamma", "delta"]) }
      await run("SYSTEM_B", updated, "TURN_TWO")
      expect(token).toBe(previousToken)
      await run("SYSTEM_B", { ...updated, handler: async () => ({ text: "new handler" }) }, "TURN_THREE")
      expect(token).toBe(previousToken)
      expect(requests).toHaveLength(3)
      const systems = requests.map(r => r.messages.filter((m: any) => ["system", "developer"].includes(m.role)))
      expect(JSON.stringify(systems[0])).toContain("SYSTEM_A")
      expect(JSON.stringify(systems[1])).toContain("SYSTEM_B")
      expect(JSON.stringify(systems[1])).not.toContain("SYSTEM_A")
      expect(systems[2]).toEqual(systems[1])
      expect(JSON.stringify(requests[0].tools)).toContain("alpha")
      expect(JSON.stringify(requests[1].tools)).toContain("SCHEMA_B")
      expect(JSON.stringify(requests[1].tools)).toContain("gamma")
      expect(JSON.stringify(requests[1].tools)).not.toContain("alpha")
      expect(requests[2].tools).toEqual(requests[1].tools)
      const history = (r: any) => r.messages.filter((m: any) => !["system", "developer"].includes(m.role))
      expect(history(requests[1]).slice(0, history(requests[0]).length)).toEqual(history(requests[0]))
      expect(history(requests[2]).slice(0, history(requests[1]).length)).toEqual(history(requests[1]))
      expect(JSON.stringify(history(requests[1]))).toContain("LOCAL_REPLY")
    } finally { manager.dispose(); server.stop(true) }
  }, 30_000)
})

describe("Pi startup cancellation", () => {
  test("pre-aborted startup never loads the SDK", async () => {
    let loads = 0
    const manager = new PiAgentManager({ loadModels: async () => [], loadSdk: async () => { loads += 1; return fakeSdk() as never } })
    await expect(manager.startTurn({ ...startupArgs, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" })
    expect(loads).toBe(0)
    manager.dispose()
  })

  test.each(["sdk", "resources", "session"] as const)("abort during %s initialization prevents prompt dispatch", async (stage) => {
    const entered = deferred()
    const gate = deferred()
    const session = fakeSession()
    const hold = async () => { entered.resolve(); await gate.promise }
    const sdk = fakeSdk({
      reload: stage === "resources" ? hold : undefined,
      create: async () => { if (stage === "session") await hold(); return session },
    })
    const manager = new PiAgentManager({ loadModels: async () => [], loadSdk: async () => { if (stage === "sdk") await hold(); return sdk as never } })
    const controller = new AbortController()
    const starting = manager.startTurn({ ...startupArgs, signal: controller.signal })
    const rejected = starting.catch((error: unknown) => error)
    await entered.promise
    controller.abort()
    gate.resolve()
    expect(await rejected).toMatchObject({ name: "AbortError" })
    expect(session.calls.prompts).toBe(0)
    expect(manager.getResourceCounts().piSessions).toBe(0)
    expect(session.calls.disposals).toBe(stage === "session" ? 1 : 0)
    manager.dispose()
  })

  test.each(["closeChat", "dispose"] as const)("%s cancels an in-flight session creation", async (action) => {
    const entered = deferred()
    const gate = deferred()
    const session = fakeSession()
    const sdk = fakeSdk({ create: async () => { entered.resolve(); await gate.promise; return session } })
    const manager = new PiAgentManager({ loadModels: async () => [], loadSdk: async () => sdk as never })
    const starting = manager.startTurn(startupArgs)
    const rejected = starting.catch((error: unknown) => error)
    await entered.promise
    if (action === "closeChat") manager.closeChat(startupArgs.chatId)
    else manager.dispose()
    gate.resolve()
    expect(await rejected).toMatchObject({ name: "AbortError" })
    expect(session.calls).toEqual({ prompts: 0, aborts: 1, disposals: 1 })
    expect(manager.getResourceCounts().piSessions).toBe(0)
    manager.dispose()
  })

  test("a late cancelled session cannot replace or dispose its newer owner", async () => {
    const entered = deferred()
    const gate = deferred()
    const stale = fakeSession()
    const fresh = fakeSession()
    let creations = 0
    const sdk = fakeSdk({ create: async () => {
      if (++creations === 1) { entered.resolve(); await gate.promise; return stale }
      return fresh
    } })
    const manager = new PiAgentManager({ loadModels: async () => [], loadSdk: async () => sdk as never })
    const starting = manager.startTurn(startupArgs)
    const rejected = starting.catch((error: unknown) => error)
    await entered.promise
    manager.closeChat(startupArgs.chatId)
    const turn = await manager.startTurn(startupArgs)
    await collectEvents(turn.stream)
    gate.resolve()
    expect(await rejected).toMatchObject({ name: "AbortError" })
    expect(stale.calls).toEqual({ prompts: 0, aborts: 1, disposals: 1 })
    expect(fresh.calls).toEqual({ prompts: 1, aborts: 0, disposals: 0 })
    expect(manager.getResourceCounts().piSessions).toBe(1)
    manager.closeChat(startupArgs.chatId)
    expect(fresh.calls.aborts).toBe(1)
    expect(fresh.calls.disposals).toBe(1)
    manager.dispose()
  })
})

test.each([false, true])("pending catalog requests don't block a new or reused Pi session (warm cache=%s)", async warm => {
  const { createRegistryModelLoader, parseRegistryModelCard } = await import("./registry-models")
  const { ModelsDevCatalog } = await import("./models-dev")
  const gate = deferred(), entered = deferred()
  let now = 0, requests = 0, creations = 0, currentModel: any
  const levels: string[] = []
  const card = parseRegistryModelCard({ id: startupArgs.model, reasoning: { supported_efforts: ["high"] } })!
  const loadModels = createRegistryModelLoader({ now: () => now, catalog: async () => new ModelsDevCatalog({}), fallback: async () => [], fetch: async () => {
    requests++
    if (!warm || requests > 1) { entered.resolve(); await gate.promise }
    return Response.json({ data: [{ id: card.id, reasoning: { supported_efforts: ["high"] }, max_output_tokens: 8192 }] })
  } })
  if (warm) { await loadModels(startupArgs.connection); now = 300_001 }
  const session = { ...fakeSession(), setThinkingLevel: (level: string) => levels.push(level),
    setModel: async (model: any) => { currentModel = model } }
  const sdk = { ...fakeSdk(), createAgentSession: async (options: any) => {
    creations++; currentModel = options.model; levels.push(options.thinkingLevel); return { session }
  } }
  const manager = new PiAgentManager({ loadSdk: async () => sdk as never, loadModels })
  try {
    let turn = await manager.startTurn(startupArgs)
    await collectEvents(turn.stream)
    await entered.promise // Catalog is still pending, but prompt already ran.
    expect(session.calls.prompts).toBe(1)
    turn = await manager.startTurn(startupArgs)
    await collectEvents(turn.stream)
    expect(session.calls.prompts).toBe(2)
    expect(creations).toBe(1)
    expect(levels[0]).toBe(warm ? "high" : "off")
    expect(currentModel.thinkingLevelMap.off).toBeNull()
    expect(currentModel.maxTokens).toBe(warm ? 8192 : 0)
    expect(requests).toBe(warm ? 2 : 1)
    gate.resolve(); await loadModels(startupArgs.connection)
    turn = await manager.startTurn(startupArgs)
    await collectEvents(turn.stream)
    expect(session.calls.prompts).toBe(3)
    expect(creations).toBe(1)
    expect(currentModel.thinkingLevelMap.high).toBe("high")
    expect(currentModel.maxTokens).toBe(8192)
    expect(levels.at(-1)).toBe("high")
  } finally { gate.resolve(); await loadModels(startupArgs.connection); manager.dispose() }
})

describe("translatePiTool", () => {
  test.each([
    ["read", { path: "/a.ts", offset: 5, limit: 10 }, "Read", { file_path: "/a.ts", offset: 5, limit: 10 }],
    ["bash", { command: "ls", timeout: 30 }, "Bash", { command: "ls", timeout: 30_000 }],
    ["write", { path: "/a.ts", content: "hi" }, "Write", { file_path: "/a.ts", content: "hi" }],
    ["grep", { pattern: "foo", path: "/src", ignoreCase: true, limit: 20 }, "Grep", { pattern: "foo", path: "/src", glob: undefined, "-i": true, "-C": undefined, head_limit: 20 }],
    ["find", { pattern: "*.ts", path: "/src" }, "Glob", { pattern: "*.ts", path: "/src" }],
    ["ls", { path: "/src/" }, "Glob", { pattern: "/src/*", path: "/src/" }],
  ])("translates %s", (raw, args, toolName, input) => {
    expect(translatePiTool(raw, args)).toEqual({ toolName, input })
  })

  test("joins multi-edit calls into one old/new pair", () => {
    const result = translatePiTool("edit", {
      path: "/a.ts",
      edits: [{ oldText: "x", newText: "y" }, { oldText: "p", newText: "q" }],
    })
    expect(result).toEqual({
      toolName: "Edit",
      input: { file_path: "/a.ts", old_string: "x\np", new_string: "y\nq" },
    })
  })

  test("defaults ls to the current directory and leaves unknown tools untouched", () => {
    expect(translatePiTool("ls", {}).input.pattern).toBe("./*")
    expect(translatePiTool("load_memory_detail", { id: "M-1" }))
      .toEqual({ toolName: "load_memory_detail", input: { id: "M-1" } })
  })
})

describe("extractPiToolResultContent", () => {
  test("flattens text blocks and keeps image blocks structured", () => {
    expect(extractPiToolResultContent({
      content: [{ type: "text", text: "line1" }, { type: "text", text: "line2" }],
    })).toBe("line1line2")

    const imageResult = { content: [{ type: "image", data: "abc" }] }
    expect(extractPiToolResultContent(imageResult)).toEqual({ content: [{ type: "image", data: "abc" }] })
  })

  test("passes through strings and falls back to output", () => {
    expect(extractPiToolResultContent("done")).toBe("done")
    expect(extractPiToolResultContent({ output: "out" })).toBe("out")
  })
})

describe("normalizePiUsage", () => {
  test("sums cache tokens into input and reports last-turn totals", () => {
    expect(normalizePiUsage({ input: 100, output: 40, cacheRead: 20, cacheWrite: 10 }, 200_000)).toEqual({
      usedTokens: 170,
      inputTokens: 130,
      cachedInputTokens: 20,
      outputTokens: 40,
      lastUsedTokens: 170,
      lastInputTokens: 130,
      lastCachedInputTokens: 20,
      lastOutputTokens: 40,
      maxTokens: 200_000,
      compactsAutomatically: true,
    })
  })

  test("returns null for empty usage and tolerates missing fields", () => {
    expect(normalizePiUsage({})).toBeNull()
    expect(normalizePiUsage(null)).toBeNull()
    const partial = normalizePiUsage({ input: 5 })
    expect(partial?.usedTokens).toBe(5)
    expect(partial?.maxTokens).toBeUndefined()
  })
})

describe("buildRegistryModel", () => {
  test("synthesizes an openai-completions model for any registry id", () => {
    const model = buildRegistryModel(
      { provider: "custom", baseUrl: "https://example.com/v1", apiKey: "k" },
      "z-ai/glm-5.3-flash"
    )
    expect(model.id).toBe("z-ai/glm-5.3-flash")
    expect(model.provider).toBe("custom")
    expect(model.baseUrl).toBe("https://example.com/v1")
    expect(model.api).toBe("openai-completions")
    expect(model.compat).toEqual({ thinkingFormat: "openai" })
  })

  test("uses the openrouter thinking format on the OpenRouter route", () => {
    const model = buildRegistryModel(
      { provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "k" },
      "z-ai/glm-5.3-flash"
    )
    expect(model.compat).toEqual({ thinkingFormat: "openrouter" })
  })
})

describe("resolvePiConnection", () => {
  test("falls back to OPENROUTER_API_KEY when no Model Registry is configured", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-test"
    const connection = await resolvePiConnection()
    // A registry connection (if configured on the machine) also counts as a
    // valid connection; the env key is only exercised when none exists.
    expect(connection).not.toBeNull()
    if (connection?.provider === "openrouter") {
      expect(connection.apiKey).toBe("sk-or-test")
      expect(connection.baseUrl).toContain("openrouter.ai")
    }
  })
})

describe("PiAgentManager", () => {
  test("a turn without a connection streams a result error entry", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memosync-pi-"))
    tempDirs.push(dir)
    const manager = new PiAgentManager({ dataDir: dir })

    const turn = await manager.startTurn({
      chatId: "chat-1",
      cwd: dir,
      content: "hello",
      model: "z-ai/glm-5.3-flash",
      effort: "medium",
      sessionToken: null,
      forkSession: false,
      connection: null,
    })

    expect(turn.provider).toBe("pi")
    const events = await collectEvents(turn.stream)
    expect(events).toHaveLength(1)
    const event = events[0]
    if (event.type !== "transcript") throw new Error("expected a transcript event")
    expect(event.entry).toMatchObject({ kind: "result", subtype: "error", isError: true, result: MISSING_PI_CONNECTION_MESSAGE })
    expect(manager.getResourceCounts().piSessions).toBe(0)
    manager.dispose()
  })

  test("closeChat and dispose are no-ops for unknown or empty chats", () => {
    const manager = new PiAgentManager({ dataDir: "/tmp/memosync-pi-empty" })
    manager.closeChat("missing")
    manager.dispose()
    expect(manager.getResourceCounts().piSessions).toBe(0)
  })

  test("built-in tool list covers the pi tools surfaced in system_init", () => {
    expect(PI_TOOL_NAMES).toEqual(["read", "bash", "edit", "write", "grep", "find", "ls"])
  })

  test("bash spawn env keeps ordinary variables and strips credentials", () => {
    const env = scrubPiShellEnv({
      PATH: "/usr/bin",
      HOME: "/home/u",
      USER: "u",
      SHELL: "/bin/bash",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TERM: "xterm-256color",
      TMPDIR: "/tmp",
      GIT_AUTHOR_NAME: "Baiqiao",
      XAUTHORITY: "/tmp/xauth",
      OPENROUTER_API_KEY: "sk-or-live",
      DEEPSEEK_API_KEY: "ds-live",
      MEMOSYNC_CODEX_API_KEY: "codex-key",
      GITHUB_TOKEN: "ghp_abc123456789",
      NESTED_SECRET: "not-a-shape-secret",
      APP_PASSWORD: "pw",
      CREDENTIALS_JSON: "{}",
      AUTH_HEADER: "x",
      SESSION_COOKIE: "c",
      AWS_PRIVATE_KEY: "k",
      LOOKS_SECRET: "sk-proj-plainvalue12345",
    })
    expect(env.PATH).toBe("/usr/bin")
    expect(env.HOME).toBe("/home/u")
    expect(env.USER).toBe("u")
    expect(env.SHELL).toBe("/bin/bash")
    expect(env.LANG).toBe("en_US.UTF-8")
    expect(env.LC_ALL).toBe("en_US.UTF-8")
    expect(env.TERM).toBe("xterm-256color")
    expect(env.TMPDIR).toBe("/tmp")
    expect(env.GIT_AUTHOR_NAME).toBe("Baiqiao")
    expect(env.XAUTHORITY).toBe("/tmp/xauth")
    for (const leaked of [
      "OPENROUTER_API_KEY",
      "DEEPSEEK_API_KEY",
      "MEMOSYNC_CODEX_API_KEY",
      "GITHUB_TOKEN",
      "NESTED_SECRET",
      "APP_PASSWORD",
      "CREDENTIALS_JSON",
      "AUTH_HEADER",
      "SESSION_COOKIE",
      "AWS_PRIVATE_KEY",
      "LOOKS_SECRET",
    ]) {
      expect(env[leaked]).toBeUndefined()
    }
  })

  test.each([
    [false, "Pi session file not found"],
    [true, "Pi session file for fork not found"],
  ])("a missing persisted session file fails the turn instead of starting fresh (fork=%s)", async (forkSession, message) => {
    const dir = await mkdtemp(path.join(tmpdir(), "memosync-pi-"))
    tempDirs.push(dir)
    const manager = new PiAgentManager({ dataDir: dir, loadModels: async () => [] })

    const missing = path.join(dir, "sessions", "gone.jsonl")
    const turn = await manager.startTurn({
      chatId: "chat-missing",
      cwd: dir,
      content: "hello",
      model: "z-ai/glm-5.3-flash",
      effort: "medium",
      sessionToken: missing,
      forkSession,
      connection: { provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-or-test" },
    })

    const events = await collectEvents(turn.stream)
    const results = events.filter((event) => event.type === "transcript")
    expect(results).toHaveLength(1)
    const entry = results[0]
    if (entry.type !== "transcript") throw new Error("expected a transcript event")
    expect(entry.entry).toMatchObject({ kind: "result", subtype: "error", isError: true })
    expect(String((entry.entry as { result?: unknown }).result)).toContain(message)
    // No fresh session replaced the lost history.
    expect(manager.getResourceCounts().piSessions).toBe(0)
    manager.dispose()
  })
})

 test("model-card normalization and structured output survive session reuse", async () => {
  const { parseRegistryModelCard } = await import("./registry-models")
  const card = parseRegistryModelCard({ id: "model", supported_parameters: ["reasoning", "structured_outputs", "response_format"], reasoning: { mandatory: true, supported_efforts: ["low", "high", "xhigh", "max"], default_effort: "max" } })!
  const payloads: Record<string, unknown>[] = []
  const created: any[] = []
  const thinking: string[] = []
  let currentModel: any
  const session = { ...fakeSession(), agent: {} as any,
    setModel: async (model: any) => { currentModel = model },
    setThinkingLevel: (level: string) => { thinking.push(level) },
    prompt: async () => { payloads.push(await session.agent.onPayload({ messages: [] }, currentModel)) },
  }
  const sdk = { ...fakeSdk(), createAgentSession: async (options: any) => { created.push(options); currentModel = options.model; return { session } } }
  const manager = new PiAgentManager({ loadSdk: async () => sdk as never, loadModels: cachedModels([card]) })
  const schema = { type: "object", properties: { selected: { type: "array" } }, required: ["selected"], additionalProperties: false }
  try {
    let turn = await manager.startTurn({ ...startupArgs, model: "model", effort: "off", outputSchema: schema })
    await collectEvents(turn.stream)
    expect(created[0].thinkingLevel).toBe("xhigh")
    expect(currentModel.thinkingLevelMap.xhigh).toBe("max")
    expect(payloads[0].response_format).toMatchObject({ type: "json_schema", json_schema: { strict: true, schema } })
    turn = await manager.startTurn({ ...startupArgs, model: "model", effort: "xhigh" })
    await collectEvents(turn.stream)
    expect(currentModel.thinkingLevelMap.xhigh).toBe("xhigh")
    expect(payloads[1]).not.toHaveProperty("response_format")
    turn = await manager.startTurn({ ...startupArgs, model: "model", effort: "low" })
    await collectEvents(turn.stream)
    expect(thinking.at(-1)).toBe("low")
    expect(created).toHaveLength(1)
  } finally { manager.dispose() }
 })

test.each([[true, "openai-completions"], [false, "openai-completions"], [true, "openai-responses"], [false, "openai-responses"]] as const)(
  "Pi preserves live fields after bundled reasoning supplementation (structured output=%s, api=%s)", async (structured, api) => {
  const { createRegistryModelLoader, parseRegistryModelCard } = await import("./registry-models")
  const { ModelsDevCatalog } = await import("./models-dev")
  const old = { ...parseRegistryModelCard({ id: "model", reasoning: { supported_efforts: ["low", "high", "max"] }, context_length: 200_000 })!,
    metadataSource: "pi" as const, maxTokens: 64_000, supportsStructuredOutput: !structured, cost: { input: 5, output: 15 }, inputModalities: ["text", "image"] }
  const loadModels = createRegistryModelLoader({ catalog: async () => new ModelsDevCatalog({}), fallback: async () => [old],
    fetch: async () => Response.json({ data: [{ id: "model", context_length: 1_048_576, architecture: { input_modalities: ["text"] },
      pricing: { prompt: 0, completion: "0.0000002" }, ...(structured ? { max_output_tokens: 65_536 } : {}),
      supported_parameters: ["reasoning", ...(structured ? ["structured_outputs", "response_format"] : [])] }] }) })
  let currentModel: any, payload: any
  const official = api === "openai-responses"
    ? { provider: "openai" as const, baseUrl: "https://api.openai.com/v1", apiKey: "fixture-key" }
    : { provider: "openrouter" as const, baseUrl: "https://openrouter.ai/api/v1", apiKey: "fixture-key" }
  const knownModel = { ...buildRegistryModel(official, "model", old), api, maxTokens: 64_000, compat: { supportsDeveloperRole: false } }
  const session = { ...fakeSession(), agent: {} as any,
    prompt: async () => { payload = await session.agent.onPayload({ messages: [], text: { verbosity: "low" } }, currentModel) } }
  const sdk = { ...fakeSdk(), ModelRuntime: { create: async () => ({ setRuntimeApiKey: async () => {}, registerProvider() {}, getModel: () => knownModel }) },
    createAgentSession: async (options: any) => { currentModel = options.model; return { session } } }
  await loadModels(official, "model") // The picker has loaded the shared cache.
  const manager = new PiAgentManager({ loadSdk: async () => sdk as never, loadModels })
  try {
    const turn = await manager.startTurn({ ...startupArgs, model: "model", effort: "high",
      connection: official,
      outputSchema: { type: "object", properties: {}, additionalProperties: false } })
    await collectEvents(turn.stream)
    expect(currentModel.contextWindow).toBe(1_048_576)
    expect(currentModel.maxTokens).toBe(structured ? 65_536 : 64_000)
    expect(currentModel.cost.input).toBe(0)
    expect(currentModel.cost.output).toBeCloseTo(0.2)
    expect(currentModel.input).toEqual(["text"])
    expect(currentModel.compat.supportsDeveloperRole).toBe(false)
    expect(currentModel.api).toBe(api)
    if (api === "openai-responses") {
      expect(Boolean(payload.text?.format)).toBe(structured)
      expect(payload.text.verbosity).toBe("low")
      expect(payload.response_format).toBeUndefined()
      if (structured) expect(payload.text.format).toMatchObject({ type: "json_schema", strict: true, schema: { type: "object" } })
    } else {
      expect(Boolean(payload.response_format)).toBe(structured)
    }
  } finally { manager.dispose() }
})

test.each([false, true])("an official SDK model keeps limits and prices when metadata is missing (cached=%s)", async cached => {
  const { parseRegistryModelCard } = await import("./registry-models")
  const card = parseRegistryModelCard({ id: "sdk-model" })!
  const connection = { provider: "openai" as const, baseUrl: "https://api.openai.com/v1", apiKey: "fixture-key" }
  const known = { ...buildRegistryModel(connection, card.id), contextWindow: 1_000_000, maxTokens: 64_000,
    cost: { input: 5, output: 15, cacheRead: 1, cacheWrite: 2 }, input: ["text"], thinkingLevelMap: { off: "none" } }
  let selected: any
  const sdk = { ...fakeSdk(), ModelRuntime: { create: async () => ({ setRuntimeApiKey: async () => {}, registerProvider() {}, getModel: () => known }) },
    createAgentSession: async (options: any) => { selected = options.model; return { session: fakeSession() } } }
  const manager = new PiAgentManager({ loadSdk: async () => sdk as never, loadModels: cached ? cachedModels([card]) : async () => [] })
  try {
    const turn = await manager.startTurn({ ...startupArgs, connection, model: card.id })
    await collectEvents(turn.stream)
    expect(selected.contextWindow).toBe(1_000_000)
    expect(selected.maxTokens).toBe(64_000)
    expect(selected.cost).toEqual(known.cost)
    expect(selected.input).toEqual(["text"])
    expect(selected.thinkingLevelMap.off).toBeNull()
  } finally { manager.dispose() }
})

test('memory forks pin effective metadata and system prompt, and refresh their tool gate on reuse', async () => {
  const { parseRegistryModelCard } = await import('./registry-models')
  const card = parseRegistryModelCard({ id: 'model', reasoning: { supported_efforts: ['high'], default_effort: 'high' } })!
  const created: any[] = []
  const session = { ...fakeSession(), systemPrompt: 'parent prompt', agent: {
    transformContext: undefined as any,
    beforeToolCall: undefined as any,
  } }
  const sdk = { ...fakeSdk(), createAgentSession: async (args: any) => { created.push(args); return { session } } }
  let catalogReads = 0
  const manager = new PiAgentManager({ loadSdk: async () => sdk as never, loadModels: async () => { catalogReads++; return [] } })
  let recorded: any
  try {
    const turn = await manager.startTurn({ ...startupArgs, model: 'model', effort: 'high', modelCard: card,
      systemPrompt: 'parent frozen prompt', onLaunch: launch => { recorded = launch },
      beforeToolCall: async () => ({ block: true, reason: 'read-only branch' }) })
    await collectEvents(turn.stream)
    expect(recorded.options.effort).toBe('high')
    expect(recorded.options.modelCard).toBe(card)
    expect(created[0].thinkingLevel).toBe('high')
    expect(catalogReads).toBe(0)
    const messages = await session.agent.transformContext([{ role: 'system', content: 'reloaded project prompt', timestamp: 1 }])
    expect(messages[0].content).toBe('parent frozen prompt')
    expect(await session.agent.beforeToolCall({ toolCall: { name: 'write' }, args: {} })).toMatchObject({ block: true })
    expect(recorded.options.systemPrompt).toBe('parent frozen prompt')
    const next = await manager.startTurn({ ...startupArgs, model: 'model', effort: 'high', modelCard: card,
      systemPrompt: 'parent frozen prompt',
      beforeToolCall: async () => ({ block: true, reason: 'zero reads left' }) })
    await collectEvents(next.stream)
    expect(await session.agent.beforeToolCall({ toolCall: { name: 'read' }, args: {} })).toMatchObject({ block: true, reason: 'zero reads left' })
  } finally { manager.dispose() }
})

describe("Pi context delivery acknowledgement", () => {
  function ingressSession() {
    const session = fakeSession() as any
    session.sessionId = 'pi-ingress-session'
    session.sendCustomMessage = async () => {}
    session.resourceLoader = { reload: async () => {}, getSkills: () => ({ skills: [] }) }
    session.promptTemplates = []
    let listener: ((event: any) => void) | undefined
    session.subscribe = (cb: any) => { listener = cb; return () => { listener = undefined } }
    return { session, emit: (event: any) => listener?.(event) }
  }
  const ingressArgs = (accepted: () => void) => ({
    ...startupArgs,
    prepareContext: () => ({ text: 'CTX', accepted }),
  })

  test("receipt fires once on the user message_start — never on metadata send, assistant echo, or prompt resolution", async () => {
    const { session, emit } = ingressSession()
    const promptGate = deferred()
    session.prompt = async () => { session.calls.prompts += 1; session.isStreaming = true; await promptGate.promise; session.isStreaming = false }
    const sdk = fakeSdk({ create: async () => session })
    const manager = new PiAgentManager({ loadSdk: async () => sdk as never, loadModels: async () => [] })
    let accepted = 0
    const turn = await manager.startTurn(ingressArgs(() => { accepted += 1 }))
    try {
      expect(session.calls.prompts).toBe(1)
      expect(accepted).toBe(0)                                    // metadata + dispatch are not ingress
      emit({ type: 'message_start', message: { role: 'assistant' } })
      expect(accepted).toBe(0)
      emit({ type: 'message_start', message: { role: 'user' } })
      expect(accepted).toBe(1)
      emit({ type: 'message_start', message: { role: 'user' } })
      expect(accepted).toBe(1)
      promptGate.resolve()
      await collectEvents(turn.stream)
      expect(accepted).toBe(1)                                    // prompt-resolution fallback must not double-fire
      expect(turn.provider).toBe('pi')
    } finally { manager.dispose() }
  })

  test("rejected prompt never acknowledges", async () => {
    const { session } = ingressSession()
    session.prompt = async () => { throw new Error('prompt failed') }
    const sdk = fakeSdk({ create: async () => session })
    const manager = new PiAgentManager({ loadSdk: async () => sdk as never, loadModels: async () => [] })
    let accepted = 0
    const turn = await manager.startTurn(ingressArgs(() => { accepted += 1 }))
    try {
      const events = await collectEvents(turn.stream)
      expect(accepted).toBe(0)
      expect(events.at(-1)?.entry).toMatchObject({ kind: 'result', isError: true })
    } finally { manager.dispose() }
  })

  test("missing connection with a coordinator prepareContext throws instead of a synthetic failed turn", async () => {
    const manager = new PiAgentManager({ loadSdk: async () => fakeSdk() as never, loadModels: async () => [] })
    try {
      await expect(manager.startTurn({ ...ingressArgs(() => {}), connection: undefined } as never)).rejects.toThrow(MISSING_PI_CONNECTION_MESSAGE)
      // Without prepareContext the legacy synthetic failed turn is kept.
      const turn = await manager.startTurn({ ...startupArgs, connection: undefined } as never)
      const events = await collectEvents(turn.stream)
      expect(events.at(-1)?.entry).toMatchObject({ kind: 'result', isError: true })
    } finally { manager.dispose() }
  })
})
