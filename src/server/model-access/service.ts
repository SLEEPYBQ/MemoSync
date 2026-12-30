import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { probeOpencodeAccount, type OpencodeAccountResult } from "./opencode-account"
import { probeAntigravityAccount, type AntigravityAccountResult } from "./antigravity-account"
import { probeLocalAcpAccount, type LocalAcpAccountResult } from "./local-acp"
import { createHash, randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { getDataDir, getLlmProviderFilePath } from "../../shared/branding"
import { connectionSupport, compatibleEndpointForEngine, ENGINE_PROTOCOLS, memoryAnalysisTarget, type ApiConnection, type ApiConnectionInput, type EngineId, type EngineSetup, type EngineStatus, type ModelAccessSnapshot } from "../../shared/model-access"
import type { LlmProviderSnapshot } from "../../shared/types"
import { AGENT_PROVIDERS, isLocalAcpProvider } from "../../shared/types"
import { readLlmProviderSnapshot } from "../llm-provider"
import { refreshExecutables as invalidateExecutableProbes, resolveEngineExecutable } from "./executables"
import { cleanConnectionEnv, executableEnvironment, legacyConnections, legacyEngineSetup, LEGACY_PI_ID, type RuntimeEnv } from "./legacy"
import { CONNECTION_PRESETS } from "./presets"
import { KeyringUnavailable, type Keyring } from "./keyring"
import { atomicJson, ModelCredentialStore, readJson, type CredentialStore, type ModelAccessData } from "./storage"
import { testEndpoint } from "./test-connection"
import type { EngineModelReader, EngineModels } from "./engine-models"
import { runUpgradePlan, upgradePlan, type UpgradePlan, type UpgradeRunner } from "./upgrade"

export function connectionNeedsKey(connection: Pick<ApiConnection, "presetId" | "endpoints">) {
  return !CONNECTION_PRESETS.find(p => p.id === connection.presetId)?.noKey && !connection.endpoints.every(e => {
    try { return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(e.baseUrl).hostname) } catch { return false }
  })
}

function accountSignedIn(engine: EngineId, env: RuntimeEnv) {
  const home = env.HOME || homedir()
  if (engine === "pi") return false
  // Read only the CLI's sign-in metadata. Never probe Keychain or prompt for access.
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude")
  // A custom CLAUDE_CONFIG_DIR moves .claude.json along with the credentials.
  const paths = engine === "codex" ? [join(env.CODEX_HOME || join(home, ".codex"), "auth.json")]
    : [join(claudeDir, ".credentials.json"), env.CLAUDE_CONFIG_DIR ? join(claudeDir, ".claude.json") : join(home, ".claude.json")]
  return paths.some(path => {
    if (!existsSync(path)) return false
    try {
      const value = readJson<Record<string, unknown>>(path, {})
      return engine === "codex" ? Boolean(value.tokens || value.OPENAI_API_KEY) : Boolean(value.claudeAiOauth || value.oauthAccount)
    } catch { return false }
  })
}

type AccountEngine = "claude" | "codex"
type EngineModelCache = Partial<Record<AccountEngine, { scope: string; value: EngineModels }>>
const accountEngines = ["claude", "codex"] as const
const ENGINE_MODEL_CACHE_VERSION = 2

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function sameMemoryAnalysisTarget(a: NonNullable<EngineSetup["memoryAnalysis"]>, b: NonNullable<EngineSetup["memoryAnalysis"]>) {
  return a.connectionId === b.connectionId && a.model === b.model && a.protocol === b.protocol && a.baseUrl === b.baseUrl
}
function modelString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 1000 && !/[\r\n\x00]/.test(value)
}
function modelStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 100 && value.every(modelString)
}
/** Cache input is untrusted. Restore only the fields emitted by engine discovery. */
function validatedEngineModels(value: unknown): EngineModels | undefined {
  if (!record(value) || !Array.isArray(value.models) || !value.models.length || value.models.length > 5000) return
  const models: EngineModels["models"] = []
  for (const model of value.models) {
    if (!record(model) || !modelString(model.id) || !modelString(model.label) || typeof model.supportsEffort !== "boolean") return
    if (model.resolvedModel !== undefined && !modelString(model.resolvedModel)) return
    if (model.aliases !== undefined && !modelStrings(model.aliases)) return
    if (model.reasoningEfforts !== undefined && !modelStrings(model.reasoningEfforts)) return
    if (model.defaultReasoningEffort !== undefined && !modelString(model.defaultReasoningEffort)) return
    models.push({
      id: model.id, label: model.label, supportsEffort: model.supportsEffort,
      ...(model.resolvedModel !== undefined ? { resolvedModel: model.resolvedModel as string } : {}),
      ...(model.aliases !== undefined ? { aliases: [...model.aliases as string[]] } : {}),
      ...(model.reasoningEfforts !== undefined ? { reasoningEfforts: [...model.reasoningEfforts as string[]] } : {}),
      ...(model.defaultReasoningEffort !== undefined ? { defaultReasoningEffort: model.defaultReasoningEffort as string } : {}),
    })
  }
  if (new Set(models.map(model => model.id)).size !== models.length) return
  if (value.defaultModel !== undefined && (!modelString(value.defaultModel) || !models.some(model => model.id === value.defaultModel))) return
  return { models, ...(value.defaultModel !== undefined ? { defaultModel: value.defaultModel as string } : {}) }
}
function readEngineModelCache(file: string): EngineModelCache {
  try {
    const cache = readJson<unknown>(file, null)
    if (!record(cache) || cache.version !== ENGINE_MODEL_CACHE_VERSION || !record(cache.engines)) return {}
    const entries: EngineModelCache = {}
    for (const engine of accountEngines) {
      const entry = cache.engines[engine]
      if (entry === undefined) continue
      if (!record(entry) || typeof entry.scope !== "string" || entry.scope.length > 100_000) return {}
      const value = validatedEngineModels(entry.value)
      if (!value) return {}
      entries[engine] = { scope: entry.scope, value }
    }
    return entries
  } catch { return {} /* A corrupt optional cache must never block service startup. */ }
}
/** Only metadata is inspected: never read or hash login/config contents for cache identity. */
function fileSignature(file: string): unknown[] | undefined {
  const path = resolve(file)
  try {
    const stat = statSync(path, { bigint: true })
    return [path, realpathSync(path), ...[stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)]
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [path, "missing"] : undefined
  }
}

const claudeAccounts = new Map<string, { stamp: string; signature: unknown[] }>()
/**
 * Every running Claude Code rewrites .claude.json, so its metadata changes constantly and would
 * throw the model list away. On macOS the sign-in itself is in the Keychain, which leaves this
 * file's account id as the only sign of a different login. Only a hash of that id is kept.
 */
function claudeAccountSignature(file: string): unknown[] | undefined {
  const path = resolve(file)
  const known = claudeAccounts.get(path)
  try {
    const stat = statSync(path, { bigint: true })
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeNs}`
    if (known?.stamp === stamp) return known.signature
    let account: { accountUuid?: unknown; emailAddress?: unknown } | undefined
    try { account = (JSON.parse(readFileSync(path, "utf8")) as { oauthAccount?: typeof account }).oauthAccount } catch (error) {
      // Caught mid-write: nothing says the account changed.
      if (error instanceof SyntaxError && known) return known.signature
      throw error
    }
    const id = account?.accountUuid ?? account?.emailAddress
    const signature = [path, id ? createHash("sha256").update(String(id)).digest("hex") : "no-account"]
    claudeAccounts.set(path, { stamp, signature })
    return signature
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [path, "missing"] : undefined
  }
}

const engines: readonly EngineId[] = AGENT_PROVIDERS
export function validateConnection(input: ApiConnectionInput): Omit<ApiConnection, "id" | "keySource"> {
  if (!input || typeof input.name !== "string" || !input.name.trim() || input.name.length > 200 || !Array.isArray(input.endpoints) || !input.endpoints.length || !Array.isArray(input.models)) throw new Error("connection-invalid")
  const endpoints = input.endpoints.map(e => {
    if (!e || !Object.values(ENGINE_PROTOCOLS).flat().includes(e.protocol) || typeof e.baseUrl !== "string") throw new Error("connection-invalid")
    let url: URL
    try { url = new URL(e.baseUrl) } catch { throw new Error("connection-invalid") }
    // URL auth and query keys would otherwise leak through snapshots and Codex argv.
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || (e.authHeader !== undefined && !["bearer", "x-api-key"].includes(e.authHeader))) throw new Error("connection-invalid")
    return { protocol: e.protocol, baseUrl: e.baseUrl.replace(/\/+$/, ""), ...(e.authHeader ? { authHeader: e.authHeader } : {}) }
  })
  if (new Set(endpoints.map(e => e.protocol)).size !== endpoints.length) throw new Error("connection-invalid")
  const models = input.models.map(m => {
    if (!m || typeof m.id !== "string" || !m.id.trim() || /[\r\n\x00]/.test(m.id)) throw new Error("connection-invalid")
    for (const n of [m.contextWindow, m.maxOutputTokens]) if (n !== undefined && (!Number.isSafeInteger(n) || n <= 0)) throw new Error("connection-invalid")
    return { id: m.id.trim(), ...(typeof m.label === "string" ? { label: m.label } : {}), ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}), ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}), ...(typeof m.supportsReasoning === "boolean" ? { supportsReasoning: m.supportsReasoning } : {}), ...(typeof m.supportsImages === "boolean" ? { supportsImages: m.supportsImages } : {}) }
  })
  if (input.apiKey !== undefined && input.apiKey !== null && typeof input.apiKey !== "string") throw new Error("connection-invalid")
  return { name: input.name.trim(), ...(typeof input.presetId === "string" ? { presetId: input.presetId } : {}), endpoints, models }
}

export class ModelAccessService {
  readonly dataDir: string
  readonly env: RuntimeEnv
  /** Shared by Settings snapshots and launches; production always uses real discovery. */
  readonly resolveExecutable: typeof resolveEngineExecutable
  private readonly credentials: CredentialStore
  private readonly readLegacyPi: () => Promise<LlmProviderSnapshot | null>
  private data: ModelAccessData = { version: 1, connections: [], engines: {} }
  private legacyPi: LlmProviderSnapshot | null = null
  private statuses = {} as Record<EngineId, EngineStatus>
  private readonly upgrades = new Map<EngineId, NonNullable<EngineStatus["upgrade"]>>()
  private readonly runUpgrade?: UpgradeRunner
  private readonly invalidateExecutables: () => void
  private readonly readEngineModels?: EngineModelReader
  /** From the engines themselves; kept on disk so the first paint of a launch already has them. */
  private engineModels: EngineModelCache = {}
  private engineModelsRead = 0
  private codexRefreshTimer?: ReturnType<typeof setTimeout>
  revision = 0
  private listeners = new Set<() => void>()
  private pending: Promise<unknown> = Promise.resolve()
  constructor(args: { readEngineModels?: EngineModelReader; dataDir?: string; env?: RuntimeEnv; credentials?: CredentialStore; keyring?: Keyring; readLegacyPi?: () => Promise<LlmProviderSnapshot | null>; runUpgrade?: UpgradeRunner; invalidateExecutables?: () => void; resolveExecutable?: typeof resolveEngineExecutable } = {}) {
    this.env = args.env ?? process.env
    this.resolveExecutable = args.resolveExecutable ?? resolveEngineExecutable
    this.runUpgrade = args.runUpgrade
    this.invalidateExecutables = args.invalidateExecutables ?? invalidateExecutableProbes
    this.readEngineModels = args.readEngineModels
    this.dataDir = args.dataDir ?? getDataDir(this.env.HOME || homedir(), this.env)
    this.credentials = args.credentials ?? new ModelCredentialStore(this.dataDir, args.keyring)
    this.readLegacyPi = args.readLegacyPi ?? (() => readLlmProviderSnapshot(getLlmProviderFilePath(this.env.HOME || homedir(), this.env), args.keyring))
  }
  async initialize() {
    this.data = readJson(join(this.dataDir, "model-access.json"), this.data)
    if (this.data.version !== 1 || !Array.isArray(this.data.connections) || !this.data.engines) throw new Error("model-access-storage-unreadable")
    this.data.connections = this.data.connections.map(c => ({ ...validateConnection(c), id: c.id, keySource: c.keySource === "stored" ? "stored" : "none" }))
    try { await this.credentials.migrate?.() }
    catch (error) {
      console.warn(error instanceof KeyringUnavailable
        ? "[model-access] Unlock the OS credential store to finish migrating saved API keys."
        : "[model-access] Could not migrate the saved credential file. The original file was retained.")
    }
    this.engineModels = readEngineModelCache(join(this.dataDir, "engine-models.json"))
    await this.refreshExecutables()
    return this
  }
  private accountModelScope(engine: AccountEngine): string | undefined {
    const status = this.statuses[engine]
    if (!status?.ready || status.setup.access.mode !== "account" || !status.executable.path) return
    const home = resolve(this.env.HOME || homedir())
    const directory = resolve(engine === "claude" ? this.env.CLAUDE_CONFIG_DIR || join(home, ".claude") : this.env.CODEX_HOME || join(home, ".codex"))
    const files = engine === "claude"
      ? [join(directory, ".credentials.json"), join(directory, "settings.json")]
      : [join(directory, "auth.json"), join(directory, "config.toml")]
    const signatures = [status.executable.path, ...files].map(fileSignature)
    if (engine === "claude") signatures.push(claudeAccountSignature(this.env.CLAUDE_CONFIG_DIR ? join(directory, ".claude.json") : join(home, ".claude.json")))
    if (signatures.some(signature => signature === undefined)) return
    return JSON.stringify([engine, home, directory, status.executable.version, signatures])
  }
  /** A cached account list is valid only for the installation and sign-in that produced it. */
  accountModels(engine: EngineId): EngineModels | undefined {
    if (engine !== "claude" && engine !== "codex") return
    const cached = this.engineModels[engine]
    if (!cached) return
    const scope = this.accountModelScope(engine)
    if (cached.scope === scope) return cached.value
    if (engine === "codex" && scope) {
      delete this.engineModels.codex
      this.scheduleCodexRefresh()
    }
  }
  // Codex Desktop can rewrite config.toml or rotate auth while MemoSync stays open.
  // Discard the stale list immediately, then coalesce the writes into one fresh read.
  private scheduleCodexRefresh() {
    if (!this.readEngineModels || this.codexRefreshTimer) return
    const run = this.engineModelsRead
    this.codexRefreshTimer = setTimeout(() => {
      this.codexRefreshTimer = undefined
      if (run !== this.engineModelsRead || !accountSignedIn("codex", this.env)) return
      void this.refreshEngineModels(run, true)
    }, 200)
  }
  private persistEngineModels() {
    try { atomicJson(join(this.dataDir, "engine-models.json"), { version: ENGINE_MODEL_CACHE_VERSION, engines: this.engineModels }) } catch { /* Optional cache: next launch reads the CLI again. */ }
  }
  /** Each engine publishes independently; failures keep only a matching account's old list. */
  private async refreshEngineModels(run: number, retryCodex = false) {
    if (!this.readEngineModels) return
    const targets: readonly AccountEngine[] = retryCodex ? ["codex"] : accountEngines
    await Promise.all(targets.map(async engine => {
      const scope = this.accountModelScope(engine)
      const path = this.statuses[engine]?.executable.path
      if (!scope || !path) return
      try {
        const env = cleanConnectionEnv(this.env)
        if (this.env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = this.env.CLAUDE_CONFIG_DIR
        if (this.env.CODEX_HOME) env.CODEX_HOME = this.env.CODEX_HOME
        const value = validatedEngineModels(await this.readEngineModels!(engine, path, executableEnvironment(env)).catch(() => null))
        if (run !== this.engineModelsRead) return
        if (scope !== this.accountModelScope(engine)) {
          if (engine === "codex" && !retryCodex) this.scheduleCodexRefresh()
          return
        }
        if (!value) return
        const entry = { scope, value }
        if (JSON.stringify(entry) === JSON.stringify(this.engineModels[engine])) return
        this.engineModels[engine] = entry
        this.persistEngineModels()
        this.changed()
      } catch { /* Discovery is optional; readiness and existing conversations still work. */ }
    }))
  }
  private async readCredential(id: string) {
    try { return await this.credentials.get(id) }
    catch (error) {
      if (error instanceof KeyringUnavailable) throw error
      throw new Error("model-access-storage-unreadable")
    }
  }
  private async writeCredential(id: string, value: string | null) {
    try { await this.credentials.set(id, value) }
    catch (error) {
      if (error instanceof KeyringUnavailable) throw error
      throw new Error("model-access-storage-write-failed")
    }
  }
  connections() { return [...this.data.connections, ...legacyConnections(this.env, this.legacyPi)] }
  setup(engine: EngineId): EngineSetup {
    const configured = this.data.engines[engine]
    if (configured && (engine === "antigravity" || isLocalAcpProvider(engine)) && configured.access?.mode === "connection") {
      return { ...(configured.executablePath !== undefined ? { executablePath: configured.executablePath } : {}), ...(isLocalAcpProvider(engine) && configured.localAcpEnabled === true ? { localAcpEnabled: true } : {}), ...(isLocalAcpProvider(engine) && configured.localAcpEnabled === true && configured.memoryAnalysis ? { memoryAnalysis: configured.memoryAnalysis } : {}), access: { mode: "account" } }
    }
    return configured ?? legacyEngineSetup(engine, this.env, this.connections())
  }
  hasExplicitSetup(engine: EngineId) { return Boolean(this.data.engines[engine]) }
  connection(id: string) { return this.connections().find(c => c.id === id) }
  async getKey(id: string) {
    const c = this.connection(id)
    if (id === LEGACY_PI_ID) return this.legacyPi?.apiKey || undefined
    return c?.keySource === "stored" ? this.readCredential(id) : c?.envKeyName ? this.env[c.envKeyName]?.trim() || undefined : undefined
  }
  getSnapshot(): ModelAccessSnapshot {
    return structuredClone({
      hostPlatform: process.platform,
      connections: this.connections(),
      engines: this.statuses,
      presets: CONNECTION_PRESETS,
    })
  }
  onChange(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private changed() { this.revision += 1; for (const listener of this.listeners) listener() }
  private serialize<T>(fn: () => Promise<T>): Promise<T> { const next = this.pending.then(fn); this.pending = next.catch(() => {}); return next }
  private persist(data: ModelAccessData) { atomicJson(join(this.dataDir, "model-access.json"), data); this.data = data }
  /** One bounded probe per enabled installation; disabled/failed clears the catalog.
   *  The keyed promise is stored BEFORE awaiting so a slower stale request can
   *  never repopulate the slot a newer key already claimed. */
  private localAcpProbes = new Map<EngineId, { key: string; promise: Promise<LocalAcpAccountResult> }>()
  private probeLocalAcp(engine: EngineId, executable: EngineStatus["executable"]) {
    if (!isLocalAcpProvider(engine) || !executable.path) return
    const key = `${executable.path}${executable.version ?? ""}`
    const cached = this.localAcpProbes.get(engine)
    if (cached?.key === key) return cached.promise
    const promise = probeLocalAcpAccount(engine, executable.path, this.env)
    this.localAcpProbes.set(engine, { key, promise })
    return promise
  }
  saveConnection(input: ApiConnectionInput) { return this.serialize(async () => {
    const clean = validateConnection(input)
    const existing = input.id ? this.connection(input.id) : undefined
    if (existing?.readOnly || input.id?.startsWith("env-")) throw new Error("connection-read-only")
    if (input.id && !existing) throw new Error("connection-missing")
    const id = existing?.id ?? randomUUID()
    const previousKey = existing?.keySource === "stored" ? await this.readCredential(id) : undefined
    const key = input.apiKey === undefined ? previousKey : input.apiKey?.trim() || undefined
    const connection: ApiConnection = { ...clean, id, keySource: key ? "stored" : "none" }
    // Whitelist metadata above; unknown request fields and apiKey can never reach this file.
    const keyChanged = key !== previousKey
    const reconciledEngines = { ...this.data.engines }
    for (const engine of engines) {
      const setup = reconciledEngines[engine]
      if (!setup) continue
      const access = setup.access
      if (access.mode === "connection" && access.connectionId === id && access.defaultModel && !connection.models.some(m => m.id === access.defaultModel)) {
        const { defaultModel: _, ...nextAccess } = access
        reconciledEngines[engine] = { ...setup, access: nextAccess }
      }
      const target = reconciledEngines[engine]?.memoryAnalysis
      if (target?.connectionId === id) {
        const rebuilt = memoryAnalysisTarget(connection, target.model)
        // The consent was pinned to an endpoint, model and key — any change revokes it.
        if (keyChanged || !rebuilt || !sameMemoryAnalysisTarget(rebuilt, target)) {
          const { memoryAnalysis: _revoked, ...nextSetup } = reconciledEngines[engine]!
          reconciledEngines[engine] = nextSetup
        }
      }
    }
    if (keyChanged) await this.writeCredential(id, key ?? null)
    try { this.persist({ ...this.data, connections: [...this.data.connections.filter(c => c.id !== id), connection], engines: reconciledEngines }) }
    catch (error) {
      if (keyChanged) await this.writeCredential(id, previousKey ?? null)
      throw error
    }
    await this.refreshExecutables()
    return structuredClone(connection)
  }) }
  deleteConnection(id: string) { return this.serialize(async () => {
    const connection = this.connection(id)
    if (connection?.readOnly) throw new Error("connection-read-only")
    if (!connection) throw new Error("connection-missing")
    // Keep engine references so deletion reports connection-missing rather than silently using an account.
    const previousKey = connection.keySource === "stored" ? await this.readCredential(id) : undefined
    const reconciledEngines = { ...this.data.engines }
    for (const engine of engines) {
      const setup = reconciledEngines[engine]
      if (setup?.memoryAnalysis?.connectionId !== id) continue
      const { memoryAnalysis: _revoked, ...nextSetup } = setup
      reconciledEngines[engine] = nextSetup
    }
    if (previousKey !== undefined) await this.writeCredential(id, null)
    try { this.persist({ ...this.data, connections: this.data.connections.filter(c => c.id !== id), engines: reconciledEngines }) }
    catch (error) {
      if (previousKey !== undefined) await this.writeCredential(id, previousKey)
      throw error
    }
    await this.refreshExecutables()
  }) }
  setExecutablePath(engine: EngineId, executablePath: string | null) { return this.serialize(async () => {
    if (!engines.includes(engine) || (executablePath !== null && typeof executablePath !== "string")) throw new Error("engine-setup-invalid")
    const setup = { ...this.setup(engine), executablePath }
    this.persist({ ...this.data, engines: { ...this.data.engines, [engine]: setup } })
    await this.refreshExecutables()
  }) }
  setEngine(engine: EngineId, setup: EngineSetup) { return this.serialize(async () => {
    if (!engines.includes(engine) || !setup?.access || !["account", "connection"].includes(setup.access.mode) || (engine === "pi" && setup.access.mode === "account") || ((engine === "antigravity" || isLocalAcpProvider(engine)) && setup.access.mode === "connection")) throw new Error("engine-setup-invalid")
    if (setup.executablePath != null && typeof setup.executablePath !== "string") throw new Error("engine-setup-invalid")
    const access = setup.access.mode === "account" ? { mode: "account" as const } : { mode: "connection" as const, connectionId: setup.access.connectionId, ...(setup.access.defaultModel ? { defaultModel: setup.access.defaultModel } : {}) }
    if (access.mode === "connection") {
      const c = this.connection(access.connectionId)
      if (!c) throw new Error("connection-missing")
      if (!compatibleEndpointForEngine(engine, c)) throw new Error("connection-protocol-unsupported")
      if (access.defaultModel && !c.models.some(m => m.id === access.defaultModel)) throw new Error("model-unavailable")
    }
    // The isolated memory analysis grant only exists for enabled local ACP engines,
    // is rebuilt from the trusted connection so request fields can't be smuggled in,
    // and must match the requested choice exactly — never silently retargeted.
    let memoryAnalysis: EngineSetup["memoryAnalysis"]
    if (setup.memoryAnalysis !== undefined) {
      const requested = setup.memoryAnalysis
      if (!isLocalAcpProvider(engine) || setup.localAcpEnabled !== true
        || typeof requested !== "object" || !requested
        || typeof requested.connectionId !== "string" || typeof requested.model !== "string"
        || (requested.protocol !== "openai-chat" && requested.protocol !== "openai-responses")
        || typeof requested.baseUrl !== "string") throw new Error("engine-setup-invalid")
      const targetConnection = this.connection(requested.connectionId)
      const rebuilt = targetConnection && !targetConnection.readOnly ? memoryAnalysisTarget(targetConnection, requested.model) : undefined
      if (!rebuilt || !sameMemoryAnalysisTarget(rebuilt, requested)) throw new Error("engine-setup-invalid")
      // An unrelated save that keeps the same choice keeps the SAME stored
      // object — in-flight analysis grants are identity-pinned, and only a
      // real revoke + re-enable may replace the reference.
      const current = this.data.engines[engine]?.memoryAnalysis
      memoryAnalysis = current && sameMemoryAnalysisTarget(current, rebuilt) ? current : rebuilt
    }
    // localAcpEnabled persists only on the explicit opt-in form of the call.
    this.persist({ ...this.data, engines: { ...this.data.engines, [engine]: { access, ...(setup.executablePath !== undefined ? { executablePath: setup.executablePath } : {}), ...(isLocalAcpProvider(engine) && setup.localAcpEnabled === true ? { localAcpEnabled: true } : {}), ...(memoryAnalysis ? { memoryAnalysis } : {}) } } })
    await this.refreshExecutables()
  }) }
  /**
   * Upgrades outlast a command's acknowledgement, so this only starts one and
   * the snapshot reports how it goes. The client only names the engine: what
   * runs is decided here, from the installation that was actually found.
   */
  async upgradeExecutable(engine: EngineId) {
    if (!engines.includes(engine)) throw new Error("engine-setup-invalid")
    if (this.upgrades.get(engine)?.state === "running") return
    // Claimed before the first await: two tabs can ask at once, and two package
    // managers working on one install can leave it missing.
    this.upgrades.set(engine, { state: "running" })
    const env = executableEnvironment(this.env)
    const upgrade = await upgradePlan(engine, this.statuses[engine].executable, env).catch(() => undefined)
    if (!upgrade) {
      this.clearUpgrade(engine)
      throw new Error("engine-upgrade-unavailable")
    }
    this.setUpgrade(engine, { state: "running" })
    void this.finishUpgrade(engine, upgrade, env)
  }
  private async finishUpgrade(engine: EngineId, upgrade: UpgradePlan, env: ReturnType<typeof executableEnvironment>) {
    const result = await runUpgradePlan(upgrade, env, this.runUpgrade)
      .catch(error => ({ ok: false as const, detail: error instanceof Error ? error.message : String(error) }))
    this.clearUpgrade(engine)
    // A launcher can stay byte-identical while the release behind it changes.
    await this.refreshExecutables({ reprobe: true }).catch(() => this.changed())
    if (!result.ok) this.setUpgrade(engine, { state: "failed", detail: result.detail })
  }
  private clearUpgrade(engine: EngineId) {
    this.upgrades.delete(engine)
    const { upgrade: _cleared, ...status } = this.statuses[engine]
    this.statuses = { ...this.statuses, [engine]: status }
  }
  private setUpgrade(engine: EngineId, upgrade: NonNullable<EngineStatus["upgrade"]>) {
    this.upgrades.set(engine, upgrade)
    this.statuses = { ...this.statuses, [engine]: { ...this.statuses[engine], upgrade } }
    this.changed()
  }
  /** `reprobe` is for when the installation may have changed: an upgrade, or the user asking to look again. */
  async refreshExecutables(options: { reprobe?: boolean } = {}) {
    const run = ++this.engineModelsRead
    clearTimeout(this.codexRefreshTimer)
    this.codexRefreshTimer = undefined
    if (options.reprobe) { this.invalidateExecutables(); this.localAcpProbes.clear() }
    this.legacyPi = await this.readLegacyPi().catch(() => null)
    // A failure stays on screen until the next look at the installation.
    for (const [engine, upgrade] of this.upgrades) if (upgrade.state === "failed") this.upgrades.delete(engine)
    const entries = await Promise.all(engines.map(async engine => {
      const setup = this.setup(engine)
      const env = executableEnvironment(this.env)
      const found = await this.resolveExecutable(engine, setup, env)
      const upgradeCommand = found.belowMinimum ? (await upgradePlan(engine, found, env).catch(() => undefined))?.display : undefined
      const executable = upgradeCommand ? { ...found, upgradeCommand } : found
      const upgrade = this.upgrades.get(engine)
      const connection = setup.access.mode === "connection" ? this.connection(setup.access.connectionId) : undefined
      const translated = connection && connectionSupport(engine, connection) === "translated"
      let problem: EngineStatus["problem"]
      if (["missing", "broken", "incompatible"].includes(executable.state)) problem = `executable-${executable.state}` as EngineStatus["problem"]
      else if (setup.access.mode === "connection") {
        const c = this.connection(setup.access.connectionId)
        if (!c) problem = "connection-missing"
        else if (!compatibleEndpointForEngine(engine, c)) problem = "connection-protocol-unsupported"
        else if (c.keySource === "stored" || connectionNeedsKey(c)) {
          try {
            const key = await this.getKey(c.id)
            if (!key) problem = "connection-key-missing"
          }
          catch (error) {
            problem = error instanceof KeyringUnavailable ? "model-access-keyring-unavailable" : "model-access-storage-unreadable"
          }
        }
      } else if (engine === "pi") problem = "connection-missing"
      const accountIsolated = setup.access.mode === "account" && engine !== "pi" && Boolean(this.env.MEMOSYNC_ISOLATE_CLI === "1" || this.env.MEMOSYNC_CLI_PROFILE_DIR)
      let account: OpencodeAccountResult | AntigravityAccountResult | LocalAcpAccountResult | undefined
      if (!problem && setup.access.mode === "account" && engine !== "pi") {
        if (accountIsolated) problem = "account-signed-out"
        else if (engine === "opencode") { account = await probeOpencodeAccount(executable.path!, this.env, executable.version); problem = account.problem }
        else if (engine === "antigravity") { account = await probeAntigravityAccount(executable.path!, this.env); problem = account.problem }
        else if (isLocalAcpProvider(engine)) {
          // Installed but not opted in is its own status; enabled engines run
          // one bounded catalog probe, reused while the installation is unchanged.
          if (setup.localAcpEnabled !== true) problem = "local-acp-disabled"
          else { account = await this.probeLocalAcp(engine, executable); problem = account?.problem }
        }
        else if (!accountSignedIn(engine, this.env)) problem = "account-signed-out"
      }
      if (isLocalAcpProvider(engine) && problem) this.localAcpProbes.delete(engine)
      return [engine, { engine, setup, executable, ready: !problem, ...account, ...(translated ? { translated: true } : {}), ...(problem ? { problem } : {}), ...(accountIsolated && problem === "account-signed-out" ? { accountIsolated: true } : {}), ...(upgrade ? { upgrade } : {}) }] as const
    }))
    if (run !== this.engineModelsRead) return this.getSnapshot()
    this.statuses = Object.fromEntries(entries) as Record<EngineId, EngineStatus>
    let invalidated = false
    for (const engine of accountEngines) {
      if (this.engineModels[engine] && this.engineModels[engine]!.scope !== this.accountModelScope(engine)) {
        delete this.engineModels[engine]
        invalidated = true
      }
    }
    if (invalidated) this.persistEngineModels()
    this.changed()
    void this.refreshEngineModels(run)
    return this.getSnapshot()
  }
  async testConnection(input: ApiConnectionInput | { connectionId: string }, engine?: EngineId, model?: string) {
    const c = "connectionId" in input ? this.connection(input.connectionId) : validateConnection(input)
    if (!c) throw new Error("connection-missing")
    const endpoint = engine ? compatibleEndpointForEngine(engine, c) : undefined
    const endpoints = engine ? (endpoint ? [endpoint] : []) : c.endpoints
    if (!endpoints.length) throw new Error("connection-protocol-unsupported")
    const key = "connectionId" in input ? await this.getKey(input.connectionId) : input.apiKey === undefined && input.id ? await this.getKey(input.id) : input.apiKey ?? undefined
    const results = await Promise.all(endpoints.map(endpoint => testEndpoint(endpoint, key, model || c.models[0]?.id || "")))
    return results.find(result => !result.ok) ?? results[0]!
  }
}

let active: ModelAccessService | undefined
export function setModelAccessService(service: ModelAccessService | undefined) { active = service }
export function getModelAccessService() { return active }
