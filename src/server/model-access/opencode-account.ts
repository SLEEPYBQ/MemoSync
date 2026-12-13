import { homedir } from 'node:os'
import type { ConnectionModel } from '../../shared/model-access'
import { startOpencodeServer, OpencodeLaunchError } from '../opencode-server'
import { requestV2 } from '../opencode-v2'
import { cleanConnectionEnv } from './runtime'
import type { RuntimeEnv } from './legacy'
export { cleanOpencodeProblemDetail } from '../opencode-server'

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined

/** Construct fresh objects: provider keys/options and arbitrary metadata never escape. */
export function whitelistOpencodeProviders(raw: unknown, configuredModel?: unknown): { accountModels: ConnectionModel[]; accountDefaultModel?: string } {
  const data = record(raw)
  const providers = Array.isArray(data.providers) ? data.providers.map(record) : []
  const accountModels: ConnectionModel[] = []
  for (const provider of providers) {
    if (typeof provider.id !== 'string') continue
    for (const [id, value] of Object.entries(record(provider.models))) {
      const model = record(value), limit = record(model.limit), capabilities = record(model.capabilities)
      const contextWindow = positive(limit.context), maxOutputTokens = positive(limit.output)
      const reasoning = typeof model.reasoning === 'boolean' ? model.reasoning : capabilities.reasoning
      const images = typeof model.attachment === 'boolean' ? model.attachment : record(capabilities.input).image
      accountModels.push({ id: `${provider.id}/${typeof model.id === 'string' ? model.id : id}`,
        label: `${typeof provider.name === 'string' ? provider.name : provider.id} / ${typeof model.name === 'string' ? model.name : id}`,
        ...(contextWindow ? { contextWindow } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}),
        ...(typeof reasoning === 'boolean' ? { supportsReasoning: reasoning } : {}),
        ...(typeof images === 'boolean' ? { supportsImages: images } : {}),
      })
    }
  }
  const first = providers.find(provider => typeof provider.id === 'string' && typeof record(data.default)[provider.id] === 'string')
  const fallback = first ? `${first.id}/${record(data.default)[first.id as string]}` : undefined
  return { accountModels, ...(typeof configuredModel === 'string' && configuredModel ? { accountDefaultModel: configuredModel } : fallback ? { accountDefaultModel: fallback } : {}) }
}

/** 2.5.1's /model catalog rows; only enabled, whitelisted fields may escape. */
export function whitelistOpencodeV2Models(raw: unknown, selected: unknown): { accountModels: ConnectionModel[]; accountDefaultModel?: string } {
  const accountModels: ConnectionModel[] = []
  for (const value of Array.isArray(raw) ? raw : []) {
    const row = record(value)
    if (row.enabled !== true || typeof row.providerID !== 'string' || !row.providerID || typeof row.id !== 'string' || !row.id) continue
    const id = row.providerID + '/' + row.id
    const limit = record(row.limit), capabilities = record(row.capabilities)
    const contextWindow = positive(limit.context), maxOutputTokens = positive(limit.output)
    accountModels.push({ id, label: row.providerID + ' / ' + (typeof row.name === 'string' ? row.name : row.id),
      ...(contextWindow ? { contextWindow } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(Array.isArray(capabilities.input) && capabilities.input.includes('image') ? { supportsImages: true } : {}) })
  }
  const selectedRow = record(selected)
  const fallback = typeof selectedRow.providerID === 'string' && typeof selectedRow.id === 'string' ? `${selectedRow.providerID}/${selectedRow.id}` : undefined
  return { accountModels, ...(fallback && accountModels.some(model => model.id === fallback) ? { accountDefaultModel: fallback } : {}) }
}

export type OpencodeAccountResult = ReturnType<typeof whitelistOpencodeProviders> & { problem?: 'account-config-invalid'; problemDetail?: string }
export async function probeOpencodeAccount(executable: string, env: RuntimeEnv, version?: string): Promise<OpencodeAccountResult> {
  const signal = AbortSignal.timeout(8_000)
  let server: Awaited<ReturnType<typeof startOpencodeServer>> | undefined
  try {
    server = await startOpencodeServer({ executable, cwd: env.HOME || homedir(), env: cleanConnectionEnv(env), signal, version })
    if (server.v2) {
      // The catalog is empty until native plugins settle; bound the wait to ~1.5s inside the 8s signal.
      const deadline = Date.now() + 1500
      for (;;) {
        signal.throwIfAborted()
        const [models, selected] = await Promise.all([
          requestV2(server, '/model', signal), requestV2(server, '/model/default', signal).catch(() => ({ data: undefined })),
        ])
        const result = whitelistOpencodeV2Models(models.data, selected.data)
        // Early snapshots can be partial while plugins settle; only a default
        // matching an enabled model proves the catalog is fully visible.
        if (result.accountDefaultModel) return result
        if (Date.now() > deadline) return result.accountModels.length ? result : { accountModels: [], problem: 'account-config-invalid', problemDetail: 'OpenCode returned no enabled models.' }
        await Bun.sleep(50)
      }
    }
    const headers = { Authorization: server.authorization }
    const read = async (path: string) => {
      const response = await fetch(`${server!.url}${path}`, { headers, signal })
      if (!response.ok) throw new Error('OpenCode configuration unavailable')
      return response.json() as Promise<unknown>
    }
    const [providers, config] = await Promise.all([read('/config/providers'), read('/config')])
    return whitelistOpencodeProviders(providers, record(config).model)
  } catch (error) {
    return { accountModels: [], problem: 'account-config-invalid', problemDetail: error instanceof OpencodeLaunchError ? error.problemDetail : 'Unable to load OpenCode account configuration.' }
  } finally { await server?.close() }
}
