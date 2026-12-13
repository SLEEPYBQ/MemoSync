// Isolated memory analysis for local ACP engines (devin, omp): a separately
// disclosed, default-OFF, user-selected model that reviews and audits memory
// WITHOUT tools, workspace access or the engine's session. The grant is
// pinned to a connection identity (endpoint protocol + base URL + model) and
// re-verified live before and after every awaited call, so a changed or
// revoked setting can never silently retarget an in-flight analysis.
//
// The ACP CLI itself still never receives credentials, memory candidates,
// branches or unselected memories — this transport only ever talks to the
// chosen endpoint.

import { completeSimple } from "@earendil-works/pi-ai/compat"
import type { AssistantMessage, Message } from "@earendil-works/pi-ai"
import { memoryAnalysisTarget, type MemoryAnalysisTarget } from "../../shared/model-access"
import type { LocalAcpProvider } from "../../shared/types"
import { buildRegistryModel } from "../pi-agent"
import { connectionNeedsKey, getModelAccessService } from "../model-access/service"

export interface IsolatedAnalysis {
  readonly target: MemoryAnalysisTarget
  /** Throws a sanitized error when the grant no longer matches live settings. */
  assertCurrent(): void
  complete(messages: Message[], signal: AbortSignal): Promise<AssistantMessage>
}

const REVOKED = "memory-analysis-revoked"
const FAILED = "memory-analysis-failed"

/** The saved grant object as the service sees it right now; undefined = no valid grant. */
function currentTarget(engine: LocalAcpProvider): MemoryAnalysisTarget | undefined {
  const service = getModelAccessService()
  if (!service) return
  const setup = service.setup(engine)
  if (setup.localAcpEnabled !== true || !setup.memoryAnalysis) return
  const status = service.getSnapshot().engines[engine]
  if (!status?.ready) return
  const connection = service.connection(setup.memoryAnalysis.connectionId)
  if (!connection || connection.readOnly) return
  const rebuilt = memoryAnalysisTarget(connection, setup.memoryAnalysis.model)
  const saved = setup.memoryAnalysis
  if (!rebuilt || rebuilt.protocol !== saved.protocol || rebuilt.baseUrl !== saved.baseUrl) return
  return saved
}

/**
 * The explicitly configured analysis model for this local engine, or
 * undefined. Never falls back to the Model Registry default or another
 * engine's connection.
 */
export function isolatedAnalysisFor(engine: LocalAcpProvider): IsolatedAnalysis | undefined {
  const owner = getModelAccessService()
  const target = currentTarget(engine)
  if (!owner || !target) return
  return {
    target,
    assertCurrent() {
      // Identity, not values: revoke + re-enable with the same choice is a
      // NEW grant — an in-flight request must never ride it. Secrets are
      // never compared.
      if (getModelAccessService() !== owner || currentTarget(engine) !== target) throw new Error(REVOKED)
    },
    async complete(messages, signal) {
      this.assertCurrent()
      signal.throwIfAborted()
      const connection = owner.connection(target.connectionId)
      if (!connection) throw new Error(REVOKED)
      // A stored key must still exist — including for loopback endpoints where
      // no key is strictly required; credential failures surface as the one
      // fixed revocation message, never the underlying store error.
      let key: string | undefined
      try {
        key = await owner.getKey(target.connectionId)
      } catch {
        throw new Error(REVOKED)
      }
      if ((connection.keySource === "stored" || connectionNeedsKey(connection)) && !key) throw new Error(REVOKED)
      this.assertCurrent()
      const card = connection.models.find(item => item.id === target.model)
      const model = buildRegistryModel(
        { provider: "custom", protocol: target.protocol, baseUrl: target.baseUrl, apiKey: key || "no-key", contextWindow: card?.contextWindow, maxOutputTokens: card?.maxOutputTokens },
        target.model,
      )
      let reply: AssistantMessage
      try {
        reply = await completeSimple(model, { messages }, { apiKey: key || "no-key", signal, maxRetries: 0 })
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof Error && (error.message === REVOKED || error.message === FAILED)) throw error
        throw new Error(FAILED)
      }
      signal.throwIfAborted()
      this.assertCurrent()
      if (reply.stopReason !== "stop") throw new Error(FAILED)
      if (reply.content.some(block => block.type === "toolCall")) throw new Error(FAILED)
      if (!reply.content.some(block => block.type === "text" && block.text.trim())) throw new Error(FAILED)
      return reply
    },
  }
}
