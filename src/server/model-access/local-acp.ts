// Local ACP engines (Devin Local, OMP): discovery of the installed CLI's own
// account catalog over the ACP wire. A probe opens one bounded session/new in
// a scratch directory — never a prompt, tool call or permission — and reads the
// reported model configOption verbatim. No provider credentials, no account
// data beyond the model list, and nothing is inferred from CLI model listings.
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ConnectionModel } from "../../shared/model-access"
import type { LocalAcpProvider } from "../../shared/types"
import { terminateAcpProcess } from "../acp-client"
import { AcpSessionConnection } from "../acp-session"
import { createOmpAcpConnection } from "../omp-acp"
import { executableLauncher } from "./launcher"
import { cleanConnectionEnv, type RuntimeEnv } from "./legacy"

export const LOCAL_ACP_PROBE_TIMEOUT_MS = 8_000

type JsonObject = Record<string, unknown>
const record = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {}
const array = (value: unknown): JsonObject[] => Array.isArray(value) ? value.map(record) : []
const text = (value: unknown) => typeof value === "string" ? value : ""
const label = (engine: LocalAcpProvider) => engine === "devin" ? "Devin Local" : "OMP"

/** argv after the launcher: Devin keeps the model in-process, OMP must ask on every approval. */
export const localAcpArgs = (engine: LocalAcpProvider) =>
  engine === "devin" ? ["acp", "--process-model", "in-process"] : ["acp", "--approval-mode", "always-ask"]

/** Account sign-in env only: never leak ambient vendor keys or other CLI settings. */
export function localAcpEnv(base: RuntimeEnv) {
  const env = cleanConnectionEnv(base)
  for (const key of Object.keys(env)) if (/^(DEVIN|OMP)_/i.test(key)) delete env[key]
  return env
}

export interface LocalAcpCatalog {
  accountModels: ConnectionModel[]
  accountDefaultModel?: string
}

/**
 * Read `configOptions[id === 'model']` from a session/new result. Select
 * options may be flat {value,name} entries or groups nesting their own
 * `options`; only exact nonempty value/name pairs are projected — no _meta,
 * no substitutions. A reported currentValue becomes the default only when it
 * is present in the list; malformed configs fail closed.
 */
export function localAcpCatalog(result: Record<string, unknown>): LocalAcpCatalog {
  const modelConfig = array(result.configOptions).find(option => text(option.id) === "model")
  if (!modelConfig) return { accountModels: [] }
  const seen = new Set<string>()
  const accountModels: ConnectionModel[] = []
  const collect = (options: unknown) => {
    for (const option of array(options)) {
      if (!text(option.value) && Array.isArray(option.options)) { collect(option.options); continue }
      const value = text(option.value).trim()
      const name = text(option.name).trim()
      if (!value || seen.has(value)) continue
      seen.add(value)
      accountModels.push({ id: value, ...(name ? { label: name } : {}) })
    }
  }
  collect(modelConfig.options)
  const current = text(modelConfig.currentValue).trim()
  return { accountModels, ...(current && seen.has(current) ? { accountDefaultModel: current } : {}) }
}

export interface LocalAcpAccountResult {
  accountModels: ConnectionModel[]
  accountDefaultModel?: string
  problem?: "account-signed-out" | "account-config-invalid"
  problemDetail?: string
}

/**
 * The account probe: initialize + session/new in a throwaway cwd, read the
 * model configOption, close. Bounded to 8s end-to-end; stderr is drained but
 * never surfaced; only the scratch directory this probe created is removed.
 */
export async function probeLocalAcpAccount(engine: LocalAcpProvider, path: string, base: RuntimeEnv): Promise<LocalAcpAccountResult> {
  const name = label(engine)
  const env = localAcpEnv(base)
  const signal = AbortSignal.timeout(LOCAL_ACP_PROBE_TIMEOUT_MS)
  let dir: string | undefined
  let child: ChildProcess | undefined
  try {
    dir = await realpath(await mkdtemp(join(tmpdir(), `memosync-${engine}-probe-`)))
    const launcher = await executableLauncher(await realpath(path), env)
    child = spawn(launcher.command, [...launcher.args, ...localAcpArgs(engine)], {
      shell: false, detached: process.platform !== "win32", windowsHide: true,
      cwd: dir, env, stdio: "pipe",
    })
    // A full stderr pipe can stall the child; the contents are never exposed.
    child.stderr?.resume()
    const connection = engine === "omp"
      ? createOmpAcpConnection(child, async () => false)
      : new AcpSessionConnection(child, name)
    try {
      const initialized = await connection.initialize(signal)
      const created = await connection.request("session/new", { cwd: dir, mcpServers: [] }, LOCAL_ACP_PROBE_TIMEOUT_MS, signal)
      const sessionId = text(created.sessionId)
      if (!sessionId) {
        return { accountModels: [], problem: "account-config-invalid", problemDetail: `${name} did not return a session.` }
      }
      if (initialized.capabilities.close) {
        await connection.request("session/close", { sessionId }, 300, signal).catch(() => {})
      }
      const catalog = localAcpCatalog(created)
      if (!catalog.accountModels.length) {
        return { accountModels: [], problem: "account-signed-out", problemDetail: `${name} returned no account models.` }
      }
      if (!catalog.accountDefaultModel) {
        return { accountModels: [], problem: "account-config-invalid", problemDetail: `${name} reported no current model.` }
      }
      return catalog
    } finally {
      connection.fail(new Error(`${name} probe finished`))
      await terminateAcpProcess(connection).catch(() => {})
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : ""
    const timedOut = signal.aborted || /timed out|aborted/i.test(message)
    return { accountModels: [], problem: "account-config-invalid", problemDetail: `${name} ACP probe ${timedOut ? "timed out" : "failed"}.` }
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
