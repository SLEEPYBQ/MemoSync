import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { executableLauncher } from "../model-access/launcher"
import type { EngineRuntime } from "../model-access/runtime"
import { killProcessTree } from "../process-utils"

const ANSI_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const MAX_STDERR_CHARS = 4096

/** Session-only Antigravity CLI settings enforced via `--settings <file>`.
 * Strict tool permission + wildcard deny rules + non-workspace isolation ensure
 * neither saved user allow rules nor auto/accept-edits modes can run tools.
 */
export const ANTIGRAVITY_BRANCH_SETTINGS = {
  agentMode: "",
  toolPermission: "strict",
  allowNonWorkspaceAccess: false,
  permissions: {
    allow: [],
    ask: [],
    deny: [
      "read_file(*)",
      "write_file(*)",
      "command(*)",
      "read_url(*)",
      "execute_url(*)",
      "mcp(*)",
    ],
  },
} as const

/** Cross-platform PreToolUse hook command that explicitly denies every tool,
 * including tools without static permission resources (e.g. search_web, schedule).
 */
export function antigravityBranchDenyHookCommand(platform: NodeJS.Platform = process.platform): string {
  const payload = JSON.stringify({
    decision: "deny",
    reason: "Memory branches may not execute tools.",
  })
  if (platform === "win32") {
    const script = [
      "$OutputEncoding=[Text.UTF8Encoding]::new($false)",
      "[Console]::OutputEncoding=$OutputEncoding",
      `[Console]::WriteLine('${payload.replaceAll("'", "''")}')`,
    ].join("; ")
    return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`
  }
  return `printf '%s\\n' '${payload.replaceAll("'", "'\"'\"'")}'`
}

export function antigravityBranchHooksConfig(platform: NodeJS.Platform = process.platform) {
  return {
    "memosync-branch-deny-all": {
      PreToolUse: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command: antigravityBranchDenyHookCommand(platform),
              timeout: 30,
            },
          ],
        },
      ],
    },
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function canonicalPath(value: string): string {
  let resolved: string
  try {
    resolved = (realpathSync.native ?? realpathSync)(value)
  } catch {
    resolved = resolve(value)
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function cleanStderr(raw: string): string {
  return raw.replace(ANSI_ESCAPE, "").trim()
}

export interface AntigravityBranchAskParams {
  runtime: EngineRuntime
  model: string
  prompt: string
  parentSessionToken: string | null
  resumeSessionToken: string | null
  signal: AbortSignal
  maxTurns: number
  maxToolCalls: number
  onRequestStart?: () => void
  onBudgetError: (reason: string) => Error
}

export interface AntigravityBranchAskResult {
  sessionToken: string
  text: string
}

interface PendingTurn {
  resolve: (result: AntigravityBranchAskResult) => void
  reject: (error: Error) => void
  assistantText: string
  lastAssistantStepIndex: number | null
  observedSteps: Set<string>
  visibleSteps: number
  toolCalls: number
  maxTurns: number
  maxToolCalls: number
  onBudgetError: (reason: string) => Error
}

interface PendingInit {
  resolve: (sessionToken: string) => void
  reject: (error: Error) => void
}

/**
 * Isolated headless Antigravity stream-json process for memory analysis branches.
 * Runs in an empty ephemeral workspace with `--settings` strict deny-all rules,
 * `--disable-slash-commands`, `--sandbox`, a workspace PreToolUse deny-all hook,
 * and fail-closed verification of `init.permission_mode === "strict"` before
 * any prompt is sent to stdin.
 */
export class AntigravityBranchProcess {
  private readonly spawnFn: typeof spawn
  private tempRoot: string | null = null
  private workspaceDir: string | null = null
  private expectedWorkspace: string | null = null
  private settingsPath: string | null = null
  private child: ChildProcess | null = null
  private activeSessionToken: string | null = null
  private parentSessionToken: string | null = null
  private expectedResumeToken: string | null = null
  private stdoutBuffer = ""
  private stderrTail = ""
  private pendingInit: PendingInit | null = null
  private pendingTurn: PendingTurn | null = null
  private stopPromise: Promise<void> | null = null
  private disposed = false

  constructor(spawnFn: typeof spawn = spawn) {
    this.spawnFn = spawnFn
  }

  private ensureIsolatedWorkspace(): { workspaceDir: string; settingsPath: string } {
    if (this.workspaceDir && this.settingsPath) {
      return { workspaceDir: this.workspaceDir, settingsPath: this.settingsPath }
    }
    const root = mkdtempSync(join(tmpdir(), "memosync-agy-branch-"))
    try {
      const workspaceDir = join(root, "workspace")
      const settingsPath = join(root, "settings.json")
      mkdirSync(join(workspaceDir, ".agents"), { recursive: true })
      writeFileSync(settingsPath, JSON.stringify(ANTIGRAVITY_BRANCH_SETTINGS), { mode: 0o600 })
      writeFileSync(join(workspaceDir, ".agents", "hooks.json"), JSON.stringify(antigravityBranchHooksConfig()), { mode: 0o600 })
      this.tempRoot = root
      this.workspaceDir = workspaceDir
      this.expectedWorkspace = canonicalPath(workspaceDir)
      this.settingsPath = settingsPath
      return { workspaceDir, settingsPath }
    } catch (error) {
      rmSync(root, { recursive: true, force: true })
      throw error
    }
  }

  private rejectPending(error: Error): void {
    const init = this.pendingInit
    this.pendingInit = null
    init?.reject(error)
    const turn = this.pendingTurn
    this.pendingTurn = null
    turn?.reject(error)
  }

  async stopProcess(): Promise<void> {
    const child = this.child
    if (!child) {
      await this.stopPromise
      return
    }
    this.child = null
    this.activeSessionToken = null
    this.stdoutBuffer = ""
    this.stderrTail = ""
    const closed = child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>(resolve => {
          let done = false
          const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve() } }
          const timer = setTimeout(finish, 3000)
          timer.unref?.()
          child.once("close", finish)
          child.once("exit", finish)
        })
    const stop = (async () => {
      try { child.stdin?.end() } catch {}
      if (child.exitCode === null && child.signalCode === null) {
        await killProcessTree(child).catch(() => {})
      }
      await closed
    })()
    const tracked = this.stopPromise
      ? this.stopPromise.then(() => stop, () => stop)
      : stop
    this.stopPromise = tracked.finally(() => {
      if (this.stopPromise === tracked) this.stopPromise = null
    })
    await this.stopPromise
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.rejectPending(new Error("Memory branch disposed"))
    try {
      await this.stopProcess()
    } finally {
      const root = this.tempRoot
      this.tempRoot = null
      this.workspaceDir = null
      this.expectedWorkspace = null
      this.settingsPath = null
      if (root) {
        try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
      }
    }
  }

  private failAndStop(error: Error): void {
    this.rejectPending(error)
    void this.stopProcess()
  }

  private handleLine(rawLine: string): void {
    const trimmed = rawLine.trim()
    if (!trimmed) return
    let parsed: Record<string, unknown>
    try {
      parsed = record(JSON.parse(trimmed))
    } catch {
      return
    }
    const event = typeof parsed.event === "string" ? parsed.event : ""
    if (event === "init") {
      const init = record(parsed.init)
      const permissionMode = typeof init.permission_mode === "string" ? init.permission_mode : ""
      if (permissionMode !== "strict") {
        this.failAndStop(new Error(`Antigravity memory branch did not confirm strict tool isolation (permission_mode=${permissionMode || "missing"})`))
        return
      }
      if (typeof init.cwd !== "string" || !init.cwd.trim() || !this.expectedWorkspace || canonicalPath(init.cwd) !== this.expectedWorkspace) {
        this.failAndStop(new Error("Antigravity memory branch did not confirm its isolated workspace"))
        return
      }
      const conversationId = typeof parsed.conversation_id === "string" ? parsed.conversation_id.trim() : ""
      if (!conversationId) {
        this.failAndStop(new Error("Memory branch did not return a resumable Antigravity session identifier"))
        return
      }
      if (this.parentSessionToken && conversationId === this.parentSessionToken) {
        this.failAndStop(new Error("Memory branch did not obtain an independent Antigravity session"))
        return
      }
      if (this.expectedResumeToken && conversationId !== this.expectedResumeToken) {
        this.failAndStop(new Error("Memory branch unexpectedly changed session identifier"))
        return
      }
      this.activeSessionToken = conversationId
      const waiter = this.pendingInit
      this.pendingInit = null
      waiter?.resolve(conversationId)
      return
    }

    if (event === "step_update") {
      const turn = this.pendingTurn
      if (!turn) return
      const step = record(parsed.step_update)
      const stepType = typeof step.step_type === "string" ? step.step_type : ""
      const state = typeof step.state === "string" ? step.state : ""
      const stepIndex = typeof step.step_index === "number" ? step.step_index : null
      if (stepType === "agent_response") {
        if (stepIndex !== null && stepIndex !== turn.lastAssistantStepIndex) {
          turn.lastAssistantStepIndex = stepIndex
          turn.assistantText = ""
        }
        if (typeof step.text_delta === "string") {
          turn.assistantText += step.text_delta
        }
        if (state === "DONE") {
          const key = stepIndex !== null ? `assistant:${stepIndex}` : `assistant:anon:${turn.visibleSteps}`
          if (!turn.observedSteps.has(key)) {
            turn.observedSteps.add(key)
            turn.visibleSteps += 1
          }
        }
      } else if (stepType === "tool") {
        const key = stepIndex !== null ? `tool:${stepIndex}` : `tool:anon:${turn.toolCalls}`
        if (!turn.observedSteps.has(key)) {
          turn.observedSteps.add(key)
          turn.visibleSteps += 1
          turn.toolCalls += 1
        }
        if (turn.toolCalls > turn.maxToolCalls) {
          this.failAndStop(turn.onBudgetError(`Memory branch exceeded its ${turn.maxToolCalls}-tool-call budget`))
          return
        }
      }
      if (turn.visibleSteps > turn.maxTurns) {
        this.failAndStop(turn.onBudgetError(`Memory branch exceeded its ${turn.maxTurns}-step observable Antigravity budget`))
      }
      return
    }

    if (event === "result") {
      const payload = parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result)
        ? parsed.result as Record<string, unknown>
        : parsed
      const status = typeof payload.status === "string" ? payload.status : ""
      const errorMessage = typeof payload.error === "string" ? payload.error.trim() : ""
      if (this.pendingInit) {
        const reason = errorMessage || status || "Antigravity memory branch failed before strict init"
        this.failAndStop(new Error(`Antigravity memory branch failed to start: ${reason}`))
        return
      }
      const turn = this.pendingTurn
      if (!turn) return
      this.pendingTurn = null
      if (status !== "SUCCESS") {
        turn.reject(new Error(`Memory branch failed: ${errorMessage || status || "error"}`))
        return
      }
      const resultConversationId = typeof payload.conversation_id === "string" && payload.conversation_id.trim()
        ? payload.conversation_id.trim()
        : this.activeSessionToken ?? ""
      if (!resultConversationId) {
        turn.reject(new Error("Memory branch did not return a resumable Antigravity session identifier"))
        return
      }
      if (this.parentSessionToken && resultConversationId === this.parentSessionToken) {
        turn.reject(new Error("Memory branch did not obtain an independent Antigravity session"))
        return
      }
      if (this.activeSessionToken && resultConversationId !== this.activeSessionToken) {
        turn.reject(new Error("Memory branch unexpectedly changed session identifier"))
        return
      }
      this.activeSessionToken = resultConversationId
      const responseText = typeof payload.response === "string" && payload.response.trim()
        ? payload.response
        : turn.assistantText
      turn.resolve({ sessionToken: resultConversationId, text: responseText })
    }
  }

  private async ensureProcess(params: AntigravityBranchAskParams): Promise<string> {
    if (this.disposed) throw new Error("Memory branch disposed")
    params.signal.throwIfAborted()
    if (this.child && this.child.exitCode === null && !this.child.killed && this.activeSessionToken) {
      return this.activeSessionToken
    }
    await this.stopProcess()
    params.signal.throwIfAborted()
    if (this.disposed) throw new Error("Memory branch disposed")

    const executablePath = params.runtime.executable.path
    if (!executablePath) throw new Error("Antigravity CLI executable is unavailable")

    const { workspaceDir, settingsPath } = this.ensureIsolatedWorkspace()
    const env: NodeJS.ProcessEnv = { ...params.runtime.env, RIPGREP_CONFIG_PATH: "" }
    const launcher = params.runtime.launcher ?? await executableLauncher(executablePath, env)
    params.signal.throwIfAborted()
    if (this.disposed) throw new Error("Memory branch disposed")

    this.parentSessionToken = params.parentSessionToken
    this.expectedResumeToken = params.resumeSessionToken
    this.stdoutBuffer = ""
    this.stderrTail = ""

    const args = [
      ...launcher.args,
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--disable-slash-commands",
      "--sandbox",
      "--settings", settingsPath,
      ...(params.model.trim() ? ["--model", params.model.trim()] : []),
      ...(params.resumeSessionToken ? ["--conversation", params.resumeSessionToken] : []),
    ]

    const child = this.spawnFn(launcher.command, args, {
      cwd: workspaceDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    this.child = child

    const initPromise = new Promise<string>((resolveInit, rejectInit) => {
      this.pendingInit = { resolve: resolveInit, reject: rejectInit }
    })

    child.stdin?.on("error", () => {})
    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_CHARS)
    })
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      if (this.child !== child) return
      this.stdoutBuffer += chunk
      let nl: number
      while ((nl = this.stdoutBuffer.indexOf("\n")) !== -1) {
        const line = this.stdoutBuffer.slice(0, nl)
        this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1)
        this.handleLine(line)
      }
    })
    child.once("error", error => {
      if (this.child === child) this.child = null
      this.rejectPending(error instanceof Error ? error : new Error(String(error)))
    })
    child.once("close", (code, sig) => {
      if (this.child === child) {
        if (this.stdoutBuffer.trim()) {
          const remainder = this.stdoutBuffer
          this.stdoutBuffer = ""
          this.handleLine(remainder)
        }
        this.child = null
      }
      const detail = cleanStderr(this.stderrTail)
      if (this.pendingInit) {
        const reason = detail || `exit ${code ?? sig ?? "unknown"}`
        this.rejectPending(new Error(`Antigravity memory branch exited before strict init (${reason})`))
      } else if (this.pendingTurn) {
        const reason = detail || `exit ${code ?? sig ?? "unknown"}`
        this.rejectPending(new Error(`Antigravity memory branch ended unexpectedly (${reason})`))
      }
    })

    return await initPromise
  }

  async ask(params: AntigravityBranchAskParams): Promise<AntigravityBranchAskResult> {
    const onAbort = () => {
      const reason = params.signal.reason instanceof Error
        ? params.signal.reason
        : new Error(String(params.signal.reason ?? "Memory branch aborted"))
      this.failAndStop(reason)
    }
    params.signal.addEventListener("abort", onAbort, { once: true })
    try {
      await this.ensureProcess(params)
      params.signal.throwIfAborted()
      const child = this.child
      if (!child?.stdin || child.exitCode !== null || child.killed) {
        throw new Error("Antigravity memory branch process is unavailable")
      }
      params.onRequestStart?.()
      const turnPromise = new Promise<AntigravityBranchAskResult>((resolveTurn, rejectTurn) => {
        this.pendingTurn = {
          resolve: resolveTurn,
          reject: rejectTurn,
          assistantText: "",
          lastAssistantStepIndex: null,
          observedSteps: new Set(),
          visibleSteps: 0,
          toolCalls: 0,
          maxTurns: params.maxTurns,
          maxToolCalls: params.maxToolCalls,
          onBudgetError: params.onBudgetError,
        }
      })
      const payload = JSON.stringify({ event: "user", message: { content: params.prompt } }) + "\n"
      try {
        child.stdin.write(payload, err => {
          if (err) this.failAndStop(err)
        })
      } catch (err) {
        this.failAndStop(err instanceof Error ? err : new Error(String(err)))
      }
      return await turnPromise
    } finally {
      params.signal.removeEventListener("abort", onAbort)
    }
  }
}
