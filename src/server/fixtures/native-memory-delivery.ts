import { expect } from 'bun:test'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { AgentCoordinator } from '../agent'
import { EventStore } from '../event-store'
import { MemoryService } from '../memory'
import { executableLauncher } from '../model-access/launcher'
import { parseExecutableVersion, runExecutableProbe } from '../model-access/probe'
import type { EngineRuntime } from '../model-access/runtime'
import { PiAgentManager } from '../pi-agent'

export async function installedVersion(binary: string, env: Record<string, string | undefined>) {
  const result = await runExecutableProbe(await executableLauncher(binary, env), ['--version'], env, 5000)
  const version = result.ok && parseExecutableVersion(result.output)
  if (!version) throw new Error('Native fixture did not report its version')
  return version
}

// Each native fixture supplies its actual loopback model payloads. Bypass only
// account resolution so a live profile can never become the inference target.
export async function proveNativeMemoryDelivery(root: string, runtime: EngineRuntime, requests: () => unknown[],
  pi?: { loadSdk?: NonNullable<ConstructorParameters<typeof PiAgentManager>[0]>['loadSdk'] }) {
  const cwd = join(realpathSync(root), 'memory delivery project')
  mkdirSync(cwd)
  const store = new EventStore(join(root, 'delivery-events'))
  await store.initialize()
  const project = await store.openProject(cwd, 'Synthetic delivery')
  const chat = await store.createChat(project.id)
  const memory = new MemoryService({ dbPath: ':memory:', dataDir: join(root, 'delivery-memory') })
  const coordinator = new AgentCoordinator({ store, memory, onStateChange() {},
    piManager: new PiAgentManager({ dataDir: join(root, 'delivery-pi'), loadModels: async () => [], ...(pi ?? {}) }),
    generateTitle: async () => ({ title: 'Synthetic delivery', usedFallback: true, failureMessage: null }),
    getMemorySettings: () => ({ enabled: true, learn: false, control: 'auto' }),
  })
  const create = (content: string) => memory.store.create({ content, scope: 'project', projectId: project.id, type: 'constraint' }, { actor: 'user' })
  const one = create('SYNTHETIC_KEEP_A_724'), two = create('SYNTHETIC_KEEP_B_814'), three = create('SYNTHETIC_KEEP_C_905'), excluded = create('SYNTHETIC_NEVER_SEND_503')
  const upsert = (content: string) => JSON.stringify({ content }).slice(1, -1)
  const receipts: string[][] = []
  async function until(ok: () => boolean) {
    const end = Date.now() + 20000
    while (!ok()) {
      if (Date.now() > end) throw new Error(`${runtime.engine} timed out waiting for native memory delivery`)
      await Bun.sleep(10)
    }
  }
  const compactProven = runtime.engine !== 'opencode' || ['1.19.5', '2.5.1'].includes(runtime.executable.version ?? '')
  try {
    let token: string | null = null
    for (const [i, selected] of [one, two, three].entries()) {
      const content = `SYNTHETIC_ORDINARY_REQUEST_${i}`
      // Pi's SDK retains the latest 20k tokens; exceeding ~80k chars forces a real manual compact.
      const prompt = runtime.engine === 'pi' && i === 1 ? content + ' pad'.repeat(22000) : content
      const before = requests().length
      // Inject only a scoped EngineRuntime, not mocked providers, fake receipts or a fabricated session.
      await (coordinator as any).startTurnForChat({ chatId: chat.id, provider: runtime.engine, content: prompt,
        model: runtime.model, connectionId: runtime.connectionId, engineRuntime: runtime, planMode: false, appendUserPrompt: true,
        attachments: [], restrictMemoryIds: [selected.id], onMemoryDeliveryAccepted: (ids: readonly string[]) => receipts.push([...ids]) })
      await until(() => !coordinator.activeTurns.has(chat.id))
      const rows = store.getMessages(chat.id)
      expect(rows.filter(r => r.kind === 'user_prompt')).toHaveLength(i + 1)
      expect(rows.filter(r => r.kind === 'result')).toHaveLength(i + 1)
      expect(rows.filter(r => r.kind === 'result').at(-1)).toMatchObject({ subtype: 'success', isError: false })
      const session = store.requireChat(chat.id).sessionToken
      expect(session).toBeTruthy()
      if (i) expect(session).toBe(token)
      token = session ?? null
      expect(receipts).toEqual([one, two, three].slice(0, i + 1).map(m => [m.id]))
      // A success fallback alone cannot prove the context receipt.
      const baseline = (coordinator as any).contextBaselines.get(chat.id)
      expect(baseline?.view.memories.map((m: { id: string; version: number }) => [m.id, m.version])).toEqual([[selected.id, selected.version]])
      const bodies = requests().slice(before).map(b => JSON.stringify(b))
      expect(bodies.some(body => body.includes(excluded.content))).toBe(false)
      if (i < 2) expect(bodies.some(body => body.includes(three.content))).toBe(false)
      const main = bodies.filter(text => text.includes(prompt) && text.includes('<memosync-context>'))
      expect(main.length).toBeGreaterThan(0)
      for (const body of main) {
        expect(body.split(selected.content).length - 1).toBe(1)
        if (!i) expect(body.includes(two.content)).toBe(false)
      }
      if (i === 1 && compactProven) {
        const catalog = await coordinator.readCommandCatalog(chat.id, true)
        expect(catalog.compact.status).toBe('available')
        let settled = false
        await coordinator.executeCommand({ type: 'chat.executeCommand', chatId: chat.id, runtimeKey: catalog.runtimeKey!, expectedRevision: catalog.revision, commandId: 'native:compact' }, undefined, { onOperationSettled: () => { settled = true } })
        await until(() => settled)
        expect(coordinator.getCommandCatalog(chat.id).operation).toMatchObject({ status: 'completed', contextRestored: true, delivery: 'native-accepted' })
        expect((coordinator as any).contextBaselines.get(chat.id)?.view.memories.map((m: { id: string }) => m.id)).toEqual([two.id])
        expect(store.getMessages(chat.id).filter(r => r.kind === 'user_prompt')).toHaveLength(2)
      }
      if (i === 2 && compactProven) {
        // The restored inline upsert carries memory two, never one or excluded.
        const wire = main.map(body => body.replaceAll('\\"', '"'))
        expect(wire.every(body => body.includes(upsert(two.content)))).toBe(true)
        expect(wire.some(body => body.includes(upsert(one.content)))).toBe(false)
      }
    }
  } finally { await coordinator.shutdownRuntime(); memory.close() }
}
