import { spawn } from "node:child_process"
import { homedir } from "node:os"
import type { ConnectionModel } from "../../shared/model-access"
import { killProcessTree } from "../process-utils"
import { executableLauncher } from "./launcher"
import { cleanConnectionEnv, type RuntimeEnv } from "./legacy"

const PROBE_TIMEOUT_MS = 10_000
const ANSI_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

function scrubProblemDetail(raw: string, home?: string): string {
  const withoutAnsi = raw.replace(ANSI_ESCAPE, "")
  const homeTrimmed = home?.replace(/[\\/]+$/, "")
  return withoutAnsi
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && line !== "Fetching available models...")
    .map(line => homeTrimmed ? line.replaceAll(homeTrimmed, "~") : line)
    .join("\n")
}

export interface AntigravityAccountResult {
  accountModels: ConnectionModel[]
  accountDefaultModel?: string
  problem?: "account-signed-out" | "account-config-invalid"
  problemDetail?: string
}

/** `agy models` is both the account probe and the catalog: signed-out CLI exits 1 with an explicit sign-in error. */
export function parseAntigravityModels(stdout: string): ConnectionModel[] {
  const models: ConnectionModel[] = []
  const seen = new Set<string>()
  for (const line of stdout.replace(ANSI_ESCAPE, "").split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const [id, label] = trimmed.split(/\t+/, 2).map(part => part?.trim())
    if (!id || !label || seen.has(id) || id.length > 200 || label.length > 300) continue
    seen.add(id)
    models.push({ id, label, supportsReasoning: true, supportsImages: true })
  }
  return models
}

export async function probeAntigravityAccount(executable: string, env: RuntimeEnv): Promise<AntigravityAccountResult> {
  const clean = cleanConnectionEnv(env)
  let child: ReturnType<typeof spawn> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const launcher = await executableLauncher(executable, clean)
    child = spawn(launcher.command, [...launcher.args, "models"], {
      env: clean as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let stdout = "", stderr = ""
    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", chunk => {
      if (stdout.length < 256_000) stdout += chunk.slice(0, 256_000 - stdout.length)
    })
    child.stderr?.on("data", chunk => { stderr = `${stderr}${chunk}`.slice(-16_000) })
    type ProbeOutcome =
      | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
      | { kind: "timeout" }
      | { kind: "error"; error: Error }
    const { promise: outcomePromise, resolve: resolveOutcome } = Promise.withResolvers<ProbeOutcome>()
    let settled = false
    const finish = (result: ProbeOutcome) => {
      if (settled) return
      settled = true
      resolveOutcome(result)
    }
    child.once("error", error => finish({ kind: "error", error }))
    child.once("close", (code, signal) => finish({ kind: "exit", code, signal }))
    timer = setTimeout(() => finish({ kind: "timeout" }), PROBE_TIMEOUT_MS)
    const outcome = await outcomePromise
    if (outcome.kind === "timeout") {
      await killProcessTree(child).catch(() => {})
      return { accountModels: [], problem: "account-config-invalid", problemDetail: "Antigravity model probe timed out." }
    }
    if (outcome.kind === "error") {
      return { accountModels: [], problem: "account-config-invalid", problemDetail: outcome.error.message || "Unable to load Antigravity account models." }
    }
    if (outcome.code !== 0) {
      const detail = scrubProblemDetail(stderr || stdout, env.HOME || env.USERPROFILE || homedir())
      const signedOut = /sign in|authentication required|unauthorized/i.test(detail)
      const fallbackDetail = outcome.signal
        ? `Antigravity model probe terminated by ${outcome.signal}.`
        : "Unable to load Antigravity account models."
      return { accountModels: [], problem: signedOut ? "account-signed-out" : "account-config-invalid", problemDetail: detail || fallbackDetail }
    }
    const accountModels = parseAntigravityModels(stdout)
    if (!accountModels.length) return { accountModels: [], problem: "account-config-invalid", problemDetail: "Antigravity returned no account models." }
    return { accountModels, accountDefaultModel: accountModels[0]!.id }
  } catch (error) {
    return { accountModels: [], problem: "account-config-invalid", problemDetail: error instanceof Error ? error.message : "Unable to load Antigravity account models." }
  } finally {
    if (timer) clearTimeout(timer)
    if (child && child.exitCode === null && !child.killed) await killProcessTree(child).catch(() => {})
  }
}
