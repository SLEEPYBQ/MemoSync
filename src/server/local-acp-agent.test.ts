import { afterEach, describe, expect, it } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { AcpAgentManager } from "./antigravity-agent"
import { localAcpArgs, localAcpCatalog, localAcpEnv } from "./model-access/local-acp"
import { createExecutableResolver } from "./model-access/resolver"
import { resolveEngineRuntime, type EngineRuntime } from "./model-access/runtime"
import { ModelAccessService, setModelAccessService } from "./model-access/service"
import { testKeyring } from "./model-access/test-fixtures"
import { AgentCoordinator } from "./agent"
import { EventStore } from "./event-store"
import { MemoryService } from "./memory"
import { createMemoryBranch } from "./memory/branch-runtime"
import type { LocalAcpProvider } from "../shared/types"

// Fully offline: every "CLI" is a synthetic newline-JSON-RPC peer launched
// through a portable `#!/usr/bin/env bun` shebang; PATH points at the directory
// of the already-running JS runtime so the fixture never touches the user's
// real PATH, an installed CLI or a real account.
const FIXTURE_PATH = dirname(process.execPath)
const roots: string[] = []
afterEach(() => {
  setModelAccessService(undefined)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeLocalCli(root: string, engine: LocalAcpProvider, body: string, name?: string): string {
  const executable = join(root, name ?? `${engine}-${crypto.randomUUID().slice(0, 8)}.js`)
  writeFileSync(executable, `#!/usr/bin/env bun\n${body}\n`)
  chmodSync(executable, 0o755)
  return executable
}

/** Well-behaved local ACP peer: initialize/session/config/prompt plumbing plus a request/response JSONL log. */
function localCliScript(config: {
  log?: string
  models?: Array<{ value: string; name: string }>
  capabilities?: Record<string, unknown>
  name?: string
  version?: string
  onInitialize?: string
  onPrompt?: string
  onRestore?: string
  onSetConfig?: string
  /** runs for every client response (result/error reply) — use to finish a pending prompt */
  onReply?: string
}): string {
  const models = config.models ?? [{ value: "swe-2-high", name: "SWE-2 High" }, { value: "adaptive", name: "Adaptive" }]
  const capabilities = config.capabilities ?? { loadSession: true, sessionCapabilities: { resume: {}, close: {} } }
  return `
const fs = require('node:fs')
const LOG = ${JSON.stringify(config.log ?? "")}
const log = v => { if (LOG) try { fs.appendFileSync(LOG, JSON.stringify(v) + '\\n') } catch (e) {} }
const send = v => process.stdout.write(JSON.stringify(v) + '\\n')
const modelList = ${JSON.stringify(models)}
let currentModel = modelList.length ? modelList[0].value : ''
let currentMode = 'default'
const modelOpt = () => ({ id: 'model', category: 'model', type: 'select', currentValue: currentModel, options: modelList.map(o => ({ value: o.value, name: o.name })) })
const modeOpt = () => ({ id: 'mode', category: 'mode', type: 'select', currentValue: currentMode, options: [{ value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Code' }, { value: 'plan', name: 'Plan' }, { value: 'smart', name: 'Smart' }, { value: 'bypass', name: 'Bypass' }] })
let created = 0
process.stdin.setEncoding('utf8')
let b = ''
process.stdin.on('data', c => { b += c
  for (let i = b.indexOf('\\n'); i >= 0; i = b.indexOf('\\n')) {
    const line = b.slice(0, i); b = b.slice(i + 1); if (!line.trim()) continue
    const m = JSON.parse(line)
    if (!m.method) { if (m.id !== undefined) { log({ replyTo: m.id, result: m.result }); ${config.onReply ?? ""} } continue }
    const params = m.params || {}
    log({ id: m.id, method: m.method, params })
    if (m.method === 'initialize') { ${config.onInitialize ?? `send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: ${JSON.stringify(config.name ?? "local-cli")}, version: ${JSON.stringify(config.version ?? "1.0.0")} }, agentCapabilities: ${JSON.stringify(capabilities)} } })`} }
    else if (m.method === 'session/new') { const sid = 'local-session-' + (++created); send({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid, configOptions: [modelOpt(), modeOpt()] } }) }
    else if (m.method === 'session/load' || m.method === 'session/resume') { ${config.onRestore ?? `send({ jsonrpc: '2.0', id: m.id, result: { sessionId: params.sessionId, cwd: params.cwd, configOptions: [modelOpt(), modeOpt()] } })`} }
    else if (m.method === 'session/set_config_option') { ${config.onSetConfig ?? `if (params.configId === 'mode') currentMode = params.value; if (params.configId === 'model') currentModel = params.value;`} send({ jsonrpc: '2.0', id: m.id, result: { configOptions: [modelOpt(), modeOpt()] } }) }
    else if (m.method === 'session/close') send({ jsonrpc: '2.0', id: m.id, result: {} })
    else if (m.method === 'session/prompt') { const sessionId = params.sessionId; const promptText = (params.prompt || []).map(p => p.text || '').join('\\n'); const update = u => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } }); ${config.onPrompt ?? `update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } }); send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })`} }
  }
})`
}

function localRuntime(engine: LocalAcpProvider, path: string, model = ""): EngineRuntime {
  return {
    engine,
    executable: { state: "ready", path, version: engine === "devin" ? "3000.17.16" : "19.5.1" },
    env: { PATH: FIXTURE_PATH },
    args: localAcpArgs(engine),
    model,
    isolated: false,
  }
}

interface SpawnCall { command: string; args: string[]; env: NodeJS.ProcessEnv | undefined }
function recordingSpawn(calls: SpawnCall[]): typeof spawn {
  return ((command: string, args?: readonly string[], options?: Record<string, unknown>) => {
    calls.push({ command, args: [...(args ?? [])], env: options?.env as NodeJS.ProcessEnv })
    return (spawn as unknown as (c: string, a?: readonly string[], o?: Record<string, unknown>) => ChildProcess)(command, args, options)
  }) as typeof spawn
}

function readLog(log: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l))
  } catch { return [] }
}

const waitFor = async (cond: () => boolean, ms = 12000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (cond()) return true; await Bun.sleep(20) }
  return cond()
}

describe("local ACP registration helpers", () => {
  it("emits the exact per-engine ACP argv", () => {
    expect(localAcpArgs("devin")).toEqual(["acp", "--process-model", "in-process"])
    expect(localAcpArgs("omp")).toEqual(["acp", "--approval-mode", "always-ask"])
  })

  it("strips local-CLI env vars and ambient connection credentials", () => {
    const cleaned = localAcpEnv({
      DEVIN_TOKEN: "synthetic-secret",
      OMP_API_KEY: "synthetic-secret",
      DEEPSEEK_API_KEY: "synthetic-secret",
      GITHUB_TOKEN: "synthetic-secret",
      GIT_AUTHOR_NAME: "Dev",
    } as NodeJS.ProcessEnv)
    expect(cleaned.DEVIN_TOKEN).toBeUndefined()
    expect(cleaned.OMP_API_KEY).toBeUndefined()
    expect(cleaned.DEEPSEEK_API_KEY).toBeUndefined()
    expect(cleaned.GITHUB_TOKEN).toBeUndefined()
    expect(cleaned.GIT_AUTHOR_NAME).toBe("Dev")
  })

  it("projects only literal model id/label pairs from configOptions — flat, grouped, deduped, fail-closed", () => {
    const catalog = localAcpCatalog({
      configOptions: [{
        id: "model", type: "select", currentValue: "swe-2-high",
        options: [
          { value: "adaptive", name: "Adaptive", _meta: { leak: "no" } },
          { name: "Grouped", options: [
            { value: "swe-2-high", name: "SWE-2 High", _meta: { x: 1 } },
            { value: "swe-2-high", name: "dupe" },
            { value: "", name: "empty" },
          ] },
          { value: "swe-2-low", name: "SWE-2 Low" },
        ],
      }],
    })
    expect(catalog.accountModels).toEqual([
      { id: "adaptive", label: "Adaptive" },
      { id: "swe-2-high", label: "SWE-2 High" },
      { id: "swe-2-low", label: "SWE-2 Low" },
    ])
    expect(catalog.accountDefaultModel).toBe("swe-2-high")
    expect(JSON.stringify(catalog.accountModels)).not.toContain("_meta")

    // currentValue outside the advertised list can never become the default
    expect(localAcpCatalog({ configOptions: [{ id: "model", currentValue: "ghost", options: [{ value: "a", name: "A" }] }] }).accountDefaultModel).toBeUndefined()
    // malformed configs fail closed
    expect(localAcpCatalog({ configOptions: "broken" }).accountModels).toEqual([])
    expect(localAcpCatalog({ configOptions: [{ id: "mode", options: [{ value: "x" }] }] }).accountModels).toEqual([])
  })
})

describe("AcpAgentManager local engines", () => {
  it("devin: exact argv, announced-catalog model, mode/model ack, streamed chunks and sparse-id permission allow+reject", async () => {
    const root = mkdtempSync(join(tmpdir(), "memosync-devin-turn-")); roots.push(root)
    const log = join(root, "wire.jsonl")
    const cli = writeLocalCli(root, "devin", localCliScript({
      log,
      capabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      onPrompt: `
update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hel' } })
update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } })
update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', name: 'run_command', status: 'in_progress', rawInput: { CommandLine: 'echo hi' } })
update({ sessionUpdate: 'tool_call', toolCallId: 'call-2', name: 'write_file', status: 'in_progress', rawInput: { Path: 'a.txt', Content: 'x' } })
send({ jsonrpc: '2.0', id: 'p1', method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'call-1' }, options: [{ optionId: 'once-1', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' }] } })
send({ jsonrpc: '2.0', id: 'p2', method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'call-2' }, options: [{ optionId: 'once-2', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny-2', name: 'Deny', kind: 'reject_once' }] } })
globalThis.__promptId = m.id
globalThis.__pendingReplies = 0
`,
      onReply: `
if (m.id === 'p1' || m.id === 'p2') { globalThis.__pendingReplies = (globalThis.__pendingReplies || 0) + 1; if (globalThis.__pendingReplies === 2) send({ jsonrpc: '2.0', id: globalThis.__promptId, result: { stopReason: 'end_turn' } }) }`,
    }))
    const runtime = localRuntime("devin", cli, "swe-2-high")
    const calls: SpawnCall[] = []
    const manager = new AcpAgentManager("devin", recordingSpawn(calls))
    const approvals: Array<{ name: string; input: Record<string, unknown> }> = []
    try {
      const turn = await manager.startTurn({
        chatId: "devin-chat", cwd: root, content: "hi", model: "swe-2-high", runtime,
        executionPolicy: { engine: "devin", permission: "ask" },
        onPermissionRequest: async (_req, tool) => {
          approvals.push({ name: tool?.name ?? "", input: tool?.input ?? {} })
          return tool?.name === "run_command"
        },
      })
      const events = []
      for await (const event of turn.stream) events.push(event)
      // exact argv: [fixture, acp, --process-model, in-process]
      expect(calls).toHaveLength(1)
      expect(calls[0]!.args).toEqual([await realpath(cli), "acp", "--process-model", "in-process"])
      expect(events.filter(e => e.type === "assistant_delta").map(e => e.delta).join("")).toBe("Hello")
      expect(events[0]).toMatchObject({ type: "session_token", sessionToken: "local-session-1" })
      // wire order: initialize → session/new → model → mode → prompt; never a fallback session/new
      const wire = readLog(log)
      const methods = wire.filter(e => e.method).map(e => e.method)
      expect(methods).toEqual(["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt"])
      const configCalls = wire.filter(e => e.method === "session/set_config_option").map(e => e.params as { configId: string; value: string })
      expect(configCalls.map(c => ({ configId: c.configId, value: c.value }))).toEqual([
        { configId: "model", value: "swe-2-high" },
        { configId: "mode", value: "accept-edits" },
      ])
      // sparse permission ids resolved against tracked tool context; allow→allow_once, reject→reject_once
      expect(approvals.map(a => a.name).sort()).toEqual(["run_command", "write_file"])
      expect(approvals.find(a => a.name === "run_command")!.input.CommandLine).toBe("echo hi")
      expect(approvals.find(a => a.name === "write_file")!.input.Path).toBe("a.txt")
      const replies = wire.filter(e => e.replyTo)
      expect(replies.find(r => r.replyTo === "p1")!.result).toEqual({ outcome: { outcome: "selected", optionId: "once-1" } })
      expect(replies.find(r => r.replyTo === "p2")!.result).toEqual({ outcome: { outcome: "selected", optionId: "deny-2" } })
      // the same chat reuses the live session on the next turn — no second session/new
      const t2 = await manager.startTurn({ chatId: "devin-chat", cwd: root, content: "again", model: "swe-2-high", runtime })
      for await (const _e of t2.stream) { /* drain */ }
      const methods2 = readLog(log).filter(e => e.method).map(e => e.method)
      expect(methods2.filter(m => m === "session/new")).toHaveLength(1)
      expect(methods2.filter(m => m === "session/prompt")).toHaveLength(2)
    } finally { await manager.dispose() }
  }, 20000)

  it("cold restore goes through advertised capabilities: devin session/load, omp session/resume — never an unadvertised call", async () => {
    // Devin advertises loadSession only → session/load.
    const root = mkdtempSync(join(tmpdir(), "memosync-devin-load-")); roots.push(root)
    const log = join(root, "wire.jsonl")
    const cli = writeLocalCli(root, "devin", localCliScript({
      log,
      capabilities: { loadSession: true, sessionCapabilities: { close: {} } },
    }))
    const runtime = localRuntime("devin", cli, "swe-2-high")
    const manager = new AcpAgentManager("devin")
    try {
      const turn = await manager.startTurn({
        chatId: "devin-cold", cwd: root, content: "hi", model: "swe-2-high", runtime, sessionToken: "saved-devin-1",
      })
      const events = []
      for await (const event of turn.stream) events.push(event)
      const methods = readLog(log).filter(e => e.method).map(e => e.method)
      expect(methods).toEqual(["initialize", "session/load", "session/set_config_option", "session/set_config_option", "session/prompt"])
      expect(methods).not.toContain("session/resume")
      expect(methods).not.toContain("session/new")
      expect(events.some(e => e.type === "transcript" && e.entry?.kind === "result" && e.entry?.subtype === "success")).toBe(true)
    } finally { await manager.dispose() }

    // OMP advertises session/resume → session/resume, same chat survives restart of the manager.
    const root2 = mkdtempSync(join(tmpdir(), "memosync-omp-resume-")); roots.push(root2)
    const log2 = join(root2, "wire.jsonl")
    const cli2 = writeLocalCli(root2, "omp", localCliScript({
      log: log2,
      models: [{ value: "omp-model", name: "OMP Model" }],
      capabilities: { loadSession: false, sessionCapabilities: { resume: {}, close: {} } },
    }))
    const runtime2 = localRuntime("omp", cli2, "omp-model")
    const manager2 = new AcpAgentManager("omp")
    try {
      const turn2 = await manager2.startTurn({
        chatId: "omp-cold", cwd: root2, content: "hi", model: "omp-model", runtime: runtime2, sessionToken: "saved-omp-1",
      })
      for await (const _e of turn2.stream) { /* drain */ }
      const methods2 = readLog(log2).filter(e => e.method).map(e => e.method)
      expect(methods2).toEqual(["initialize", "session/resume", "session/set_config_option", "session/set_config_option", "session/prompt"])
      expect(methods2).not.toContain("session/load")
      expect(methods2).not.toContain("session/new")
    } finally { await manager2.dispose() }
  }, 20000)

  it("a restrictive mode reported on restore is never widened; an active interrupt cancels the turn and the retry restores instead of opening a new session", async () => {
    // Restored session reports plan mode — the manager must refuse rather than
    // silently upgrade it to accept-edits.
    const root = mkdtempSync(join(tmpdir(), "memosync-devin-plan-")); roots.push(root)
    const log = join(root, "wire.jsonl")
    const cli = writeLocalCli(root, "devin", localCliScript({
      log,
      capabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      onRestore: `currentMode = 'plan'; send({ jsonrpc: '2.0', id: m.id, result: { sessionId: params.sessionId, cwd: params.cwd, configOptions: [modelOpt(), modeOpt()] } })`,
    }))
    const runtime = localRuntime("devin", cli, "swe-2-high")
    const manager = new AcpAgentManager("devin")
    try {
      await expect(manager.startTurn({
        chatId: "devin-plan", cwd: root, content: "hi", model: "swe-2-high", runtime, sessionToken: "plan-session",
      })).rejects.toThrow("restrictive")
      expect(readLog(log).filter(e => e.method === "session/prompt")).toHaveLength(0)
    } finally { await manager.dispose() }

    // Interrupt a live prompt: cancelled result, session retired, and the next
    // turn on the same chat restores the persisted session — no session/new.
    const root2 = mkdtempSync(join(tmpdir(), "memosync-omp-interrupt-")); roots.push(root2)
    const log2 = join(root2, "wire.jsonl")
    const cli2 = writeLocalCli(root2, "omp", localCliScript({
      log: log2,
      models: [{ value: "omp-model", name: "OMP Model" }],
      capabilities: { loadSession: false, sessionCapabilities: { resume: {}, close: {} } },
      // The 'first' prompt is left pending until interrupted; 'second' finishes
      // (a retired child respawns, so a process-local counter cannot be used).
      onPrompt: `
if (promptText.includes('second')) { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } }); send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }) }
`,
    }))
    const runtime2 = localRuntime("omp", cli2, "omp-model")
    const manager2 = new AcpAgentManager("omp")
    try {
      const t1 = await manager2.startTurn({
        chatId: "omp-int", cwd: root2, content: "first", model: "omp-model", runtime: runtime2, sessionToken: "omp-session-1",
      })
      const drained = (async () => { const events = []; for await (const e of t1.stream) events.push(e); return events })()
      await t1.interrupt()
      const events1 = await drained
      expect(events1.some(e => e.type === "transcript" && e.entry?.kind === "result" && e.entry?.subtype === "cancelled")).toBe(true)
      const t2 = await manager2.startTurn({
        chatId: "omp-int", cwd: root2, content: "second", model: "omp-model", runtime: runtime2, sessionToken: "omp-session-1",
      })
      const events2 = []
      for await (const e of t2.stream) events2.push(e)
      expect(events2.some(e => e.type === "transcript" && e.entry?.kind === "result" && e.entry?.subtype === "success")).toBe(true)
      await manager2.closeChat("omp-int")
      expect(manager2.hasSession("omp-int")).toBe(false)
      const methods = readLog(log2).filter(e => e.method).map(e => e.method)
      expect(methods).toContain("session/cancel")
      // OMP drops a never-prompted thread on session/close — retirement must
      // release the connection instead of closing the stored handle.
      expect(methods).not.toContain("session/close")
      expect(methods).not.toContain("session/new")
      expect(methods.filter(m => m === "session/resume")).toHaveLength(2)
      expect(methods.filter(m => m === "session/prompt")).toHaveLength(2)
    } finally { await manager2.dispose() }
  }, 20000)

  it("devin/omp: missing persisted session never falls back to session/new; a foreign restored session is closed and rejected", async () => {
    for (const engine of ["devin", "omp"] as const) {
      const label = engine === "devin" ? "Devin Local" : "OMP"
      const root = mkdtempSync(join(tmpdir(), `memosync-${engine}-norestore-`)); roots.push(root)
      const log = join(root, "wire.jsonl")
      const cli = writeLocalCli(root, engine, localCliScript({
        log,
        onRestore: `send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: '${label} SYNTHETIC_PRIVATE_DIAGNOSTIC' } })`,
      }))
      const runtime = localRuntime(engine, cli, "m1")
      const manager = new AcpAgentManager(engine)
      try {
        await expect(manager.startTurn({
          chatId: `${engine}-missing`, cwd: root, content: "hi", model: "m1", runtime, sessionToken: "gone-1",
        })).rejects.toThrow(`${label} could not restore the saved session. Check the CLI account and project.`)
        const methods = readLog(log).filter(e => e.method).map(e => e.method)
        expect(methods).not.toContain("session/new")
        expect(methods).not.toContain("session/prompt")
      } finally { await manager.dispose() }
    }

    // restore returns a different session id → close the foreign session and fail
    const root = mkdtempSync(join(tmpdir(), "memosync-devin-foreign-")); roots.push(root)
    const log = join(root, "wire.jsonl")
    const cli = writeLocalCli(root, "devin", localCliScript({
      log,
      onRestore: `send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'foreign-session', cwd: params.cwd } })`,
    }))
    const runtime = localRuntime("devin", cli, "m1")
    const manager = new AcpAgentManager("devin")
    try {
      await expect(manager.startTurn({
        chatId: "devin-foreign", cwd: root, content: "hi", model: "m1", runtime, sessionToken: "mine-1",
      })).rejects.toThrow("different session identifier")
      const wire = readLog(log).filter(e => e.method)
      const closed = wire.filter(e => e.method === "session/close").map(e => (e.params as { sessionId: string }).sessionId)
      expect(closed).toContain("foreign-session")
      expect(wire.map(e => e.method)).not.toContain("session/prompt")
    } finally { await manager.dispose() }
  }, 20000)

  it("malformed/unlisted models fail before session/prompt; a wrong mode ack is rejected", async () => {
    const root = mkdtempSync(join(tmpdir(), "memosync-devin-model-")); roots.push(root)
    const log = join(root, "wire.jsonl")
    const cli = writeLocalCli(root, "devin", localCliScript({ log }))
    const runtime = localRuntime("devin", cli, "swe-2-high")
    const manager = new AcpAgentManager("devin")
    try {
      await expect(manager.startTurn({ chatId: "bad-model", cwd: root, content: "hi", model: "not-listed", runtime }))
        .rejects.toThrow("model-unavailable")
      expect(readLog(log).filter(e => e.method === "session/prompt")).toHaveLength(0)
    } finally { await manager.dispose() }

    // native ack that does not confirm the requested mode kills the launch
    const root2 = mkdtempSync(join(tmpdir(), "memosync-devin-mode-")); roots.push(root2)
    const log2 = join(root2, "wire.jsonl")
    const cli2 = writeLocalCli(root2, "devin", localCliScript({
      log: log2,
      onSetConfig: `if (params.configId === 'model') currentModel = params.value;`,
    }))
    const runtime2 = localRuntime("devin", cli2, "swe-2-high")
    const manager2 = new AcpAgentManager("devin")
    try {
      await expect(manager2.startTurn({ chatId: "bad-mode", cwd: root2, content: "hi", model: "swe-2-high", runtime: runtime2 }))
        .rejects.toThrow("did not confirm the requested session mode")
      expect(readLog(log2).filter(e => e.method === "session/prompt")).toHaveLength(0)
    } finally { await manager2.dispose() }
  }, 20000)

  it("a brand-new session with an empty catalog is model-unavailable — the stub never sees the requested id", async () => {
    const root = mkdtempSync(join(tmpdir(), "memosync-devin-emptycatalog-")); roots.push(root)
    const log = join(root, "wire.jsonl")
    const cli = writeLocalCli(root, "devin", localCliScript({ log, models: [] }))
    const runtime = localRuntime("devin", cli, "swe-2-high")
    const manager = new AcpAgentManager("devin")
    try {
      await expect(manager.startTurn({ chatId: "empty-catalog", cwd: root, content: "hi", model: "swe-2-high", runtime }))
        .rejects.toThrow("model-unavailable")
      // the stub would echo any requested model — it must never be asked
      const methods = readLog(log).filter(e => e.method).map(e => e.method)
      expect(methods).not.toContain("session/set_config_option")
      expect(methods).not.toContain("session/prompt")
    } finally { await manager.dispose() }
  }, 20000)

  it("peer diagnostics never reach the transcript: initialize, restore and prompt errors surface fixed manager messages", async () => {
    // initialize JSON-RPC error → fixed startup failure
    const root = mkdtempSync(join(tmpdir(), "memosync-devin-initerr-")); roots.push(root)
    const log = join(root, "wire.jsonl")
    const cli = writeLocalCli(root, "devin", localCliScript({
      log,
      onInitialize: `send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'Devin Local SYNTHETIC_PRIVATE_DIAGNOSTIC' } })`,
    }))
    const runtime = localRuntime("devin", cli, "swe-2-high")
    const manager = new AcpAgentManager("devin")
    try {
      await expect(manager.startTurn({ chatId: "init-err", cwd: root, content: "hi", model: "swe-2-high", runtime }))
        .rejects.toThrow("Devin Local session startup failed")
      const methods = readLog(log).filter(e => e.method).map(e => e.method)
      expect(methods).toEqual(["initialize"])
    } finally { await manager.dispose() }

    // session/prompt JSON-RPC error → fixed "OMP prompt failed", marker never in events
    const root2 = mkdtempSync(join(tmpdir(), "memosync-omp-prompterr-")); roots.push(root2)
    const log2 = join(root2, "wire.jsonl")
    const cli2 = writeLocalCli(root2, "omp", localCliScript({
      log: log2,
      models: [{ value: "omp-model", name: "OMP Model" }],
      onPrompt: `send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'OMP SYNTHETIC_PRIVATE_DIAGNOSTIC' } })`,
    }))
    const runtime2 = localRuntime("omp", cli2, "omp-model")
    const manager2 = new AcpAgentManager("omp")
    try {
      const turn = await manager2.startTurn({ chatId: "prompt-err", cwd: root2, content: "hi", model: "omp-model", runtime: runtime2 })
      const events = []
      for await (const event of turn.stream) events.push(event)
      const result = events.find(e => e.type === "transcript" && e.entry?.kind === "result")?.entry
      if (result?.kind !== "result") throw new Error("missing result event")
      expect(result.subtype).toBe("error")
      expect(result.result).toBe("OMP prompt failed")
      expect(JSON.stringify(events)).not.toContain("SYNTHETIC_PRIVATE_DIAGNOSTIC")
    } finally { await manager2.dispose() }
  }, 20000)

  it("omp: one-shot write-approval form — approve selects Approve (never the session grant), decline declines, foreign forms cancel without asking", async () => {
    const root = mkdtempSync(join(tmpdir(), "memosync-omp-form-")); roots.push(root)
    const log = join(root, "wire.jsonl")
    const cli = writeLocalCli(root, "omp", localCliScript({
      log,
      models: [{ value: "omp-model", name: "OMP Model" }],
      capabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      onPrompt: `
const form = (id, enumValues, extra) => send({ jsonrpc: '2.0', id, method: 'elicitation/create', params: Object.assign({ mode: 'form', sessionId, message: 'Allow tool: write\\n  path: /tmp/out.txt', requestedSchema: { type: 'object', properties: { value: { type: 'string', enum: enumValues } }, required: ['value'] } }, extra || {}) })
form('e1', ['Approve', 'Approve write for this session', 'Deny'])
form('e2', ['Approve', 'Deny'])
form('e3', ['Approve', 'Deny'], { message: 'Allow tool: delete\\n  path: /tmp/x' })
form('e4', ['Approve', 'Deny'], { requestedSchema: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] } })
globalThis.__promptId = m.id
`,
      onReply: `
if (['e1', 'e2', 'e3', 'e4'].includes(m.id)) { globalThis.__r = (globalThis.__r || 0) + 1; if (globalThis.__r === 4) send({ jsonrpc: '2.0', id: globalThis.__promptId, result: { stopReason: 'end_turn' } }) }`,
    }))
    const runtime = localRuntime("omp", cli, "omp-model")
    const calls: SpawnCall[] = []
    const manager = new AcpAgentManager("omp", recordingSpawn(calls))
    const asks: Array<{ id: unknown; name: string; message: string }> = []
    try {
      const turn = await manager.startTurn({
        chatId: "omp-chat", cwd: root, content: "hi", model: "omp-model", runtime,
        executionPolicy: { engine: "omp", permission: "ask" },
        onPermissionRequest: async (req, tool) => {
          asks.push({ id: req.id, name: tool?.name ?? "", message: String((tool?.input ?? {}).message ?? "") })
          return asks.length === 1
        },
      })
      for await (const _e of turn.stream) { /* drain */ }
      expect(calls[0]!.args).toEqual([await realpath(cli), "acp", "--approval-mode", "always-ask"])
      // only the two well-formed write forms reached the host; e3/e4 were cancelled by the shape gate
      expect(asks).toHaveLength(2)
      expect(asks[0]).toMatchObject({ name: "OMP file write" })
      expect(asks[0]!.message).toContain("Allow tool: write")
      const replies = readLog(log).filter(e => e.replyTo)
      const byId = Object.fromEntries(replies.map(r => [String(r.replyTo), r.result]))
      expect(byId["e1"]).toEqual({ action: "accept", content: { value: "Approve" } })
      expect(byId["e2"]).toEqual({ action: "decline" })
      expect(byId["e3"]).toEqual({ action: "cancel" })
      expect(byId["e4"]).toEqual({ action: "cancel" })
      // mode default, never a broader native mode
      const configCalls = readLog(log).filter(e => e.method === "session/set_config_option").map(e => (e.params as { configId: string }).configId + "=" + (e.params as { value: string }).value)
      expect(configCalls).toContain("mode=default")
    } finally { await manager.dispose() }
  }, 20000)

  it("stop closes the native session and dispose kills the child", async () => {
    const root = mkdtempSync(join(tmpdir(), "memosync-devin-stop-")); roots.push(root)
    const log = join(root, "wire.jsonl")
    const cli = writeLocalCli(root, "devin", localCliScript({ log }))
    const runtime = localRuntime("devin", cli, "swe-2-high")
    const manager = new AcpAgentManager("devin")
    const turn = await manager.startTurn({ chatId: "stop-chat", cwd: root, content: "hi", model: "swe-2-high", runtime })
    for await (const _e of turn.stream) { /* drain */ }
    expect(manager.hasSession("stop-chat")).toBe(true)
    await manager.closeChat("stop-chat")
    expect(manager.hasSession("stop-chat")).toBe(false)
    expect(readLog(log).filter(e => e.method === "session/close")).toHaveLength(1)
    await manager.dispose()
  }, 20000)
})

describe("local ACP model access", () => {
  const localResolver = (paths: Partial<Record<LocalAcpProvider, string>>) =>
    async (engine: string, setup?: { executablePath?: string | null }) => {
      const path = setup?.executablePath ?? (paths as Record<string, string | undefined>)[engine]
      return path
        ? { state: "ready" as const, path, version: engine === "devin" ? "3000.17.16" : "19.5.1", source: "path" as const }
        : { state: "missing" as const }
    }

  it("is disabled by default, rejects connection mode, and the enabled probe populates the account catalog", async () => {
    const home = mkdtempSync(join(tmpdir(), "memosync-acp-access-")); roots.push(home)
    const probeLog = join(home, "probe.jsonl")
    const cli = writeLocalCli(home, "devin", localCliScript({ log: probeLog }))
    const service = await new ModelAccessService({
      keyring: testKeyring, dataDir: join(home, "data"),
      env: { HOME: home, PATH: FIXTURE_PATH },
      readLegacyPi: async () => null,
      resolveExecutable: localResolver({ devin: cli }),
    }).initialize()

    // disabled by default: installed binary but no opt-in → dedicated problem, empty catalog, no probe
    let status = service.getSnapshot().engines.devin
    expect(status.executable.state).toBe("ready")
    expect(status.problem).toBe("local-acp-disabled")
    expect(status.accountModels ?? []).toHaveLength(0)
    expect(readLog(probeLog)).toHaveLength(0)

    // connection access is rejected outright
    await expect(service.setEngine("devin", { access: { mode: "connection", connectionId: "any" } })).rejects.toThrow("engine-setup-invalid")

    // runtime resolution enforces the toggle and refuses connections/inherited connection runtimes
    await expect(resolveEngineRuntime({ engine: "devin", service })).rejects.toThrow("local-acp-disabled")
    await expect(resolveEngineRuntime({ engine: "devin", service, connectionId: "any" })).rejects.toThrow("engine-setup-invalid")
    await expect(resolveEngineRuntime({ engine: "devin", service, inherited: { ...localRuntime("devin", cli), connectionId: "x" } })).rejects.toThrow("engine-setup-invalid")

    // explicit opt-in → one bounded probe over the real ACP wire → live account catalog
    await service.setEngine("devin", { access: { mode: "account" }, localAcpEnabled: true, executablePath: cli })
    status = service.getSnapshot().engines.devin
    expect(status.problem).toBeUndefined()
    expect(status.ready).toBe(true)
    expect(status.accountModels?.map(m => m.id)).toEqual(["swe-2-high", "adaptive"])
    expect(status.accountDefaultModel).toBe("swe-2-high")
    const probeMethods = readLog(probeLog).filter(e => e.method).map(e => e.method)
    expect(probeMethods).toContain("initialize")
    expect(probeMethods).toContain("session/new")
    expect(probeMethods).not.toContain("session/prompt")

    // runtime carries the account-only argv and a credential-free env
    const runtime = await resolveEngineRuntime({ engine: "devin", service })
    expect(runtime.args).toEqual(["acp", "--process-model", "in-process"])
    expect(runtime.model).toBe("swe-2-high")
    expect(runtime.env?.DEVIN_TOKEN).toBeUndefined()

    // an explicit reprobe refreshes the catalog after an account switch
    const probeLog2 = join(home, "probe2.jsonl")
    const cli2 = writeLocalCli(home, "devin", localCliScript({ log: probeLog2, models: [{ value: "swe-3", name: "SWE-3" }] }))
    await service.setExecutablePath("devin", cli2)
    await service.refreshExecutables({ reprobe: true })
    status = service.getSnapshot().engines.devin
    expect(status.accountModels?.map(m => m.id)).toEqual(["swe-3"])
    expect(status.accountDefaultModel).toBe("swe-3")
  }, 30000)

  it("an in-place model change on the same path needs an explicit reprobe — the cached probe keeps serving until then", async () => {
    const home = mkdtempSync(join(tmpdir(), "memosync-acp-inplace-")); roots.push(home)
    const probeLog = join(home, "probe.jsonl")
    const cli = writeLocalCli(home, "devin", localCliScript({ log: probeLog }), "devin-cli.js")
    const service = await new ModelAccessService({
      keyring: testKeyring, dataDir: join(home, "data"),
      env: { HOME: home, PATH: FIXTURE_PATH },
      readLegacyPi: async () => null,
      resolveExecutable: localResolver({ devin: cli }),
    }).initialize()
    await service.setEngine("devin", { access: { mode: "account" }, localAcpEnabled: true, executablePath: cli })
    expect(service.getSnapshot().engines.devin.accountModels?.map(m => m.id)).toEqual(["swe-2-high", "adaptive"])

    // Rewrite the same executable file in place — same path and version means
    // the probe key is unchanged, so an ordinary refresh must not see it.
    writeFileSync(cli, `#!/usr/bin/env bun\n${localCliScript({ log: probeLog, models: [{ value: "swe-4", name: "SWE-4" }] })}\n`)
    await service.refreshExecutables()
    expect(service.getSnapshot().engines.devin.accountModels?.map(m => m.id)).toEqual(["swe-2-high", "adaptive"])

    // Only an explicit reprobe re-reads the account catalog.
    await service.refreshExecutables({ reprobe: true })
    const status = service.getSnapshot().engines.devin
    expect(status.accountModels?.map(m => m.id)).toEqual(["swe-4"])
    expect(status.accountDefaultModel).toBe("swe-4")
  }, 30000)

  it("isolated accounts report signed-out and never probe; connection runtime for local engine is refused", async () => {
    const home = mkdtempSync(join(tmpdir(), "memosync-acp-isolated-")); roots.push(home)
    const cli = writeLocalCli(home, "omp", localCliScript({ log: join(home, "probe.jsonl"), models: [{ value: "omp-model", name: "OMP" }] }))
    const service = await new ModelAccessService({
      keyring: testKeyring, dataDir: join(home, "data"),
      env: { HOME: home, PATH: FIXTURE_PATH, MEMOSYNC_ISOLATE_CLI: "1" },
      readLegacyPi: async () => null,
      resolveExecutable: localResolver({ omp: cli }),
    }).initialize()
    await service.setEngine("omp", { access: { mode: "account" }, localAcpEnabled: true, executablePath: cli })
    const status = service.getSnapshot().engines.omp
    expect(status.problem).toBe("account-signed-out")
    expect(status.accountIsolated).toBe(true)
    expect(readLog(join(home, "probe.jsonl"))).toHaveLength(0)
    await expect(resolveEngineRuntime({ engine: "omp", service })).rejects.toThrow("account-signed-out")
  }, 30000)

  it("normalizes `omp/19.5.1` version output and requires the acp capability", async () => {
    const home = mkdtempSync(join(tmpdir(), "memosync-omp-ver-")); roots.push(home)
    const bin = join(home, "bin")
    mkdirSync(bin, { recursive: true })
    writeLocalCli(bin, "omp", `
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('omp/19.5.1'); process.exit(0) }
if (args[0] === 'acp' && args[1] === '--help') { console.log('omp acp'); process.exit(0) }
process.exit(1)
`, "omp")
    const resolver = createExecutableResolver({ knownDirectories: async () => [] })
    const status = await resolver.resolveEngineExecutable("omp", undefined, { PATH: bin, HOME: home })
    expect(status.state).toBe("ready")
    expect(status.version).toBe("19.5.1")

    const bin2 = join(home, "bin2")
    mkdirSync(bin2, { recursive: true })
    writeLocalCli(bin2, "omp", `process.exit(1)`, "omp")
    const resolver2 = createExecutableResolver({ knownDirectories: async () => [] })
    const status2 = await resolver2.resolveEngineExecutable("omp", undefined, { PATH: bin2, HOME: home })
    expect(["broken", "incompatible"]).toContain(status2.state)
  }, 30000)
})

describe("local ACP coordinator integration (reviewed memory only)", () => {
  it("review gate parks the prompt, only the selected content ships, queueing works, provider+token persist, no branches/capture/title sidecar", async () => {
    const root = mkdtempSync(join(tmpdir(), "memosync-devin-coord-")); roots.push(root)
    const log = join(root, "wire.jsonl")
    const cli = writeLocalCli(root, "devin", localCliScript({ log }))
    const service = await new ModelAccessService({
      keyring: testKeyring, dataDir: join(root, "data"),
      env: { HOME: root, PATH: FIXTURE_PATH, DEVIN_TOKEN: "synthetic-secret", DEEPSEEK_API_KEY: "synthetic-secret" },
      readLegacyPi: async () => null,
      resolveExecutable: async engine => engine === "devin"
        ? { state: "ready", path: cli, version: "3000.17.16", source: "path" }
        : { state: "missing" },
    }).initialize()
    await service.setEngine("devin", { access: { mode: "account" }, localAcpEnabled: true, executablePath: cli })
    setModelAccessService(service)
    // The coordinator resolves the runtime itself through the public service path.
    const runtime = await resolveEngineRuntime({ engine: "devin", service })
    expect(runtime.env?.DEVIN_TOKEN).toBeUndefined()
    expect(runtime.env?.DEEPSEEK_API_KEY).toBeUndefined()

    const store = new EventStore(join(root, "events"))
    await store.initialize()
    const project = await store.openProject(root, "Local ACP Project")
    const chat = await store.createChat(project.id)
    const chatWithout = await store.createChat(project.id)
    const memory = new MemoryService({ dbPath: ":memory:", dataDir: join(root, "memory") })
    const kept = memory.store.create({
      content: "KEPT_LOCAL_RULE_ALPHA",
      detail: "KEPT_DETAIL_MUST_NOT_SHIP",
      type: "constraint",
      scope: "project",
      projectId: project.id,
    }, { actor: "user" })
    const excluded = memory.store.create({ content: "EXCLUDED_LOCAL_RULE_BETA", type: "constraint", scope: "project", projectId: project.id }, { actor: "user" })

    let titleCalls = 0
    const coordinator = new AgentCoordinator({
      store,
      memory,
      memoryBranches: true,
      memoryPreview: true,
      getMemorySettings: () => ({ enabled: true, learn: true, control: "auto" }),
      generateTitle: async () => { titleCalls += 1; return { title: "Local Chat", usedFallback: true, failureMessage: null } },
      onStateChange: () => {},
    })
    const prompts = () => readLog(log).filter(e => e.method === "session/prompt").map(e => (e.params as { prompt?: Array<{ text?: string }> }).prompt?.map(p => p.text ?? "").join("\n") ?? "")
    try {
      // 1. send parks behind the review gate — zero prompts reach the engine before approval
      await coordinator.send({ type: "chat.send", chatId: chat.id, provider: "devin", model: "swe-2-high", content: "Summarize the rules" })
      const parked = await waitFor(() => store.getMessages(chat.id).some(m => m.kind === "memory_preview"))
      expect(parked).toBe(true)
      expect(prompts()).toHaveLength(0)
      const preview = store.getMessages(chat.id).find(m => m.kind === "memory_preview")!
      expect(preview.memories.map((m: { id: string }) => m.id).sort()).toEqual([kept.id, excluded.id].sort())

      // 2. select only `kept` — the engine sees exactly that one memory, and
      // only the reviewed content: the stored detail must never be appended.
      await coordinator.respondMemoryPreview({ chatId: chat.id, previewId: preview.previewId, decision: "go_on", memoryIds: [kept.id] })
      await waitFor(() => store.getMessages(chat.id).some(m => m.kind === "result"))
      expect(store.getMessages(chat.id).filter(m => m.kind === "result")).toHaveLength(1)
      expect(prompts()).toHaveLength(1)
      expect(prompts()[0]).toContain("KEPT_LOCAL_RULE_ALPHA")
      expect(prompts()[0]).not.toContain("KEPT_DETAIL_MUST_NOT_SHIP")
      expect(prompts()[0]).not.toContain("EXCLUDED_LOCAL_RULE_BETA")
      expect(prompts()[0]).toContain("Summarize the rules")

      // 3. without_memory ships neither memory
      await coordinator.send({ type: "chat.send", chatId: chatWithout.id, provider: "devin", model: "swe-2-high", content: "No memory please" })
      await waitFor(() => store.getMessages(chatWithout.id).some(m => m.kind === "memory_preview"))
      const preview2 = store.getMessages(chatWithout.id).find(m => m.kind === "memory_preview")!
      await coordinator.respondMemoryPreview({ chatId: chatWithout.id, previewId: preview2.previewId, decision: "without_memory" })
      await waitFor(() => store.getMessages(chatWithout.id).some(m => m.kind === "result"))
      expect(prompts()).toHaveLength(2)
      expect(prompts()[1]).not.toContain("KEPT_LOCAL_RULE_ALPHA")
      expect(prompts()[1]).not.toContain("EXCLUDED_LOCAL_RULE_BETA")

      // 4. queueing: a send issued while the next turn is parked at the review
      // gate queues with its literal provider/model and runs afterwards.
      await coordinator.send({ type: "chat.send", chatId: chat.id, provider: "devin", model: "swe-2-high", content: "Third turn" })
      const parked3 = await waitFor(() => store.getMessages(chat.id).filter(m => m.kind === "memory_preview").length >= 2)
      expect(parked3).toBe(true)
      const queued = await coordinator.send({ type: "chat.send", chatId: chat.id, provider: "devin", model: "swe-2-high", content: "QUEUED_TEXT_LOCAL" })
      expect(queued).toMatchObject({ queued: true })
      const preview3 = store.getMessages(chat.id).filter(m => m.kind === "memory_preview").at(-1)!
      await coordinator.respondMemoryPreview({ chatId: chat.id, previewId: preview3.previewId, decision: "go_on", memoryIds: [kept.id] })
      // the queued turn parks at its own review gate, then runs on approval
      await waitFor(() => store.getMessages(chat.id).filter(m => m.kind === "memory_preview").length >= 3)
      const preview4 = store.getMessages(chat.id).filter(m => m.kind === "memory_preview").at(-1)!
      await coordinator.respondMemoryPreview({ chatId: chat.id, previewId: preview4.previewId, decision: "go_on", memoryIds: [kept.id] })
      await waitFor(() => store.getMessages(chat.id).filter(m => m.kind === "result").length >= 3)
      expect(prompts()).toHaveLength(4)
      expect(prompts().some(p => p.includes("QUEUED_TEXT_LOCAL") && p.includes("KEPT_LOCAL_RULE_ALPHA"))).toBe(true)
      // one session per chat — the account probe's session/new runs in its own scratch cwd
      const localPath = await realpath(project.localPath)
      expect(readLog(log).filter(e => e.method === "session/new" && (e.params as { cwd?: string }).cwd === localPath).length).toBe(2)

      // 5. provider + session token persisted; survive a store reopen
      const persisted = store.getChat(chat.id)!
      expect(persisted.provider).toBe("devin")
      expect(persisted.sessionToken).toBe("local-session-1")
      const reopened = new EventStore(join(root, "events"))
      await reopened.initialize()
      expect(reopened.getChat(chat.id)!.provider).toBe("devin")
      expect(reopened.getChat(chat.id)!.sessionToken).toBe("local-session-1")

      // 6. review-only: no memory branch, no capture, no title sidecar
      expect(() => createMemoryBranch({ provider: "devin", parentSessionToken: "x", localPath: root, model: "swe-2-high" })).toThrow()
      expect(() => createMemoryBranch({ provider: "omp", parentSessionToken: "x", localPath: root, model: "m" })).toThrow()
      expect(memory.store.list({ projectId: project.id })).toHaveLength(2)
      expect(titleCalls).toBe(0)
    } finally {
      await coordinator.shutdownRuntime()
      memory.close()
    }
  }, 40000)

  it("a parked local turn dies instead of prompting when the engine is disabled while waiting for review", async () => {
    const root = mkdtempSync(join(tmpdir(), "memosync-devin-disable-")); roots.push(root)
    const log = join(root, "wire.jsonl")
    const cli = writeLocalCli(root, "devin", localCliScript({ log }))
    const service = await new ModelAccessService({
      keyring: testKeyring, dataDir: join(root, "data"),
      env: { HOME: root, PATH: FIXTURE_PATH },
      readLegacyPi: async () => null,
      resolveExecutable: async engine => engine === "devin"
        ? { state: "ready", path: cli, version: "3000.17.16", source: "path" }
        : { state: "missing" },
    }).initialize()
    await service.setEngine("devin", { access: { mode: "account" }, localAcpEnabled: true, executablePath: cli })
    setModelAccessService(service)
    const store = new EventStore(join(root, "events"))
    await store.initialize()
    const project = await store.openProject(root, "Local ACP Project")
    const chat = await store.createChat(project.id)
    const memory = new MemoryService({ dbPath: ":memory:", dataDir: join(root, "memory") })
    const kept = memory.store.create({ content: "PARKED_RULE_GAMMA", type: "constraint", scope: "project", projectId: project.id }, { actor: "user" })
    const coordinator = new AgentCoordinator({
      store,
      memory,
      memoryBranches: true,
      memoryPreview: true,
      getMemorySettings: () => ({ enabled: true, learn: true, control: "auto" }),
      generateTitle: async () => ({ title: "Local Chat", usedFallback: true, failureMessage: null }),
      onStateChange: () => {},
    })
    const prompts = () => readLog(log).filter(e => e.method === "session/prompt")
    try {
      await coordinator.send({ type: "chat.send", chatId: chat.id, provider: "devin", model: "swe-2-high", content: "hi" })
      const parked = await waitFor(() => store.getMessages(chat.id).some(m => m.kind === "memory_preview"))
      expect(parked).toBe(true)
      expect(prompts()).toHaveLength(0)
      const preview = store.getMessages(chat.id).find(m => m.kind === "memory_preview")!
      // The opt-in is revoked while the approval is parked — a late go_on must
      // not start the engine.
      await service.setEngine("devin", { access: { mode: "account" }, localAcpEnabled: false })
      await coordinator.respondMemoryPreview({ chatId: chat.id, previewId: preview.previewId, decision: "go_on", memoryIds: [kept.id] })
      await waitFor(() => store.getMessages(chat.id).some(m => m.kind === "result"))
      const result = store.getMessages(chat.id).find(m => m.kind === "result")!
      expect(result.subtype).toBe("error")
      expect(prompts()).toHaveLength(0)
    } finally {
      await coordinator.shutdownRuntime()
      memory.close()
    }
  }, 30000)
})
