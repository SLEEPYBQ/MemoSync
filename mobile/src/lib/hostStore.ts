import * as SecureStore from "expo-secure-store"
import { create } from "zustand"
import type { PairingCredentials } from "../types"
import { clearAllPersistedDrafts } from "./draftStore"
import { ensureSocket, teardownSocket } from "./socket"

/**
 * Paired-host credentials, persisted in the OS keychain/keystore via
 * expo-secure-store. The device token is a bearer credential for the LAN
 * host — it must never hit logs or plaintext storage.
 */

const SECURE_STORE_KEY = "memosync.pairing"
const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
}

let forgetPromise: Promise<void> | null = null
let revocationWipe: Promise<void> | null = null

function dropPairing() {
  // Invalidate queued draft writes before unmounting the chat screens.
  const wipe = clearAllPersistedDrafts()
  teardownSocket()
  useHostStore.setState({ credentials: null })
  return wipe
}

/** Drop only the exact pairing whose token was revoked. A late probe from an
 * older socket must not erase a newer pairing that happens to be in flight. */
function forgetIfCurrentToken(token: string) {
  const state = useHostStore.getState()
  if (state.credentials?.token !== token) return
  // A revoked socket is no longer usable, even if the keychain is locked
  // or manual removal is already waiting on it.
  revocationWipe = dropPairing()
  void state.forget()
}

export function ensurePairedSocket(credentials: PairingCredentials) {
  return ensureSocket(
    credentials.host,
    credentials.port,
    credentials.token,
    () => forgetIfCurrentToken(credentials.token),
    credentials.secure,
  )
}

interface HostState {
  /** Null when no host is paired. Undefined-check `hydrated` before trusting. */
  credentials: PairingCredentials | null
  hydrated: boolean
  hydrate: () => Promise<void>
  pair: (credentials: PairingCredentials) => Promise<void>
  forget: () => Promise<void>
}

export const useHostStore = create<HostState>((set) => ({
  credentials: null,
  hydrated: false,

  hydrate: async () => {
    try {
      const raw = await SecureStore.getItemAsync(SECURE_STORE_KEY, SECURE_STORE_OPTIONS)
      if (raw) {
        const parsed = JSON.parse(raw) as PairingCredentials
        if (parsed && typeof parsed.host === "string" && typeof parsed.port === "number" && typeof parsed.token === "string") {
          // Start the shared socket before publishing credentials. Child screens
          // subscribe in their own effects, which can run before the root
          // navigator's effect on the first paired cold start.
          ensurePairedSocket(parsed)
          set({ credentials: parsed, hydrated: true })
          return
        }
      }
    } catch {
      // Corrupt/unreadable entry — fall through to the unpaired state.
    }
    set({ credentials: null, hydrated: true })
  },

  pair: async (credentials) => {
    while (forgetPromise) await forgetPromise
    await SecureStore.setItemAsync(SECURE_STORE_KEY, JSON.stringify(credentials), SECURE_STORE_OPTIONS)
    // (Re)build the shared socket before publishing credentials so the first
    // screen's subscriptions land on an already-connecting socket.
    ensurePairedSocket(credentials)
    set({ credentials })
  },

  forget: () => {
    if (forgetPromise) return forgetPromise
    forgetPromise = SecureStore.deleteItemAsync(SECURE_STORE_KEY, SECURE_STORE_OPTIONS)
      .catch(error => {
        // A failed manual removal must not discard a usable pairing or its drafts.
        if (!revocationWipe) throw error
      })
      .then(() => revocationWipe ?? dropPairing())
      .finally(() => {
        revocationWipe = null
        forgetPromise = null
      })
    return forgetPromise
  },
}))
