import type { AgentProvider } from "../shared/types"
import { HOST_ACTION_CAPABILITY, HOST_ACTION_TOOL_NAMES } from "../shared/host-actions"
import type { HostActionAdmissionPolicy, HostAdmissionLease, HostAdmissionScope } from "./host-actions"
import type { ChatHarnessSnapshot, EngineCapabilities, ExecutionPolicyChoice, ExecutionPolicyState, NativeExecutionPolicy, PolicyCallScope } from "../shared/harness-capabilities"
import { usesOpencodeV2 } from "./opencode-v2"

export function defaultExecutionPolicy(engine: AgentProvider, legacy = false): NativeExecutionPolicy {
  switch (engine) {
    case "claude": return { engine, permissionMode: legacy ? "acceptEdits" : "default" }
    case "codex": return { engine, approvalPolicy: legacy ? "never" : "on-request", approvalsReviewer: "user", sandbox: legacy ? "danger-full-access" : "workspace-write" }
    case "pi": return { engine, toolGate: legacy ? "allow" : "ask" }
    case "opencode": return { engine, permission: legacy ? "allow" : "ask" }
    case "antigravity": return { engine, permission: legacy ? "allow" : "ask" }
    // Local ACP engines only ever ask: there is no native allow/deny-all override.
    case "devin":
    case "omp": return { engine, permission: "ask" }
  }
}

export function isNativeExecutionPolicy(value: unknown): value is NativeExecutionPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const p = value as Record<string, unknown>
  const fields = p.engine === "claude" ? ["engine", "permissionMode"] : p.engine === "codex" ? ["engine", "approvalPolicy", "approvalsReviewer", "sandbox"] : p.engine === "pi" ? ["engine", "toolGate"] : ["engine", "permission"]
  if (Object.keys(p).length !== fields.length || Object.keys(p).some(field => !fields.includes(field))) return false
  switch (p.engine) {
    case "claude": return ["default", "acceptEdits", "dontAsk", "bypassPermissions", "auto"].includes(p.permissionMode as string)
    case "codex": return ["on-request", "untrusted", "never"].includes(p.approvalPolicy as string) && ["user", "auto_review"].includes(p.approvalsReviewer as string) && ["read-only", "workspace-write", "danger-full-access"].includes(p.sandbox as string)
    case "pi": return ["read-only", "ask", "allow"].includes(p.toolGate as string)
    case "opencode":
    case "antigravity": return ["ask", "allow", "deny"].includes(p.permission as string)
    case "devin":
    case "omp": return p.permission === "ask"
    default: return false
  }
}

export function isExecutionPolicyState(value: unknown): value is ExecutionPolicyState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const s = value as ExecutionPolicyState
  const statuses = ["applied", "pending", "partial", "rejected", "unknown", "unsupported"]
  return isNativeExecutionPolicy(s.desired) && (s.effective === null || (isNativeExecutionPolicy(s.effective) && s.effective.engine === s.desired.engine))
    && Number.isSafeInteger(s.desiredRevision) && s.desiredRevision > 0
    && (s.effectiveRevision === null ? s.effective === null : Number.isSafeInteger(s.effectiveRevision) && s.effectiveRevision > 0 && s.effectiveRevision <= s.desiredRevision && s.effective !== null)
    && statuses.includes(s.status) && Array.isArray(s.boundaries) && s.boundaries.every(b => b && ["host-dispatch", "native-runtime", "existing-processes"].includes(b.boundary) && statuses.includes(b.status) && ["immediate", "next-turn", "restart", "unknown"].includes(b.effectiveFrom) && (b.revision === null || Number.isSafeInteger(b.revision) && b.revision > 0))
}

export function executionPolicyKey(policy: NativeExecutionPolicy): string {
  switch (policy.engine) {
    case "claude": return `claude:${policy.permissionMode}`
    case "codex": return `codex:${policy.approvalPolicy}:${policy.approvalsReviewer}:${policy.sandbox}`
    case "pi": return `pi:${policy.toolGate}`
    case "opencode": return `opencode:${policy.permission}`
    case "antigravity": return `antigravity:${policy.permission}`
    case "devin": return `devin:${policy.permission}`
    case "omp": return `omp:${policy.permission}`
  }
}

/** Selectability is adapter support, not proof of native eligibility or application. */
export class CapabilityRegistry {
  private revisions = new Map<AgentProvider, { version: string | undefined; revision: number }>()
  snapshot(engine: AgentProvider, version?: string): EngineCapabilities {
    const previous = this.revisions.get(engine)
    const revision = !previous ? 1 : previous.version === version ? previous.revision : previous.revision + 1
    this.revisions.set(engine, { version, revision })
    const opencodeV2 = engine === "opencode" && usesOpencodeV2(version)
    const verified = engine === "pi" ? version === "1.5.0"
      : engine === "claude" ? ["2.1.241", "2.1.318"].includes(version ?? "")
      : engine === "codex" ? ["0.166.0-alpha.5.1", "0.166.0-alpha.6"].includes(version ?? "")
      : engine === "antigravity" ? Boolean(version && /^1\.5\.(?:1[7-9]|[2-9]\d)/.test(version))
      : engine === "devin" ? version === "3000.17.16"
      : engine === "omp" ? version === "19.5.1"
      : version === "1.19.5" || opencodeV2
    const policies: Array<[string, NativeExecutionPolicy]> = engine === "claude" ? [
      ["Ask for native approvals", { engine, permissionMode: "default" }],
      ["Accept file edits", { engine, permissionMode: "acceptEdits" }],
      ["Deny unapproved operations", { engine, permissionMode: "dontAsk" }],
      ["Bypass permissions", { engine, permissionMode: "bypassPermissions" }],
      ["Automatic reviewer", { engine, permissionMode: "auto" }],
    ] : engine === "codex" ? [
      ["Workspace sandbox, request approval", { engine, approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" }],
      ["Read-only sandbox, no escalation", { engine, approvalPolicy: "never", approvalsReviewer: "user", sandbox: "read-only" }],
      ["Workspace sandbox, automatic reviewer", { engine, approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: "workspace-write" }],
      ["Full access", { engine, approvalPolicy: "never", approvalsReviewer: "user", sandbox: "danger-full-access" }],
    ] : engine === "pi" ? [
      ["Ask before tools with side effects", { engine, toolGate: "ask" }],
      ["Read tools only", { engine, toolGate: "read-only" }],
      ["Allow tools", { engine, toolGate: "allow" }],
    ] : engine === "devin" || engine === "omp" ? [
      ["Ask on native requests", { engine, permission: "ask" }],
    ] : [
      ["Ask for native permissions", { engine, permission: "ask" }],
      ["Deny native tools", { engine, permission: "deny" }],
      ["Allow native tools", { engine, permission: "allow" }],
    ]
    const executionPolicies: ExecutionPolicyChoice[] = policies.map(([label, policy]) => {
      const eligibilitySensitive = (policy.engine === "claude" && policy.permissionMode === "auto") || (policy.engine === "codex" && policy.approvalsReviewer === "auto_review")
      const antigravityDeny = policy.engine === "antigravity" && policy.permission === "deny"
      return { id: executionPolicyKey(policy), label, policy, revision,
        executionOwner: engine === "pi" ? "host" : "native-engine",
        boundary: engine === "pi" ? "tool-gating" : engine === "codex" ? "native-sandbox" : "native-permissions",
        availability: antigravityDeny ? "unavailable" : "available",
        proof: { version: version ?? "unknown", source: engine === "pi" ? "Pinned @earendil-works/pi-coding-agent 1.5.0 beforeToolCall adapter" : engine === "claude" ? "Claude SDK 0.3.241 Query.setPermissionMode / canUseTool" : engine === "codex" ? "Codex f79b26cc app-server thread/turn policy API" : engine === "antigravity" ? "Antigravity ACP session/request_permission + session/set_config_option" : engine === "devin" ? "Devin Local ACP session/request_permission + session/set_config_option" : engine === "omp" ? "OMP ACP session/request_permission + elicitation/create write form + session/set_config_option" : opencodeV2 ? "OpenCode 2.5.1 /api/session permissions readback and permission reply" : "OpenCode SDK 1.19.5 session.update permission rules / permission.reply", level: "versioned-api" },
        reason: antigravityDeny
          ? "Antigravity ACP has no native deny-all override; actions already allowed by Antigravity permission rules run without sending session/request_permission."
          : [!verified ? `Runtime version ${version ?? "unknown"} differs from the verified baseline; the native API must acknowledge or reject this policy.` : "Native acknowledgement is required before this policy is effective.",
            eligibilitySensitive ? "Runtime/model eligibility and managed requirements are decided by the native engine." : "",
            engine === "pi" ? "Tool gating only. Shell subprocesses have no OS sandbox." : "",
            policy.engine === "antigravity" && policy.permission === "ask" ? "Uses Antigravity default mode; actions already allowed by Antigravity permission rules run without prompting." : ""].filter(Boolean).join(" "),
      }
    })
    const hostVerified = engine === "claude" ? ["2.1.241", "2.1.325"].includes(version ?? "")
      : engine === "opencode" ? ["1.17.4", "1.19.5"].includes(version ?? "")
      : engine === "antigravity" || engine === "devin" || engine === "omp" ? false : verified
    const hostAvailability = engine === "antigravity" || engine === "devin" || engine === "omp" || opencodeV2 ? "unavailable" : hostVerified ? "available" : "unknown"
    return { engine, revision, executionPolicies, capabilities: [
      { id: "set-execution-policy", availability: "available", revision: 1, executionOwner: "host", proof: { version: "1", source: "MemoSync policy service (desired-state command)", level: "versioned-api" } },
      { id: HOST_ACTION_CAPABILITY, availability: hostAvailability, revision, executionOwner: "host",
        proof: { version: version ?? "unknown", source: engine === "pi" ? "Pi native session/custom-tool call correlation" : engine === "codex" ? "Codex app-server process/thread/turn/call correlation"
          : engine === "claude" ? "Claude SDK input replay UUID / tool_use / claudecode/toolUseId (loopback native probe)"
          : engine === "antigravity" ? "Antigravity ACP adapter (host-action MCP tools not wired)"
          : engine === "devin" ? "Devin Local ACP adapter (host-action MCP tools not wired)"
          : engine === "omp" ? "OMP ACP adapter (host-action MCP tools not wired)" : opencodeV2 ? "OpenCode 2.5.1: no verified native host-action hook" : "OpenCode native prompt parent / tool.execute.before / authenticated MCP ticket (loopback native probe)", level: "versioned-api" },
        ...(engine === "antigravity" || engine === "devin" || engine === "omp" ? { reason: `Host UI action tools are not wired for ${engine === "devin" ? "Devin Local" : engine === "omp" ? "OMP" : "Antigravity"} ACP sessions.` } : opencodeV2 ? { reason: "Host UI action tools are not wired for OpenCode 2.5.1." } : !hostVerified ? { reason: "This runtime version has not been verified." } : {}) },
    ] }
  }
}

interface RuntimeState {
  state: ExecutionPolicyState
  generation: number
  turnId?: string
  /** Pending UI presentation may outlive the stream, until revoked or superseded. */
  hostScope?: PolicyCallScope
  version?: string
  blocked: boolean
  uncertainProcesses: boolean
  restartRequired: boolean
  hasRuntime: boolean
}

/** Remove a retired runtime's acknowledgement without erasing failures or descendant-process uncertainty. */
function withoutNativeRuntime(state: ExecutionPolicyState): ExecutionPolicyState {
  const native = state.boundaries.find(b => b.boundary === "native-runtime")
  const failed = state.status === "rejected" || state.status === "unsupported"
  const existing = state.boundaries.filter(b => b.boundary === "existing-processes")
  const uncertain = existing.some(b => b.status === "unknown")
  return { ...state, effective: null, effectiveRevision: null,
    status: failed ? state.status : uncertain ? state.status === "unknown" ? "unknown" : "partial" : "pending",
    reason: failed ? state.reason : uncertain ? "Previously started processes have not confirmed shutdown." : undefined,
    boundaries: [
      { boundary: "host-dispatch", status: "pending", revision: state.desiredRevision, effectiveFrom: "next-turn" },
      { boundary: "native-runtime", status: failed ? state.status : "unknown", revision: null, effectiveFrom: "next-turn",
        ...(failed && native?.reason ? { reason: native.reason } : {}) },
      ...existing,
    ],
  }
}

/** Persisted effective values describe the last acknowledgement, never a live process after restart. */
export class HarnessPolicyService implements HostActionAdmissionPolicy {
  private runtimes = new Map<string, RuntimeState>()
  private readonly revocations = new Set<(chatId: string, reason: string) => void>()
  onRevoked(listener: (chatId: string, reason: string) => void) {
    this.revocations.add(listener)
    return () => { this.revocations.delete(listener) }
  }
  private revoke(chatId: string, reason: string) {
    for (const listener of this.revocations) listener(chatId, reason)
  }
  capture(scope: Readonly<HostAdmissionScope>) {
    const policy = scope.policyScope
    if (!policy || policy.chatId !== scope.chatId || policy.turnId !== scope.admittedTurnId || !this.isCurrent(policy)) throw new Error("Host execution scope unavailable")
    const runtime = this.runtimes.get(this.id(scope.chatId, policy.engine))!
    const capability = this.registry.snapshot(policy.engine, runtime.version).capabilities.find(c => c.id === HOST_ACTION_CAPABILITY)!
    return { policyRevision: policy.policyRevision, capabilityRevision: capability.revision }
  }
  allows(lease: HostAdmissionLease): boolean {
    const scope = lease.policyScope
    if (!scope || scope.chatId !== lease.chatId || scope.turnId !== lease.admittedTurnId || scope.policyRevision !== lease.policyRevision) return false
    const runtime = this.runtimes.get(this.id(scope.chatId, scope.engine))
    if (!runtime?.hostScope || runtime.hostScope.turnId !== scope.turnId || runtime.generation !== scope.generation || runtime.state.desiredRevision !== scope.policyRevision) return false
    const capability = this.registry.snapshot(scope.engine, runtime.version).capabilities.find(c => c.id === HOST_ACTION_CAPABILITY)
    return capability?.availability === "available" && capability.revision === lease.capabilityRevision
  }
  observeRuntime(scope: PolicyCallScope, version?: string) {
    if (!this.isCurrent(scope)) throw new Error("Stale execution policy runtime")
    const runtime = this.runtimes.get(this.id(scope.chatId, scope.engine))!
    runtime.version = version
    this.registry.snapshot(scope.engine, version)
  }
  constructor(readonly registry = new CapabilityRegistry()) {}
  private id(chatId: string, engine: AgentProvider) { return `${chatId}:${engine}` }
  ensure(chatId: string, policy: NativeExecutionPolicy, revision: number, persisted?: ExecutionPolicyState): RuntimeState {
    if (persisted && (!isExecutionPolicyState(persisted) || persisted.desired.engine !== policy.engine)) persisted = undefined
    const id = this.id(chatId, policy.engine)
    let runtime = this.runtimes.get(id)
    if (!runtime) {
      const uncertainProcesses = persisted?.boundaries.some(b => b.boundary === "existing-processes" && b.status === "unknown") ?? false
      const failure = persisted && (persisted.status === "rejected" || persisted.status === "unsupported") ? persisted : undefined
      runtime = { state: { desired: structuredClone(policy), effective: null, desiredRevision: revision, effectiveRevision: null, status: failure?.status ?? (uncertainProcesses ? "unknown" : "pending"), reason: failure?.reason, boundaries: [
        { boundary: "host-dispatch", status: "pending", revision, effectiveFrom: "next-turn" },
        { boundary: "native-runtime", status: failure?.status ?? "unknown", revision: null, effectiveFrom: "next-turn" },
        ...(uncertainProcesses ? [{ boundary: "existing-processes" as const, status: "unknown" as const, revision: null, effectiveFrom: "unknown" as const }] : []),
      ] }, generation: Math.max(0, ...persisted?.boundaries.map(b => b.generation ?? 0) ?? []), blocked: true, uncertainProcesses, restartRequired: false, hasRuntime: false }
      this.runtimes.set(id, runtime)
    }
    return runtime
  }
  state(chatId: string, engine: AgentProvider): ExecutionPolicyState {
    const runtime = this.runtimes.get(this.id(chatId, engine))
    if (!runtime) throw new Error("Execution policy not initialized")
    return structuredClone(runtime.state)
  }
  snapshot(chatId: string, policy: NativeExecutionPolicy, revision: number, persisted?: ExecutionPolicyState, version?: string, nativeRuntime?: ChatHarnessSnapshot["nativeRuntime"]): ChatHarnessSnapshot {
    const runtime = this.ensure(chatId, policy, revision, persisted)
    if (version && !runtime.hasRuntime) runtime.version = version
    this.reconcileNativeRuntime(chatId, policy.engine, nativeRuntime)
    // Reading a snapshot without a native handle must not revoke admission before startup.
    const state = nativeRuntime && nativeRuntime !== "present" ? withoutNativeRuntime(runtime.state) : runtime.state
    return { capabilities: this.registry.snapshot(policy.engine, runtime.version), policy: structuredClone(state),
      ...(nativeRuntime ? { nativeRuntime } : {}) }
  }
  request(chatId: string, policy: NativeExecutionPolicy, expectedRevision: number, active: boolean): ExecutionPolicyState {
    const runtime = this.runtimes.get(this.id(chatId, policy.engine))
    if (!runtime || !Number.isSafeInteger(expectedRevision) || expectedRevision !== runtime.state.desiredRevision) throw new Error("Execution policy revision changed; refresh the chat")
    const choice = this.registry.snapshot(policy.engine, runtime.version).executionPolicies.find(c => executionPolicyKey(c.policy) === executionPolicyKey(policy))
    if (!choice || choice.availability === "unavailable") throw new Error(choice?.reason ?? "Unsupported execution policy")
    runtime.generation++
    runtime.hostScope = undefined
    runtime.blocked = true
    runtime.uncertainProcesses ||= active
    runtime.restartRequired = active
    runtime.state.desired = structuredClone(policy)
    runtime.state.desiredRevision++
    runtime.state.status = runtime.uncertainProcesses ? "partial" : "pending"
    runtime.state.reason = runtime.uncertainProcesses ? "New calls are blocked until the native session restarts. Previously started processes have not confirmed shutdown." : "Waiting for the next native policy acknowledgement."
    runtime.state.boundaries = [
      { boundary: "host-dispatch", status: "applied", revision: runtime.state.desiredRevision, effectiveFrom: "immediate", generation: runtime.generation },
      { boundary: "native-runtime", status: "pending", revision: runtime.state.effectiveRevision, effectiveFrom: "restart" },
      ...(runtime.uncertainProcesses ? [{ boundary: "existing-processes" as const, status: "unknown" as const, revision: null, effectiveFrom: "unknown" as const }] : []),
    ]
    this.revoke(chatId, "Execution policy changed")
    return structuredClone(runtime.state)
  }
  /** Finish a requested restart once an asynchronously closing handle has disappeared. */
  reconcileNativeRuntime(chatId: string, engine: AgentProvider, nativeRuntime?: ChatHarnessSnapshot["nativeRuntime"]) {
    if (nativeRuntime === "absent" && this.runtimes.get(this.id(chatId, engine))?.restartRequired) this.nativeRuntimeRetired(chatId, engine)
  }
  /** Known native sessions have retired; descendant-process uncertainty remains a separate fact. */
  nativeRuntimeRetired(chatId: string, engine: AgentProvider): ExecutionPolicyState {
    const runtime = this.runtimes.get(this.id(chatId, engine))
    if (!runtime) throw new Error("Execution policy not initialized")
    runtime.restartRequired = false
    runtime.hostScope = undefined
    this.revoke(chatId, "Native policy runtime retired")
    runtime.hasRuntime = false
    runtime.turnId = undefined
    runtime.blocked = true
    runtime.state = withoutNativeRuntime(runtime.state)
    return structuredClone(runtime.state)
  }
  beginTurn(chatId: string, policy: NativeExecutionPolicy, revision: number, turnId: string, version?: string): PolicyCallScope {
    const runtime = this.ensure(chatId, policy, revision)
    if (runtime.restartRequired) throw new Error("The previous native session must retire before applying a new execution policy")
    if (revision !== runtime.state.desiredRevision || executionPolicyKey(policy) !== executionPolicyKey(runtime.state.desired)) throw new Error("Stale execution policy turn")
    runtime.version = version
    runtime.hasRuntime = true
    runtime.generation++
    runtime.turnId = turnId
    runtime.blocked = false
    runtime.state.status = runtime.uncertainProcesses ? "partial" : "pending"
    runtime.state.reason = "Waiting for native acknowledgement for this turn."
    runtime.state.boundaries = [
      { boundary: "host-dispatch", status: "applied", revision, effectiveFrom: "immediate", generation: runtime.generation, turnId },
      { boundary: "native-runtime", status: "pending", revision: runtime.state.effectiveRevision, effectiveFrom: "next-turn", generation: runtime.generation, turnId },
      ...(runtime.uncertainProcesses ? [{ boundary: "existing-processes" as const, status: "unknown" as const, revision: null, effectiveFrom: "unknown" as const }] : []),
    ]
    const scope = Object.freeze({ chatId, engine: policy.engine, requestId: "turn", turnId, generation: runtime.generation, policyRevision: revision })
    runtime.hostScope = scope
    return scope
  }
  isCurrent(scope: PolicyCallScope): boolean {
    const runtime = this.runtimes.get(this.id(scope.chatId, scope.engine))
    return !!runtime && !runtime.blocked && runtime.turnId === scope.turnId && runtime.generation === scope.generation && runtime.state.desiredRevision === scope.policyRevision
  }
  applied(scope: PolicyCallScope, nativeSessionId?: string): ExecutionPolicyState | undefined {
    if (!this.isCurrent(scope)) throw new Error("Stale execution policy acknowledgement")
    const runtime = this.runtimes.get(this.id(scope.chatId, scope.engine))!
    runtime.state = { ...runtime.state, effective: structuredClone(runtime.state.desired), effectiveRevision: scope.policyRevision, status: runtime.uncertainProcesses ? "partial" : "applied", reason: runtime.uncertainProcesses ? "New calls use the acknowledged permissions. Previously started processes have not confirmed shutdown." : undefined, boundaries: [
      { boundary: "host-dispatch", status: "applied", revision: scope.policyRevision, effectiveFrom: "immediate", generation: scope.generation, turnId: scope.turnId },
      { boundary: "native-runtime", status: "applied", revision: scope.policyRevision, effectiveFrom: "next-turn", generation: scope.generation, nativeSessionId, turnId: scope.turnId },
      ...(runtime.uncertainProcesses ? [{ boundary: "existing-processes" as const, status: "unknown" as const, revision: null, effectiveFrom: "unknown" as const }] : []),
    ] }
    return structuredClone(runtime.state)
  }
  failed(scope: PolicyCallScope, reason: string): ExecutionPolicyState | undefined {
    if (!this.isCurrent(scope)) return
    const runtime = this.runtimes.get(this.id(scope.chatId, scope.engine))!
    runtime.blocked = true
    runtime.hostScope = undefined
    this.revoke(scope.chatId, "Execution policy rejected")
    runtime.state.status = "rejected"
    runtime.state.reason = reason
    runtime.state.boundaries = runtime.state.boundaries.map(b => b.boundary === "native-runtime" ? { ...b, status: "rejected" } : b)
    return structuredClone(runtime.state)
  }
  endTurn(scope: PolicyCallScope) {
    if (!this.isCurrent(scope)) return
    const runtime = this.runtimes.get(this.id(scope.chatId, scope.engine))!
    runtime.turnId = undefined
    runtime.blocked = true
  }
  /** Only host-owned tools use this gate; native permission requests always need a native reply. */
  admit(scope: PolicyCallScope, toolName: string): "allow" | "ask" | "deny" {
    if (!this.isCurrent(scope)) return "deny"
    // Memory governance stays on its independent auto/review control axis.
    if (isMemoryTool(toolName) || isReadOnlyTool(toolName)) return "allow"
    const p = this.runtimes.get(this.id(scope.chatId, scope.engine))!.state.desired
    switch (p.engine) {
      case "pi": return p.toolGate === "read-only" ? "deny" : p.toolGate
      case "opencode":
      case "antigravity": return p.permission
      case "devin":
      case "omp": return "ask"
      case "codex": return p.sandbox === "read-only" ? "deny" : p.approvalPolicy === "never" ? "allow" : "ask"
      case "claude": return p.permissionMode === "dontAsk" ? "deny" : "ask"
    }
  }
}

export function isMemoryTool(name: string): boolean {
  return ["load_memory_detail", "propose_memory"].includes(name) || ["mcp__memory__load_memory_detail", "mcp__memory__propose_memory"].includes(name)
}
export function isReadOnlyTool(name: string): boolean {
  return ["read", "grep", "find", "ls", "glob", "list", "Read", "Grep", "Glob", ...Object.values(HOST_ACTION_TOOL_NAMES)].includes(name)
}
