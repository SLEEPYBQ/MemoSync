import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentCoordinator, startClaudeSession } from './agent'
import { EventStore } from './event-store'
import { MemoryService } from './memory'
import { buildMemoryToolSpecs } from './memory/tools'
import { discovery, type NativeCommandRuntime } from './command-registry'
import { planMemoryInjection } from './memory/injection'
import type { PreparedNativeContext } from './context-compiler'

for (const engine of ['claude', 'codex', 'pi', 'opencode'] as const) {
  test(`${engine} ordinary turn delivers stable schemas, effective policy and semantic memory revisions only on native receipt`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'memosync-normal-context-'))
    const store = new EventStore(join(root, 'data'))
    await store.initialize()
    const project = await store.openProject(root)
    const chat = await store.createChat(project.id)
    await store.setChatProvider(chat.id, engine)
    const memory = new MemoryService({ dbPath: join(root, 'memory.sqlite'), dataDir: join(root, 'memory') })
    const a = memory.store.create({ content: 'Keep native instructions.', scope: 'project', projectId: project.id, type: 'constraint' }, { actor: 'user' })
    const b = memory.store.create({ content: 'Use local fixtures.', scope: 'project', projectId: project.id, type: 'constraint' }, { actor: 'user' })
    const version = { claude: '2.1.318', codex: '0.166.0-alpha.6', pi: '1.5.0', opencode: '1.19.5' }[engine]
    const target = { nativeSession: `${engine}-session`, nativeInstance: `${engine}-instance`, version }
    const source = { api: 'synthetic-native-fixture', version, evidence: 'native-response' as const }
    const native: NativeCommandRuntime = { instance: target.nativeInstance, session: target.nativeSession, version, alive: () => true,
      discover: async () => ({ commands: discovery('ready', [], source), skills: discovery('ready', [], source), connectors: discovery('ready', [], source) }) }
    let prepared: PreparedNativeContext | undefined, finish: (() => void) | undefined, executionControl: any
    const stream = { async *[Symbol.asyncIterator]() { await new Promise<void>(resolve => { finish = resolve }) } }
    const turn = { provider: engine, stream, interrupt: async () => { finish?.() }, close: () => { finish?.() } }
    const adapterArgs: any[] = []
    const startTurn = async (args: any) => {
      await args.onExecutionPolicyApplied?.(target.nativeSession)
      prepared = args.prepareContext(target)
      adapterArgs.push(args)
      return turn
    }
    let claudePromptText = ''
    let claudeMemoryBlock = ''
    const coordinator = new AgentCoordinator({ store, memory, onStateChange() {},
      stableToolSchemas: () => [{ name: 'host.open', description: 'Open a workspace view', schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } }],
      resolvePiConnection: async () => ({ provider: 'custom', baseUrl: 'http://127.0.0.1:1', apiKey: 'synthetic' }),
      startClaudeSession: async (args: any) => {
        executionControl = args.executionControl
        claudeMemoryBlock = args.memoryPlan?.block ?? ''
        return { ...turn, provider: 'claude', commandRuntime: native, memoryPlan: args.memoryPlan,
          parentLaunch: { provider: 'claude', memorySpecs: buildMemoryToolSpecs(memory), options: { model: 'synthetic' } },
          setExecutionControl(control: unknown) { executionControl = control },
          sendPrompt: async (text: string, context: any) => { await executionControl.onApplied(); prepared = context.prepareContext(target); claudePromptText = text },
          setModel: async () => {}, setPermissionMode: async () => {} } as never
      },
      codexManager: { startSession: async () => target.nativeSession, startTurn, getCommandRuntime: () => native, stopSession() {}, stopAll() {} } as never,
      piManager: { startTurn, getCommandRuntime: () => native, closeChat() {}, dispose() {} } as never,
      opencodeManager: { startTurn, getCommandRuntime: () => native, closeChat() {}, dispose() {} } as never,
    })
    try {
      const turnId = crypto.randomUUID()
      const policy = (coordinator as any).executionPolicyFor(chat.id, engine)
      const policyScope = (coordinator as any).harnessPolicies.beginTurn(chat.id, policy.policy, policy.revision, turnId, version)
      await (coordinator as any).bootEngineTurn({ chatId: chat.id, provider: engine, model: 'synthetic', effort: 'none', planMode: false,
        engineRuntime: { engine, executable: { state: 'ready', version }, env: { HOME: root }, args: [], model: 'synthetic', isolated: true },
        memoryState: { control: 'auto', memoryActive: true, learnActive: false }, attachments: [], content: 'Ordinary user request.', turnId, policyScope },
        { chat, project, turnNumber: 1, memoryDisabledForTurn: false })
      expect(prepared).toBeDefined()
      expect(prepared!.text).toContain('Preserve recognized user and project instructions')
      expect(prepared!.text).toContain('"name":"host.open"')
      expect(prepared!.text).toContain('"required":["path"]')
      expect(prepared!.text).toContain('"name":"load_memory_detail"')
      expect(prepared!.text).toContain('"policyRevision":1')
      expect(prepared!.text).toContain(`"nativeInstance":"${target.nativeInstance}"`)
      expect((coordinator as any).contextBaselines.has(chat.id)).toBe(false)
      // Submission to the adapter is not delivery: memoryDeliveryAccepted
      // stays false until the receipt — except Codex, whose thread/turn-start
      // acknowledgement IS the native ingress boundary.
      const activeTurn = (coordinator as any).activeTurns.get(chat.id)
      if (engine === 'codex') expect(activeTurn.memoryDeliveryAccepted).toBe(true)
      else expect(activeTurn.memoryDeliveryAccepted ?? false).toBe(false)
      if (engine === 'claude') {
        // The boot append is only a diff seed — no receipt means no baseline.
        const claudeSession = (coordinator as any).claudeSessions.get(chat.id)
        expect(claudeSession.memoryBaseline).toBeNull()
        expect(claudeSession.bootMemorySeed?.size).toBe(2)
      }
      prepared!.accepted()
      expect((coordinator as any).contextBaselines.get(chat.id).policyRevision).toBe(1)
      expect(activeTurn.memoryDeliveryAccepted).toBe(true)
      if (engine === 'claude') {
        expect((coordinator as any).claudeSessions.get(chat.id).memoryBaseline?.size).toBe(2)
      }
      // The selected content rides the wire exactly once: the human channel
      // carries it, the machine payload ships only the projected upsert.
      const lastArgs = adapterArgs.at(-1)
      const humanChannel = engine === 'claude' ? `${claudeMemoryBlock}\n${claudePromptText}`
        : engine === 'codex' ? String(lastArgs?.developerInstructions ?? '')
        : engine === 'opencode' ? String(lastArgs?.memoryContext ?? '')
        : String(lastArgs?.content ?? '')
      const wire = `${prepared!.text}\n${humanChannel}`
      expect(wire.split(a.content)).toHaveLength(2)
      expect(wire.split(b.content)).toHaveLength(2)
      // Mirrors the restore path: explicit admitted plan + full-body payload.
      const compose = () => (coordinator as any).prepareCurrentContext(chat.id, target, {
        plan: planMemoryInjection({ memory, projectId: project.id, chatId: chat.id,
          restrictToIds: (coordinator as any).turnMemoryRestriction.get(chat.id) }),
        memoryPayload: 'inline',
      })
      // Use the same native declarations retained by the real adapters.
      if (engine !== 'claude') (coordinator as any).parentLaunches.set(chat.id, { provider: engine, ...(engine === 'codex'
        ? { session: { dynamicTools: (await import('./memory/codex-adapter')).toCodexDynamicTools(buildMemoryToolSpecs(memory)) } }
        : { options: { memorySpecs: buildMemoryToolSpecs(memory) } }) })
      expect(compose().text).toBe('')
      memory.store.addRelation(a.id, b.id, 'conflicts_with')
      const relation = compose()
      expect(relation.text).toContain(a.id)
      expect(relation.text).toContain('"version":1')
      relation.accepted()
      ;(coordinator as any).turnMemoryRestriction.set(chat.id, [a.id])
      expect(compose().text).toContain(`"id":"${b.id}","reason":"not-in-current-view"`)
      const withoutMemory = (coordinator as any).prepareCurrentContext(chat.id, target, { plan: null, disabled: true })
      expect(withoutMemory.text).toContain('"availableHostTools":["host.open"]')
      withoutMemory.accepted()
      const withMemory = compose()
      expect(withMemory.text).toContain('"availableHostTools":["host.open","load_memory_detail"]')
      expect(withMemory.text).toContain(a.id)
      // A receipt compiled before invalidation is stale: neither the real
      // turn receipt nor an ad-hoc recompile may re-advance either baseline
      // (the context baseline and, for Claude, the session memory baseline).
      const stale = compose()
      ;(coordinator as any).invalidateNativeContext(chat.id)
      prepared!.accepted()
      stale.accepted()
      expect((coordinator as any).contextBaselines.has(chat.id)).toBe(false)
      if (engine === 'claude') {
        const session = (coordinator as any).claudeSessions.get(chat.id)
        expect(session.memoryBaseline?.size ?? 0).toBe(0)
      }
      // The restore path ships the full payload again after invalidation — for
      // the still-admitted memory (b remains restricted out of this view).
      const restored = compose()
      expect(restored.text).toContain(`"content":"${a.content}"`)
      expect(restored.text).not.toContain(`"content":"${b.content}"`)
      expect(coordinator.getCommandCatalog(chat.id).runtime).toMatchObject({ nativeSession: target.nativeSession, policyRevision: 1 })
    } finally {
      finish?.()
      await coordinator.closeChat(chat.id)
      memory.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test('compact restore resends only the memory this native session provably accepted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memosync-compact-hooks-'))
  const store = new EventStore(join(root, 'data'))
  await store.initialize()
  const project = await store.openProject(root)
  const chat = await store.createChat(project.id)
  await store.setChatProvider(chat.id, 'pi')
  const memory = new MemoryService({ dbPath: join(root, 'memory.sqlite'), dataDir: join(root, 'memory') })
  const a = memory.store.create({ content: 'Accepted rule A', scope: 'project', projectId: project.id, type: 'constraint' }, { actor: 'user' })
  const b = memory.store.create({ content: 'Unaccepted rule B', scope: 'project', projectId: project.id, type: 'constraint' }, { actor: 'user' })
  const coordinator = new AgentCoordinator({ store, memory, onStateChange() {}, stableToolSchemas: () => [] })
  const source = { api: 'synthetic-native-fixture', version: 'v1', evidence: 'native-response' as const }
  const mkNative = (instance: string): NativeCommandRuntime => ({ instance, session: 'native-session', version: 'v1',
    alive: () => true,
    discover: async () => ({ commands: discovery('ready', [], source), skills: discovery('ready', [], source), connectors: discovery('ready', [], source) }) })
  const target = { nativeSession: 'native-session', nativeInstance: 'native-instance', version: 'v1' }
  const accept = () => {
    const prepared = (coordinator as any).prepareCurrentContext(chat.id, target, {
      plan: planMemoryInjection({ memory, projectId: project.id, chatId: chat.id, restrictToIds: [a.id] }),
      memoryPayload: 'separate',
    })
    prepared.accepted()
  }
  try {
    const hooks = (coordinator as any).commandContextHooks(chat.id, mkNative('native-instance'))
    // Nothing was ever accepted for this session → restore carries no memory.
    hooks.invalidateContext()
    expect(hooks.restoreText()).not.toContain('Accepted rule A')

    // Only A was accepted (B exists in the store, C lands after acceptance).
    accept()
    const c = memory.store.create({ content: 'Late rule C', scope: 'project', projectId: project.id, type: 'constraint' }, { actor: 'user' })
    hooks.invalidateContext()
    const restored = hooks.restoreText()
    expect(restored).toContain('"content":"Accepted rule A"')
    expect(restored).not.toContain(b.content)
    expect(restored).not.toContain(c.content)
    hooks.contextAccepted(restored)
    expect((coordinator as any).contextBaselines.has(chat.id)).toBe(true)

    // Editing an accepted memory must fail before any native restore call.
    memory.store.update(a.id, { content: 'Accepted rule A revised' }, { actor: 'user' })
    hooks.invalidateContext()
    expect(() => hooks.restoreText()).toThrow('Previously accepted memory changed')
    expect((coordinator as any).contextBaselines.has(chat.id)).toBe(false)

    // A pending restore whose context is invalidated must not commit, even if
    // the ack text is byte-identical.
    accept()
    hooks.invalidateContext()
    const stale = hooks.restoreText()
    hooks.invalidateContext()
    expect(() => hooks.contextAccepted(stale)).toThrow('Context restoration no longer current')
    expect((coordinator as any).contextBaselines.has(chat.id)).toBe(false)

    // Same session id on a DIFFERENT instance may not reuse the old ACK.
    accept()
    const foreign = (coordinator as any).commandContextHooks(chat.id, mkNative('other-instance'))
    foreign.invalidateContext()
    expect(foreign.restoreText()).not.toContain('Accepted rule A revised')
  } finally {
    await coordinator.closeChat(chat.id)
    memory.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test.each(['cancelled', 'error_during_execution', 'success'])('claude context receipt fires only on user replay or a successful correlated result (%s)', async (subtype) => {
  let count = 0
  const id = crypto.randomUUID()
  const session = await startClaudeSession({
    engineRuntime: { engine: 'claude', model: 'synthetic', env: {}, args: [], executable: { state: 'ready', version: '2.1.318' }, isolated: true } as never,
    localPath: tmpdir(),
    model: 'synthetic',
    planMode: false,
    sessionToken: null,
    forkSession: false,
    onToolRequest: async () => ({}),
    queryFn: (() => ({
      close() {},
      async *[Symbol.asyncIterator]() {
        yield { type: 'result', subtype, is_error: subtype === 'error_during_execution', user_message_uuid: id, result: 'fixture' }
      },
    })) as never,
  })
  try {
    await session.sendPrompt('fixture', {
      promptId: id,
      promptSeq: 1,
      prepareContext: () => ({ text: 'fixture', accepted: () => { count += 1 } }),
    })
    for await (const _event of session.stream) { /* drain */ }
    expect(count).toBe(subtype === 'success' ? 1 : 0)
  } finally {
    session.close()
  }
})

test('antigravity plan-approval continuation pins the confirmed view — an edited rule rejects before native calls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memosync-continuation-'))
  const store = new EventStore(join(root, 'data'))
  await store.initialize()
  const project = await store.openProject(root)
  const chat = await store.createChat(project.id)
  await store.setChatProvider(chat.id, 'antigravity')
  const memory = new MemoryService({ dbPath: join(root, 'memory.sqlite'), dataDir: join(root, 'memory') })
  const a = memory.store.create({ content: 'Pinned rule A', scope: 'project', projectId: project.id, type: 'constraint' }, { actor: 'user' })
  const prior = planMemoryInjection({ memory, projectId: project.id, chatId: chat.id, restrictToIds: [a.id] }).view
  // The approved rule changes between approval and the continuation boot.
  memory.store.update(a.id, { content: 'Pinned rule A revised' }, { actor: 'user' })
  const coordinator = new AgentCoordinator({ store, memory, onStateChange() {}, stableToolSchemas: () => [] })
  let nativeCalls = 0
  const turn = { provider: 'antigravity', stream: { async *[Symbol.asyncIterator]() {} }, interrupt: async () => {}, close: () => {} }
  ;(coordinator as any).antigravityManager = { startTurn: async () => { nativeCalls += 1; return turn }, closeChat() {}, dispose() {} }
  try {
    const turnId = crypto.randomUUID()
    const policy = (coordinator as any).executionPolicyFor(chat.id, 'antigravity')
    const policyScope = (coordinator as any).harnessPolicies.beginTurn(chat.id, policy.policy, policy.revision, turnId, 'synthetic')
    await expect((coordinator as any).bootEngineTurn({
      chatId: chat.id, provider: 'antigravity', model: 'synthetic', effort: 'none', planMode: false,
      engineRuntime: { engine: 'antigravity', executable: { state: 'ready', version: '1.0' }, env: { HOME: root }, args: [], model: 'synthetic', isolated: true },
      memoryState: { control: 'auto', memoryActive: true, learnActive: false }, attachments: [], content: 'continue', turnId, policyScope,
      restrictMemoryIds: [a.id], continuationView: prior,
    }, { chat, project, turnNumber: 2, memoryDisabledForTurn: false })).rejects.toThrow('changed after approval')
    expect(nativeCalls).toBe(0)
  } finally {
    await coordinator.closeChat(chat.id).catch(() => {})
    memory.close()
    rmSync(root, { recursive: true, force: true })
  }
})
