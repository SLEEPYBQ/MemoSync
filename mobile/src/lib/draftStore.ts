import * as Crypto from "expo-crypto"
import * as SecureStore from "expo-secure-store"
import {
  EMPTY_DRAFT_STATE,
  MAX_DRAFT_STORAGE_CHUNKS,
  MAX_SECURE_STORE_DRAFT_BYTES,
  hashExactString,
  isDraftStateEmpty,
  mergeHydratedDraftState,
  parsePersistedDraftState,
  registerClientRequestIdGenerator,
  serializePersistedDraftState,
  splitStringByUtf8Bytes,
  utf8ByteLength,
  type PersistedDraftState,
} from "./chatState"

// Wire native CSPRNG UUIDv4 generation on Hermes (where `globalThis.crypto` is absent).
registerClientRequestIdGenerator(() => Crypto.randomUUID())

/**
 * Per-chat draft, in-flight send, pending dequeue-restore, and retry-key persistence.
 *
 * - Keeps an in-memory map for synchronous navigation across screens and notifies
 *   mounted subscribers so unmounted send/dequeue completions never clobber newer drafts.
 * - Serializes all `expo-secure-store` operations per chat via promise chains so
 *   rapid save -> clear transitions and multi-chunk writes can never interleave.
 * - Chunks serialized payloads exceeding the ~1,900-byte single-entry SecureStore
 *   ceiling. A send and its retry use a separate budget from the composer
 *   but share its atomic chunk manifest, so neither can evict the other.
 * - Debounces keystroke persistence while flushing immediately on send/blur/unmount.
 * - Maintains a compact index key so `hostStore.forget()` purges every user draft
 *   (and every chunk) from RAM and the OS Keychain/Keystore on device unpair or token revocation.
 */

export interface DraftStorageBackend {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
  deleteItemAsync(key: string): Promise<void>
}

const SECURE_STORE_PREFIX = "memosync.draft."
const INDEX_KEY = "memosync.draft._index"
const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
}
const KEYSTROKE_DEBOUNCE_MS = 250
const MAX_INDEXED_CHATS = 40
// One ordinary draft, one recoverable send, and a chunk for the request ID,
// snapshot cursor and other metadata. Both slots are committed together.
const MAX_RECORD_CHUNKS = 2 * MAX_DRAFT_STORAGE_CHUNKS + 1

type DraftWritePlan =
  | { kind: "single"; payload: string }
  | { kind: "chunked"; chunks: string[]; length: number; checksum: string }

type StoragePlan = DraftWritePlan
  | { kind: "delete" }
  | { kind: "merge_over_prior_draft"; state: PersistedDraftState; requireRecovery: boolean }

type ChunkMetadata = { gen: string | null; count: number }
type ChunkManifest = ChunkMetadata & { length: number; checksum?: string }

const defaultStorageBackend: DraftStorageBackend = {
  getItemAsync: (key) => SecureStore.getItemAsync(key, SECURE_STORE_OPTIONS),
  setItemAsync: (key, value) => SecureStore.setItemAsync(key, value, SECURE_STORE_OPTIONS),
  deleteItemAsync: (key) => SecureStore.deleteItemAsync(key, SECURE_STORE_OPTIONS),
}

let storageBackend: DraftStorageBackend = defaultStorageBackend

const memoryDrafts = new Map<string, PersistedDraftState>()
const mutationVersions = new Map<string, number>()
const clearVersions = new Map<string, number>()
const hydrations = new Map<string, Promise<PersistedDraftState | null>>()
const listeners = new Map<string, Set<(state: PersistedDraftState) => void>>()
const activeInFlightSends = new Map<string, string>()
const activeDequeues = new Map<string, Set<string>>()
const persistedChunks = new Map<string, ChunkMetadata | null>()
const keyQueues = new Map<string, Promise<void>>()
const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
let wipeEpoch = 0
let wipePromise: Promise<void> | null = null
let indexedChatIdsCache: string[] | null = null

export function secureStoreKeyForDraft(chatId: string): string {
  const encoded = chatId.replace(/[^a-zA-Z0-9._-]/g, (ch) => `_${ch.charCodeAt(0).toString(16)}_`)
  return `${SECURE_STORE_PREFIX}${encoded}`
}

export function secureStoreChunkKeyForDraft(chatId: string, chunkIndex: number): string {
  return chunkKeyForBaseKey(secureStoreKeyForDraft(chatId), chunkIndex, null)
}

function chunkKeyForBaseKey(baseKey: string, chunkIndex: number, gen: string | null): string {
  return gen === null ? `${baseKey}.c${chunkIndex}` : `${baseKey}.g${gen}.c${chunkIndex}`
}

function parseChunkManifest(raw: string | null): ChunkManifest | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.v === "chunks" &&
      typeof parsed.n === "number" &&
      Number.isInteger(parsed.n) &&
      parsed.n >= 1 &&
      parsed.n <= MAX_RECORD_CHUNKS &&
      typeof parsed.l === "number" &&
      Number.isInteger(parsed.l) &&
      parsed.l > 0 &&
      (parsed.g === undefined ||
        (typeof parsed.g === "string" && /^[a-zA-Z0-9_-]+$/.test(parsed.g) && typeof parsed.h === "string")) &&
      (parsed.h === undefined || typeof parsed.h === "string")
    ) {
      return {
        gen: typeof parsed.g === "string" ? parsed.g : null,
        count: parsed.n,
        length: parsed.l,
        checksum: typeof parsed.h === "string" ? parsed.h : undefined,
      }
    }
  } catch {
    // Not a chunk manifest.
  }
  return null
}

function fitsDraftBudget(payload: string, bytes = utf8ByteLength(payload)): boolean {
  const limit = MAX_SECURE_STORE_DRAFT_BYTES * MAX_DRAFT_STORAGE_CHUNKS
  if (bytes > limit) return false
  // Splitting on a code point can leave up to three unused bytes per boundary.
  return bytes <= limit - 3 * (MAX_DRAFT_STORAGE_CHUNKS - 1)
    || splitStringByUtf8Bytes(payload, MAX_SECURE_STORE_DRAFT_BYTES).length <= MAX_DRAFT_STORAGE_CHUNKS
}

function fitsAsDraft(content: string): boolean {
  return content.length <= MAX_DRAFT_STORAGE_CHUNKS * MAX_SECURE_STORE_DRAFT_BYTES
    && fitsDraftBudget(serializePersistedDraftState({ ...EMPTY_DRAFT_STATE, draft: content })!)
}

function planForStorable(
  state: PersistedDraftState,
  payload = serializePersistedDraftState(state),
): DraftWritePlan | null {
  if (!payload) return null
  let bytes = utf8ByteLength(payload)
  let limit = MAX_DRAFT_STORAGE_CHUNKS
  if (!fitsDraftBudget(payload, bytes)) {
    // A retry can move from in-flight to the composer or a parked entry on
    // restart. Keep its budget through those transitions, not just until ACK.
    const retryingDraft = state.pendingRetry?.content && state.pendingRetry.content === state.draft.trim()
    const parkedRetries = state.parkedDrafts?.some(item => item.retry)
    if (!state.inFlightSend && !retryingDraft && !parkedRetries) return null
    if (retryingDraft && !fitsAsDraft(state.draft)) return null
    const ordinary = serializePersistedDraftState({
      ...EMPTY_DRAFT_STATE,
      draft: retryingDraft ? "" : state.draft,
      parkedDrafts: parkedRetries ? state.parkedDrafts?.filter(item => !item.retry) : state.parkedDrafts,
      pendingDequeueRestore: state.pendingDequeueRestore,
    })
    if (ordinary && !fitsDraftBudget(ordinary)) return null
    // Hash only text that could not have been saved even as a standalone
    // draft. Extra metadata or a second draft must never cause a downgrade.
    const content = state.inFlightSend?.content.trim()
    if (content && !fitsAsDraft(content)) {
      payload = serializePersistedDraftState(state, "compact")
      if (!payload) return null
      bytes = utf8ByteLength(payload)
    }
    limit = MAX_RECORD_CHUNKS
    if (bytes > limit * MAX_SECURE_STORE_DRAFT_BYTES) return null
  }
  if (bytes <= MAX_SECURE_STORE_DRAFT_BYTES) return { kind: "single", payload }
  const chunks = splitStringByUtf8Bytes(payload, MAX_SECURE_STORE_DRAFT_BYTES)
  return chunks.length > limit
    ? null
    : { kind: "chunked", chunks, length: payload.length, checksum: hashExactString(payload) }
}

function prepareStoragePlan(state: PersistedDraftState, requireRecovery = false): StoragePlan | null {
  if (isDraftStateEmpty(state)) return { kind: "delete" }
  return planForStorable(state) ?? { kind: "merge_over_prior_draft", state, requireRecovery }
}

function planOverPriorDraft(
  state: PersistedDraftState,
  requireRecovery: boolean,
  diskPayload: string | null,
): DraftWritePlan | "delete" | "retained" | "failed" {
  // Only an oversized edit may fall back to older composer text. If the
  // recovery data itself cannot fit, leave the previous transaction intact.
  const refused = requireRecovery ? "failed" : "retained"
  if (!state.draft) return refused
  const disk = parsePersistedDraftState(diskPayload)
  if (disk?.pendingDequeueRestore?.content === state.draft && !state.pendingDequeueRestore) return refused
  const draft = disk?.draft ?? ""
  const priorRetry = disk?.pendingRetry
  const matchingPriorRetry = draft && !state.pendingRetry && priorRetry &&
    (!priorRetry.content || priorRetry.content === draft.trim()) ? priorRetry : null
  const merged: PersistedDraftState = {
    ...state,
    draft,
    pendingRetry: state.pendingRetry ?? matchingPriorRetry,
    sendError: state.sendError ?? (matchingPriorRetry ? disk?.sendError ?? null : null),
  }
  if (isDraftStateEmpty(merged)) return requireRecovery ? "failed" : "delete"
  const payload = serializePersistedDraftState(merged)
  if (!requireRecovery && payload === diskPayload) return "retained"
  return planForStorable(merged, payload) ?? refused
}

function bumpMutationVersion(chatId: string): void {
  mutationVersions.set(chatId, (mutationVersions.get(chatId) ?? 0) + 1)
}

function notifyListeners(chatId: string, state: PersistedDraftState): void {
  const chatListeners = listeners.get(chatId)
  if (!chatListeners) return
  for (const listener of [...chatListeners]) {
    listener(state)
  }
}

function enqueueKeyOp<T>(key: string, op: () => Promise<T>): Promise<T> {
  const previous = keyQueues.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(op)
  const tracked = run.then(
    () => undefined,
    () => undefined,
  )
  const cleanup = tracked.finally(() => {
    if (keyQueues.get(key) === cleanup) {
      keyQueues.delete(key)
    }
  })
  keyQueues.set(key, cleanup)
  return run
}

async function readIndexUnlocked(): Promise<readonly string[]> {
  if (indexedChatIdsCache !== null) return indexedChatIdsCache
  const raw = await storageBackend.getItemAsync(INDEX_KEY)
  try {
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        const cleaned = parsed.filter((item): item is string => typeof item === "string" && item.length > 0)
        indexedChatIdsCache = cleaned
        return cleaned
      }
    }
  } catch {
    // Corrupt index — treat as empty.
  }
  indexedChatIdsCache = []
  return indexedChatIdsCache
}

async function detectExistingChunksUnlocked(key: string): Promise<ChunkMetadata | null> {
  const known = persistedChunks.get(key)
  if (known !== undefined) return known
  const manifest = parseChunkManifest(await storageBackend.getItemAsync(key))
  persistedChunks.set(key, manifest)
  return manifest
}

async function readDraftPayloadUnlocked(key: string, invalidated: () => boolean): Promise<string | null> {
  if (invalidated()) return null
  const base = await storageBackend.getItemAsync(key)
  if (invalidated()) return null
  const manifest = parseChunkManifest(base)
  persistedChunks.set(key, manifest)
  if (!manifest) return base
  const parts: string[] = []
  for (let i = 0; i < manifest.count; i += 1) {
    const part = await storageBackend.getItemAsync(chunkKeyForBaseKey(key, i, manifest.gen))
    if (part === null || invalidated()) return null
    parts.push(part)
  }
  const joined = parts.join("")
  return joined.length === manifest.length &&
    (manifest.checksum === undefined || manifest.checksum === hashExactString(joined)) ? joined : null
}

async function deleteChunkKeysUnlocked(key: string, chunks: ChunkMetadata): Promise<boolean> {
  let deleted = true
  for (let i = 0; i < chunks.count; i += 1) {
    try {
      await storageBackend.deleteItemAsync(chunkKeyForBaseKey(key, i, chunks.gen))
    } catch {
      deleted = false
    }
  }
  return deleted
}

async function deleteDraftUnlocked(key: string, epoch?: number): Promise<boolean> {
  if (epoch !== undefined && epoch !== wipeEpoch) return false
  try {
    const chunks = await detectExistingChunksUnlocked(key)
    if (epoch !== undefined && epoch !== wipeEpoch) return false
    await storageBackend.deleteItemAsync(key)
    const custom = chunks?.gen && chunks.gen !== "0" && chunks.gen !== "1" ? chunks : null
    let deleted = !custom || await deleteChunkKeysUnlocked(key, custom)
    if (deleted) persistedChunks.delete(key)
    // A crash can leave chunks in either slot that are not referenced by the manifest.
    for (const gen of ["0", "1", null]) {
      if (!await deleteChunkKeysUnlocked(key, { gen, count: gen === null ? MAX_DRAFT_STORAGE_CHUNKS : MAX_RECORD_CHUNKS })) deleted = false
    }
    return deleted
  } catch {
    // Leave the committed chunks intact if removing the base key failed.
    return false
  }
}

async function writeDraftUnlocked(key: string, plan: DraftWritePlan, epoch: number): Promise<boolean> {
  let pending: ChunkMetadata | null = null
  try {
    const previous = await detectExistingChunksUnlocked(key)
    if (epoch !== wipeEpoch) return false
    if (plan.kind === "single") {
      await storageBackend.setItemAsync(key, plan.payload)
      persistedChunks.set(key, null)
    } else {
      // Write to the inactive slot so the previous manifest remains readable until commit.
      const gen = previous?.gen === "0" ? "1" : "0"
      pending = { gen, count: 0 }
      for (const chunk of plan.chunks) {
        if (epoch !== wipeEpoch) return false
        await storageBackend.setItemAsync(chunkKeyForBaseKey(key, pending.count++, gen), chunk)
      }
      if (epoch !== wipeEpoch) return false
      await storageBackend.setItemAsync(key, JSON.stringify({
        v: "chunks", g: gen, n: pending.count, l: plan.length, h: plan.checksum,
      }))
      persistedChunks.set(key, pending)
      pending = null
    }
    if (previous) await deleteChunkKeysUnlocked(key, previous)
    return epoch === wipeEpoch
  } catch {
    return false
  } finally {
    if (pending) await deleteChunkKeysUnlocked(key, pending)
  }
}

async function recordIndexedChatUnlocked(chatId: string, epoch: number): Promise<boolean> {
  if (epoch !== wipeEpoch) return false
  try {
    const list = await readIndexUnlocked()
    if (epoch !== wipeEpoch) return false
    if (list[list.length - 1] === chatId) return true
    const next = list.filter((id) => id !== chatId)
    next.push(chatId)
    const evicted = next.length > MAX_INDEXED_CHATS ? next.splice(0, next.length - MAX_INDEXED_CHATS) : []
    await storageBackend.setItemAsync(INDEX_KEY, JSON.stringify(next))
    indexedChatIdsCache = next
    if (epoch !== wipeEpoch) return false
    for (const evictedId of evicted) {
      const key = secureStoreKeyForDraft(evictedId)
      void enqueueKeyOp(key, async () => {
        if (!indexedChatIdsCache?.includes(evictedId)) await deleteDraftUnlocked(key, epoch)
      })
    }
    return true
  } catch {
    return false
  }
}

async function removeIndexedChatUnlocked(chatId: string, epoch: number): Promise<boolean> {
  try {
    const list = await readIndexUnlocked()
    if (epoch !== wipeEpoch) return false
    const next = list.filter((id) => id !== chatId)
    if (next.length === list.length) return true
    if (next.length > 0) await storageBackend.setItemAsync(INDEX_KEY, JSON.stringify(next))
    else await storageBackend.deleteItemAsync(INDEX_KEY)
    indexedChatIdsCache = next
    return epoch === wipeEpoch
  } catch {
    return false
  }
}

async function enqueueDiskWrite(chatId: string, plan: StoragePlan, epoch = wipeEpoch): Promise<boolean> {
  if (wipePromise) await wipePromise
  if (epoch !== wipeEpoch) return false
  const key = secureStoreKeyForDraft(chatId)
  if (plan.kind === "delete" || plan.kind === "merge_over_prior_draft") {
    // Queue the read/possible delete, then the index update, then the possible write.
    // The first key operation never waits on the index; the second holds the
    // write's place in the key queue without letting a later edit overtake it.
    const resolved = enqueueKeyOp(key, async () => {
      if (epoch !== wipeEpoch) return "failed"
      if (plan.kind === "merge_over_prior_draft") {
        try {
          const raw = await readDraftPayloadUnlocked(key, () => epoch !== wipeEpoch)
          if (epoch !== wipeEpoch) return "failed"
          const outcome = planOverPriorDraft(plan.state, plan.requireRecovery, raw)
          if (outcome !== "delete") return outcome
        } catch {
          return "failed"
        }
      }
      return await deleteDraftUnlocked(key, epoch) ? "deleted" : "failed"
    })
    const indexReady = enqueueKeyOp(INDEX_KEY, async () => {
      const outcome = await resolved
      if (outcome === "failed" || epoch !== wipeEpoch) return false
      if (outcome === "retained") return true
      if (outcome === "deleted") return removeIndexedChatUnlocked(chatId, epoch)
      return recordIndexedChatUnlocked(chatId, epoch)
    })
    if (plan.kind === "delete") return indexReady
    return enqueueKeyOp(key, async () => {
      if (!(await indexReady) || epoch !== wipeEpoch) return false
      const outcome = await resolved
      return typeof outcome === "string" || writeDraftUnlocked(key, outcome, epoch)
    })
  }

  // Register the key before writing draft data so a restart can still find it for wipe.
  const indexed = enqueueKeyOp(INDEX_KEY, () => recordIndexedChatUnlocked(chatId, epoch))
  return enqueueKeyOp(key, async () => {
    if (!(await indexed) || epoch !== wipeEpoch) return false
    return writeDraftUnlocked(key, plan, epoch)
  })
}

function cancelDebounce(chatId: string): void {
  const timer = debounceTimers.get(chatId)
  if (timer) {
    clearTimeout(timer)
    debounceTimers.delete(chatId)
  }
}

export function subscribeDraftState(
  chatId: string,
  listener: (state: PersistedDraftState) => void,
): () => void {
  let set = listeners.get(chatId)
  if (!set) {
    set = new Set()
    listeners.set(chatId, set)
  }
  set.add(listener)
  return () => {
    const current = listeners.get(chatId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) listeners.delete(chatId)
  }
}

export function markInFlightSendActive(chatId: string, clientRequestId: string): void {
  activeInFlightSends.set(chatId, clientRequestId)
}

export function clearInFlightSendActive(chatId: string, clientRequestId?: string): void {
  if (!clientRequestId || activeInFlightSends.get(chatId) === clientRequestId) {
    activeInFlightSends.delete(chatId)
  }
}

export function isInFlightSendActive(chatId: string, clientRequestId?: string): boolean {
  const activeId = activeInFlightSends.get(chatId)
  if (!activeId) return false
  return clientRequestId ? activeId === clientRequestId : true
}

export function markDequeueActive(chatId: string, queuedMessageId: string): void {
  let set = activeDequeues.get(chatId)
  if (!set) {
    set = new Set()
    activeDequeues.set(chatId, set)
  }
  set.add(queuedMessageId)
}

export function clearDequeueActive(chatId: string, queuedMessageId?: string): void {
  if (!queuedMessageId) {
    activeDequeues.delete(chatId)
    return
  }
  const set = activeDequeues.get(chatId)
  if (!set) return
  set.delete(queuedMessageId)
  if (set.size === 0) activeDequeues.delete(chatId)
}

export function isDequeueActive(chatId: string, queuedMessageId: string): boolean {
  return Boolean(activeDequeues.get(chatId)?.has(queuedMessageId))
}

/** An ambiguous dequeue keeps the restore slot reserved until snapshot reconciliation. */
export function hasActiveDequeueRestore(chatId: string): boolean {
  return Boolean(memoryDrafts.get(chatId)?.pendingDequeueRestore)
}

export function getCachedDraftState(chatId: string): PersistedDraftState | null {
  return memoryDrafts.get(chatId) ?? null
}

export async function loadPersistedDraftState(chatId: string): Promise<PersistedDraftState | null> {
  const cached = memoryDrafts.get(chatId)
  if (cached) return cached
  const currentLoad = hydrations.get(chatId)
  if (currentLoad) return currentLoad
  const epoch = wipeEpoch
  const clearVersion = clearVersions.get(chatId)
  const version = mutationVersions.get(chatId)
  const key = secureStoreKeyForDraft(chatId)
  const invalidated = () => epoch !== wipeEpoch || clearVersion !== clearVersions.get(chatId)
  const load = async () => {
    if (wipePromise) await wipePromise
    if (invalidated()) return memoryDrafts.get(chatId) ?? null
    let raw: string | null = null
    try {
      raw = await enqueueKeyOp(key, () => readDraftPayloadUnlocked(key, invalidated))
    } catch {
      // Unavailable or corrupt Keychain entry — leave the live draft alone.
    }
    if (invalidated()) return memoryDrafts.get(chatId) ?? null
    const parsed = parsePersistedDraftState(raw)
    if (!parsed) return memoryDrafts.get(chatId) ?? null
    if (version === mutationVersions.get(chatId)) {
      memoryDrafts.set(chatId, parsed)
      return parsed
    }
    const live = memoryDrafts.get(chatId) ?? EMPTY_DRAFT_STATE
    const merged = mergeHydratedDraftState(live, parsed, {
      inFlightActive: isInFlightSendActive(chatId),
      dequeueActive: Boolean(parsed.pendingDequeueRestore && isDequeueActive(chatId, parsed.pendingDequeueRestore.queuedMessageId)),
    })
    if (merged !== live) savePersistedDraftState(chatId, merged)
    return memoryDrafts.get(chatId) ?? null
  }
  const pending = load().finally(() => {
    if (hydrations.get(chatId) === pending) hydrations.delete(chatId)
  })
  hydrations.set(chatId, pending)
  return pending
}

function saveDraftStateImmediately(chatId: string, state: PersistedDraftState, requireRecovery = false): Promise<boolean> {
  bumpMutationVersion(chatId)
  cancelDebounce(chatId)
  const empty = isDraftStateEmpty(state)
  if (empty) memoryDrafts.delete(chatId)
  else memoryDrafts.set(chatId, state)
  const plan = prepareStoragePlan(state, requireRecovery)
  const write = plan ? enqueueDiskWrite(chatId, plan) : Promise.resolve(false)
  notifyListeners(chatId, empty ? EMPTY_DRAFT_STATE : state)
  return write
}

export function savePersistedDraftState(
  chatId: string,
  state: PersistedDraftState,
  options?: { immediate?: boolean },
): void {
  if (options?.immediate !== false || isDraftStateEmpty(state)) {
    void saveDraftStateImmediately(chatId, state)
    return
  }
  bumpMutationVersion(chatId)
  memoryDrafts.set(chatId, state)
  cancelDebounce(chatId)
  const epoch = wipeEpoch
  const timer = setTimeout(() => {
    if (debounceTimers.get(chatId) !== timer || epoch !== wipeEpoch) return
    debounceTimers.delete(chatId)
    const plan = prepareStoragePlan(state)
    if (plan !== null) void enqueueDiskWrite(chatId, plan, epoch)
  }, KEYSTROKE_DEBOUNCE_MS)
  debounceTimers.set(chatId, timer)
  notifyListeners(chatId, state)
}

/** Update draft state atomically against the live store entry (safe from
 * unmounted components or async callbacks). */
export function updatePersistedDraftState(
  chatId: string,
  updater: (current: PersistedDraftState) => PersistedDraftState,
  options?: { immediate?: boolean },
): PersistedDraftState {
  const current = memoryDrafts.get(chatId) ?? EMPTY_DRAFT_STATE
  const next = updater(current)
  if (next === current) return current
  savePersistedDraftState(chatId, next, options)
  return next
}

/** Publish the RAM update immediately and confirm that the recovery state reached SecureStore. */
export async function updatePersistedDraftStateDurable(
  chatId: string,
  updater: (current: PersistedDraftState) => PersistedDraftState,
): Promise<{ state: PersistedDraftState; persisted: boolean }> {
  const epoch = wipeEpoch
  const state = updater(memoryDrafts.get(chatId) ?? EMPTY_DRAFT_STATE)
  const persisted = await saveDraftStateImmediately(chatId, state, true)
  return { state, persisted: persisted && epoch === wipeEpoch }
}

export function flushPersistedDraftState(chatId: string): void {
  if (!debounceTimers.has(chatId)) return
  cancelDebounce(chatId)
  const plan = prepareStoragePlan(memoryDrafts.get(chatId) ?? EMPTY_DRAFT_STATE)
  if (plan !== null) void enqueueDiskWrite(chatId, plan)
}

export function clearPersistedDraftState(chatId: string): void {
  clearVersions.set(chatId, (clearVersions.get(chatId) ?? 0) + 1)
  hydrations.delete(chatId)
  void saveDraftStateImmediately(chatId, EMPTY_DRAFT_STATE)
}

/** Purge every draft, chunk, and retry key from RAM and OS Keychain (e.g. on device unpair). */
export async function clearAllPersistedDrafts(): Promise<void> {
  wipeEpoch += 1
  for (const chatId of debounceTimers.keys()) cancelDebounce(chatId)
  const chatIds = new Set<string>([...memoryDrafts.keys(), ...listeners.keys(), ...(indexedChatIdsCache ?? [])])
  const keys = new Set(persistedChunks.keys())
  for (const chatId of chatIds) keys.add(secureStoreKeyForDraft(chatId))
  for (const key of keyQueues.keys()) {
    if (key !== INDEX_KEY) keys.add(key)
  }

  // Wait out native writes already in progress. New operations wait on this
  // wipe outside the key queues, so they cannot overtake the deletes.
  const wipe = Promise.all([...keyQueues.values(), wipePromise]).then(async () => {
    let readIndex = false
    try {
      for (const chatId of await readIndexUnlocked()) keys.add(secureStoreKeyForDraft(chatId))
      readIndex = true
    } catch {
      // Still purge every known draft if the index is unavailable.
    }
    const deleted = await Promise.all([...keys].map((key) => deleteDraftUnlocked(key)))
    if (!readIndex || deleted.includes(false)) return
    try {
      await storageBackend.deleteItemAsync(INDEX_KEY)
      indexedChatIdsCache = []
    } catch {
      // Keep the index available for another cleanup attempt.
    }
  }).finally(() => {
    if (wipePromise === wipe) wipePromise = null
  })
  wipePromise = wipe
  memoryDrafts.clear()
  mutationVersions.clear()
  clearVersions.clear()
  hydrations.clear()
  activeInFlightSends.clear()
  activeDequeues.clear()
  for (const chatId of chatIds) notifyListeners(chatId, EMPTY_DRAFT_STATE)
  await wipe
}

/** Flush any debounced writes and wait for all queued storage operations to settle. */
export async function flushAllDraftWrites(): Promise<void> {
  for (const chatId of [...debounceTimers.keys()]) {
    flushPersistedDraftState(chatId)
  }
  if (wipePromise) await wipePromise
  while (keyQueues.size > 0) {
    await Promise.all([...keyQueues.values()])
  }
}

/** Test-only hook to swap the storage backend and reset module caches. */
export function setDraftStorageBackendForTesting(backend?: DraftStorageBackend): void {
  wipeEpoch += 1
  wipePromise = null
  for (const chatId of [...debounceTimers.keys()]) {
    cancelDebounce(chatId)
  }
  memoryDrafts.clear()
  mutationVersions.clear()
  clearVersions.clear()
  hydrations.clear()
  listeners.clear()
  activeInFlightSends.clear()
  activeDequeues.clear()
  persistedChunks.clear()
  keyQueues.clear()
  indexedChatIdsCache = null
  storageBackend = backend ?? defaultStorageBackend
}
