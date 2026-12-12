import { create } from "zustand"
import { persist } from "zustand/middleware"
import {
  DEFAULT_CLAUDE_MODEL_OPTIONS,
  DEFAULT_CODEX_MODEL_OPTIONS,
  DEFAULT_DEEPSEEK_MODEL_ID,
  DEFAULT_PI_MODEL,
  DEFAULT_PI_MODEL_OPTIONS,
  normalizeClaudeContextWindow,
  normalizeClaudeModelId,
  normalizeCodexModelId,
  normalizePiModelId,
  isClaudeReasoningEffort,
  isCodexReasoningEffort,
  isPiReasoningEffort,
  isLocalAcpProvider,
  type AgentProvider,
  type AntigravityModelOptions,
  type ChatProviderPreferences,
  type ClaudeModelOptions,
  type CodexModelOptions,
  type DefaultProviderPreference,
  type LocalAcpModelOptions,
  type OpencodeModelOptions,
  type PiModelOptions,
  type ProviderPreference,
  type ProviderModelOptionsByProvider,
} from "../../shared/types"

export type { ChatProviderPreferences, DefaultProviderPreference, ProviderPreference }

export type ComposerState = { connectionId?: string } & (
  | {
    provider: "claude"
    model: string
    modelOptions: ClaudeModelOptions
    planMode: boolean
  }
  | {
    provider: "codex"
    model: string
    modelOptions: CodexModelOptions
    planMode: boolean
  }
  | {
    provider: "pi"
    model: string
    modelOptions: PiModelOptions
    planMode: boolean
  }
  | {
    provider: "opencode"
    model: string
    modelOptions: OpencodeModelOptions
    planMode: boolean
  }
  | {
    provider: "antigravity"
    model: string
    modelOptions: AntigravityModelOptions
    planMode: boolean
  }
  | {
    provider: "devin"
    model: string
    modelOptions: LocalAcpModelOptions
    planMode: boolean
  }
  | {
    provider: "omp"
    model: string
    modelOptions: LocalAcpModelOptions
    planMode: boolean
  }
)

export const NEW_CHAT_COMPOSER_ID = "__new__"

type LegacyPersistedChatPreferencesState = Partial<{
  defaultProvider: string
  providerDefaults: {
    claude?: {
      model?: string
      effort?: string
      modelOptions?: Partial<ClaudeModelOptions>
      planMode?: boolean
    }
    codex?: {
      model?: string
      effort?: string
      modelOptions?: Partial<CodexModelOptions>
      planMode?: boolean
    }
    pi?: {
      model?: string
      effort?: string
      modelOptions?: Partial<PiModelOptions>
      planMode?: boolean
    }
  }
  composerState: PersistedComposerState
  liveProvider: AgentProvider
  livePreferences: {
    claude?: {
      model?: string
      effort?: string
      modelOptions?: Partial<ClaudeModelOptions>
      planMode?: boolean
    }
    codex?: {
      model?: string
      effort?: string
      modelOptions?: Partial<CodexModelOptions>
      planMode?: boolean
    }
    pi?: {
      model?: string
      effort?: string
      modelOptions?: Partial<PiModelOptions>
      planMode?: boolean
    }
  }
}>

type PersistedComposerState = { connectionId?: string } & (
  | {
    provider: "claude"
    model?: string
    effort?: string
    modelOptions?: Partial<ClaudeModelOptions>
    planMode?: boolean
  }
  | {
    provider: "codex"
    model?: string
    effort?: string
    modelOptions?: Partial<CodexModelOptions>
    planMode?: boolean
  }
  | {
    provider: "pi"
    model?: string
    effort?: string
    modelOptions?: Partial<PiModelOptions>
    planMode?: boolean
  }
  | {
    provider: "opencode"
    model?: string
    planMode?: boolean
  }
  | {
    provider: "antigravity"
    model?: string
    planMode?: boolean
  }
  | {
    provider: "devin"
    model?: string
    planMode?: boolean
  }
  | {
    provider: "omp"
    model?: string
    planMode?: boolean
  }
)

type PersistedChatPreferencesState = Pick<
  ChatPreferencesState,
  "defaultProvider" | "providerDefaults" | "chatStates" | "legacyComposerState"
> & LegacyPersistedChatPreferencesState

export function normalizeDefaultProvider(value?: string): DefaultProviderPreference {
  if (value === "claude" || value === "codex" || value === "pi" || value === "opencode" || value === "antigravity" || value === "devin" || value === "omp") return value
  return "last_used"
}

export function normalizeClaudePreference(value?: {
  connectionId?: string
  model?: string
  effort?: string
  modelOptions?: Partial<ClaudeModelOptions>
  planMode?: boolean
}): ProviderPreference<ClaudeModelOptions> {
  const reasoningEffort = value?.modelOptions?.reasoningEffort
  const normalizedEffort = isClaudeReasoningEffort(reasoningEffort)
    ? reasoningEffort
    : isClaudeReasoningEffort(value?.effort)
      ? value.effort
      : DEFAULT_CLAUDE_MODEL_OPTIONS.reasoningEffort
  const model = value?.connectionId && value.model?.trim() ? value.model.trim() : normalizeClaudeModelId(value?.model)
  const contextWindow = normalizeClaudeContextWindow(model, value?.modelOptions?.contextWindow)

  return {
    model,
    modelOptions: {
      reasoningEffort: normalizedEffort,
      contextWindow,
      ...(value?.modelOptions?.ultracode === true ? { ultracode: true } : {}),
    },
    planMode: Boolean(value?.planMode),
  }
}

export function normalizeCodexPreference(value?: {
  model?: string
  effort?: string
  modelOptions?: Partial<CodexModelOptions>
  planMode?: boolean
}): ProviderPreference<CodexModelOptions> {
  const reasoningEffort = value?.modelOptions?.reasoningEffort
  return {
    model: normalizeCodexModelId(value?.model),
    modelOptions: {
      reasoningEffort: isCodexReasoningEffort(reasoningEffort)
        ? reasoningEffort
        : isCodexReasoningEffort(value?.effort)
          ? value.effort
          : DEFAULT_CODEX_MODEL_OPTIONS.reasoningEffort,
      fastMode: typeof value?.modelOptions?.fastMode === "boolean"
        ? value.modelOptions.fastMode
        : DEFAULT_CODEX_MODEL_OPTIONS.fastMode,
    },
    planMode: Boolean(value?.planMode),
  }
}

export function normalizePiPreference(value?: {
  model?: string
  effort?: string
  modelOptions?: Partial<PiModelOptions>
  planMode?: boolean
}): ProviderPreference<PiModelOptions> {
  const reasoningEffort = value?.modelOptions?.reasoningEffort
  return {
    model: normalizePiModelId(value?.model),
    modelOptions: {
      reasoningEffort: isPiReasoningEffort(reasoningEffort)
        ? reasoningEffort
        : isPiReasoningEffort(value?.effort)
          ? value.effort
          : DEFAULT_PI_MODEL_OPTIONS.reasoningEffort,
    },
    planMode: Boolean(value?.planMode),
  }
}

/** OpenCode has no plan mode or effort picker; "" means the engine's own default model. */
export function normalizeOpencodePreference(value?: { model?: string }): ProviderPreference<OpencodeModelOptions> {
  return { model: value?.model?.trim() ?? "", modelOptions: {}, planMode: false }
}

/** Antigravity model IDs encode their own thinking level; "" means the engine's own default model. */
export function normalizeAntigravityPreference(value?: {
  model?: string
  planMode?: boolean
}): ProviderPreference<AntigravityModelOptions> {
  return { model: value?.model?.trim() ?? "", modelOptions: {}, planMode: Boolean(value?.planMode) }
}

/** Local ACP ids stay literal — the CLI's own catalog decides what exists ("" = its default). */
export function normalizeLocalAcpPreference(value?: { model?: string }): ProviderPreference<LocalAcpModelOptions> {
  return { model: typeof value?.model === "string" ? value.model.trim() : "", modelOptions: {}, planMode: false }
}

export function createDefaultProviderDefaults(): ChatProviderPreferences {
  return {
    claude: {
      model: DEFAULT_DEEPSEEK_MODEL_ID,
      modelOptions: { ...DEFAULT_CLAUDE_MODEL_OPTIONS },
      planMode: false,
    },
    codex: {
      model: "gpt-5.5",
      modelOptions: { ...DEFAULT_CODEX_MODEL_OPTIONS },
      planMode: false,
    },
    pi: {
      model: DEFAULT_PI_MODEL,
      modelOptions: { ...DEFAULT_PI_MODEL_OPTIONS },
      planMode: false,
    },
    opencode: normalizeOpencodePreference(),
    antigravity: normalizeAntigravityPreference(),
    devin: normalizeLocalAcpPreference(),
    omp: normalizeLocalAcpPreference(),
  }
}

export function normalizeProviderDefaults(value?: {
  claude?: {
    model?: string
    effort?: string
    modelOptions?: Partial<ClaudeModelOptions>
    planMode?: boolean
  }
  codex?: {
    model?: string
    effort?: string
    modelOptions?: Partial<CodexModelOptions>
    planMode?: boolean
  }
  pi?: {
    model?: string
    effort?: string
    modelOptions?: Partial<PiModelOptions>
    planMode?: boolean
  }
  opencode?: { model?: string }
  antigravity?: { model?: string; planMode?: boolean }
  devin?: { model?: string }
  omp?: { model?: string }
}): ChatProviderPreferences {
  return {
    claude: normalizeClaudePreference(value?.claude),
    codex: normalizeCodexPreference(value?.codex),
    pi: normalizePiPreference(value?.pi),
    opencode: normalizeOpencodePreference(value?.opencode),
    antigravity: normalizeAntigravityPreference(value?.antigravity),
    devin: normalizeLocalAcpPreference(value?.devin),
    omp: normalizeLocalAcpPreference(value?.omp),
  }
}

function logChatPreferences(message: string, details?: unknown) {
  if (details === undefined) {
    console.info(`[chat-preferences] ${message}`)
    return
  }

  console.info(`[chat-preferences] ${message}`, details)
}

function composerFromProviderDefaults(
  provider: AgentProvider,
  providerDefaults: ChatProviderPreferences
): ComposerState {
  if (provider === "claude") {
    const preference = providerDefaults.claude
    return {
      provider: "claude",
      model: preference.model,
      modelOptions: { ...preference.modelOptions },
      planMode: preference.planMode,
    }
  }

  if (provider === "pi") {
    const preference = providerDefaults.pi
    return {
      provider: "pi",
      model: preference.model,
      modelOptions: { ...preference.modelOptions },
      planMode: preference.planMode,
    }
  }

  if (provider === "opencode") {
    return { provider: "opencode", ...normalizeOpencodePreference(providerDefaults.opencode) }
  }

  if (provider === "antigravity") {
    return { provider: "antigravity", ...normalizeAntigravityPreference(providerDefaults.antigravity) }
  }

  if (isLocalAcpProvider(provider)) {
    return { provider, ...normalizeLocalAcpPreference(providerDefaults[provider]) }
  }

  const preference = providerDefaults.codex
  return {
    provider: "codex",
    model: preference.model,
    modelOptions: { ...preference.modelOptions },
    planMode: preference.planMode,
  }
}

function cloneComposerState(state: ComposerState): ComposerState {
  return {
    ...(state.connectionId ? { connectionId: state.connectionId } : {}),
    provider: state.provider,
    model: state.model,
    modelOptions: { ...state.modelOptions },
    planMode: state.planMode,
  } as ComposerState
}

function sameComposerState(left: ComposerState | undefined, right: ComposerState): boolean {
  if (!left || left.provider !== right.provider) return false
  if (left.connectionId !== right.connectionId) return false
  if (left.model !== right.model || left.planMode !== right.planMode) return false

  if (left.provider === "claude" && right.provider === "claude") {
    return left.modelOptions.reasoningEffort === right.modelOptions.reasoningEffort
      && left.modelOptions.contextWindow === right.modelOptions.contextWindow
      && Boolean(left.modelOptions.ultracode) === Boolean(right.modelOptions.ultracode)
  }

  if (left.provider === "codex" && right.provider === "codex") {
    return left.modelOptions.reasoningEffort === right.modelOptions.reasoningEffort
      && left.modelOptions.fastMode === right.modelOptions.fastMode
  }

  if (left.provider === "pi" && right.provider === "pi") {
    return left.modelOptions.reasoningEffort === right.modelOptions.reasoningEffort
  }

  if (left.provider === "opencode" && right.provider === "opencode") return true

  if (left.provider === "antigravity" && right.provider === "antigravity") return true

  if (isLocalAcpProvider(left.provider) && isLocalAcpProvider(right.provider)) return true

  return false
}

function normalizeComposerState(
  value: PersistedComposerState | undefined,
  providerDefaults: ChatProviderPreferences,
  legacyLiveProvider?: AgentProvider,
  legacyLivePreferences?: LegacyPersistedChatPreferencesState["livePreferences"]
): ComposerState {
  if (value?.provider === "claude") {
    const preference = normalizeClaudePreference(value)
    return {
      ...(value?.connectionId ? { connectionId: value.connectionId } : {}),
      provider: "claude",
      model: preference.model,
      modelOptions: preference.modelOptions,
      planMode: preference.planMode,
    }
  }

  if (value?.provider === "codex") {
    const preference = normalizeCodexPreference(value)
    return {
      ...(value?.connectionId ? { connectionId: value.connectionId } : {}),
      provider: "codex",
      model: preference.model,
      modelOptions: preference.modelOptions,
      planMode: preference.planMode,
    }
  }

  if (value?.provider === "pi") {
    const preference = normalizePiPreference(value)
    return {
      ...(value?.connectionId ? { connectionId: value.connectionId } : {}),
      provider: "pi",
      model: preference.model,
      modelOptions: preference.modelOptions,
      planMode: preference.planMode,
    }
  }

  if (value?.provider === "opencode") {
    return {
      ...(value?.connectionId ? { connectionId: value.connectionId } : {}),
      provider: "opencode",
      ...normalizeOpencodePreference(value),
    }
  }

  if (value?.provider === "antigravity") {
    return {
      provider: "antigravity",
      ...normalizeAntigravityPreference(value),
    }
  }

  if (isLocalAcpProvider(value?.provider)) {
    return { provider: value.provider, ...normalizeLocalAcpPreference(value) }
  }

  if (legacyLiveProvider === "claude") {
    const preference = normalizeClaudePreference(legacyLivePreferences?.claude)
    return {
      provider: "claude",
      model: preference.model,
      modelOptions: preference.modelOptions,
      planMode: preference.planMode,
    }
  }

  if (legacyLiveProvider === "codex") {
    const preference = normalizeCodexPreference(legacyLivePreferences?.codex)
    return {
      provider: "codex",
      model: preference.model,
      modelOptions: preference.modelOptions,
      planMode: preference.planMode,
    }
  }

  if (legacyLiveProvider === "pi") {
    const preference = normalizePiPreference(legacyLivePreferences?.pi)
    return {
      provider: "pi",
      model: preference.model,
      modelOptions: preference.modelOptions,
      planMode: preference.planMode,
    }
  }

  return composerFromProviderDefaults("claude", providerDefaults)
}

function normalizePersistedComposerState(
  value: PersistedComposerState | ComposerState | undefined,
  providerDefaults: ChatProviderPreferences
): ComposerState | null {
  if (!value) return null
  return normalizeComposerState(value, providerDefaults)
}

function normalizeChatStates(
  value: Record<string, PersistedComposerState | ComposerState> | undefined,
  providerDefaults: ChatProviderPreferences
): Record<string, ComposerState> {
  if (!value) return {}

  return Object.fromEntries(
    Object.entries(value).map(([chatId, composerState]) => [
      chatId,
      normalizeComposerState(composerState, providerDefaults),
    ])
  )
}

function createComposerStateForNewChat(args: {
  defaultProvider: DefaultProviderPreference
  providerDefaults: ChatProviderPreferences
  sourceState?: ComposerState | null
  legacyComposerState?: ComposerState | null
}): ComposerState {
  if (args.defaultProvider === "last_used") {
    if (args.sourceState) {
      return cloneComposerState(args.sourceState)
    }

    if (args.legacyComposerState) {
      return cloneComposerState(args.legacyComposerState)
    }

    return composerFromProviderDefaults("claude", args.providerDefaults)
  }

  return composerFromProviderDefaults(args.defaultProvider, args.providerDefaults)
}

function getStoredComposerState(
  state: Pick<ChatPreferencesState, "chatStates" | "defaultProvider" | "providerDefaults" | "legacyComposerState">,
  chatId: string
): ComposerState {
  const existingState = state.chatStates[chatId]
  if (existingState) {
    return existingState
  }

  return createComposerStateForNewChat({
    defaultProvider: state.defaultProvider,
    providerDefaults: state.providerDefaults,
    legacyComposerState: state.legacyComposerState,
  })
}

function withChatComposerState(
  state: Pick<ChatPreferencesState, "chatStates" | "defaultProvider" | "providerDefaults" | "legacyComposerState">,
  chatId: string,
  transform: (composerState: ComposerState) => ComposerState
) {
  const currentComposerState = getStoredComposerState(state, chatId)
  return {
    chatStates: {
      ...state.chatStates,
      [chatId]: transform(currentComposerState),
    },
  }
}

interface ChatPreferencesState {
  defaultProvider: DefaultProviderPreference
  providerDefaults: ChatProviderPreferences
  chatStates: Record<string, ComposerState>
  legacyComposerState: ComposerState | null
  setDefaultProvider: (provider: DefaultProviderPreference) => void
  syncProviderDefaults: (defaultProvider: DefaultProviderPreference, providerDefaults: ChatProviderPreferences) => void
  setProviderDefaultModel: (provider: AgentProvider, model: string) => void
  setProviderDefaultModelOptions: <TProvider extends AgentProvider>(
    provider: TProvider,
    modelOptions: Partial<ProviderModelOptionsByProvider[TProvider]>
  ) => void
  setProviderDefaultPlanMode: (provider: AgentProvider, planMode: boolean) => void
  getComposerState: (chatId: string) => ComposerState
  initializeComposerForChat: (chatId: string, options?: { sourceState?: ComposerState | null }) => void
  setComposerState: (chatId: string, composerState: ComposerState) => void
  setChatComposerProvider: (chatId: string, provider: AgentProvider) => void
  setChatComposerModel: (chatId: string, model: string) => void
  setChatComposerModelOptions: (
    chatId: string,
    modelOptions: Partial<ClaudeModelOptions> | Partial<CodexModelOptions> | Partial<PiModelOptions>
  ) => void
  setChatComposerPlanMode: (chatId: string, planMode: boolean) => void
  resetChatComposerFromProvider: (chatId: string, provider: AgentProvider) => void
}

export function migrateChatPreferencesState(
  persistedState: Partial<PersistedChatPreferencesState> | undefined
): Pick<ChatPreferencesState, "defaultProvider" | "providerDefaults" | "chatStates" | "legacyComposerState"> {
  const providerDefaults = normalizeProviderDefaults(persistedState?.providerDefaults)
  const legacyComposerState = normalizePersistedComposerState(
    persistedState?.legacyComposerState ?? persistedState?.composerState,
    providerDefaults
  )
  const legacyLiveComposerState = persistedState?.liveProvider
    ? normalizeComposerState(
      undefined,
      providerDefaults,
      persistedState.liveProvider,
      persistedState?.livePreferences
    )
    : null

  return {
    defaultProvider: normalizeDefaultProvider(persistedState?.defaultProvider),
    providerDefaults,
    chatStates: normalizeChatStates(persistedState?.chatStates, providerDefaults),
    legacyComposerState: legacyComposerState ?? legacyLiveComposerState,
  }
}

export const useChatPreferencesStore = create<ChatPreferencesState>()(
  persist(
  (set, get) => ({
    defaultProvider: "last_used",
    providerDefaults: createDefaultProviderDefaults(),
    chatStates: {},
    legacyComposerState: null,
    setDefaultProvider: (defaultProvider) => set({ defaultProvider }),
    syncProviderDefaults: (defaultProvider, providerDefaults) =>
      set((state) => {
        const oldNewChatFallback = createComposerStateForNewChat({
          defaultProvider: state.defaultProvider,
          providerDefaults: state.providerDefaults,
          legacyComposerState: state.legacyComposerState,
        })
        const nextNewChatFallback = createComposerStateForNewChat({
          defaultProvider,
          providerDefaults,
          legacyComposerState: state.legacyComposerState,
        })
        const chatStates = Object.fromEntries(
          Object.entries(state.chatStates).map(([chatId, composerState]) => [
            chatId,
            sameComposerState(composerState, oldNewChatFallback) ? nextNewChatFallback : composerState,
          ])
        )

        return {
          defaultProvider,
          providerDefaults,
          chatStates,
        }
      }),
      setProviderDefaultModel: (provider, model) =>
        set((state) => ({
          providerDefaults: {
            ...state.providerDefaults,
            [provider]: provider === "claude"
              ? normalizeClaudePreference({
                ...state.providerDefaults.claude,
                model,
              })
              : provider === "opencode"
                ? normalizeOpencodePreference({ model })
              : isLocalAcpProvider(provider)
                ? normalizeLocalAcpPreference({ model })
              : provider === "antigravity"
                ? normalizeAntigravityPreference({
                  ...state.providerDefaults.antigravity,
                  model,
                })
              : provider === "pi"
                ? normalizePiPreference({
                  ...state.providerDefaults.pi,
                  model,
                })
                : normalizeCodexPreference({
                  ...state.providerDefaults.codex,
                  model,
                }),
          },
        })),
      setProviderDefaultModelOptions: (provider, modelOptions) =>
        set((state) => ({
          providerDefaults: {
            ...state.providerDefaults,
            [provider]: provider === "claude"
              ? normalizeClaudePreference({
                ...state.providerDefaults.claude,
                modelOptions: {
                  ...state.providerDefaults.claude.modelOptions,
                  ...modelOptions as Partial<ClaudeModelOptions>,
                },
              })
              : provider === "opencode" || isLocalAcpProvider(provider)
                ? state.providerDefaults[provider]
              : provider === "antigravity"
                ? state.providerDefaults.antigravity
              : provider === "pi"
                ? normalizePiPreference({
                  ...state.providerDefaults.pi,
                  modelOptions: {
                    ...state.providerDefaults.pi.modelOptions,
                    ...modelOptions as Partial<PiModelOptions>,
                  },
                })
                : normalizeCodexPreference({
                  ...state.providerDefaults.codex,
                  modelOptions: {
                    ...state.providerDefaults.codex.modelOptions,
                    ...modelOptions as Partial<CodexModelOptions>,
                  },
                }),
          },
        })),
      setProviderDefaultPlanMode: (provider, planMode) =>
        set((state) => ({
          providerDefaults: {
            ...state.providerDefaults,
            [provider]: {
              ...state.providerDefaults[provider],
              // Local ACP engines expose no plan mode control.
              planMode: isLocalAcpProvider(provider) ? false : planMode,
            },
          },
        })),
      getComposerState: (chatId) => cloneComposerState(getStoredComposerState(get(), chatId)),
      initializeComposerForChat: (chatId, options) =>
        set((state) => {
          if (state.chatStates[chatId]) {
            return state
          }

          const composerState = createComposerStateForNewChat({
            defaultProvider: state.defaultProvider,
            providerDefaults: state.providerDefaults,
            sourceState: options?.sourceState,
            legacyComposerState: state.legacyComposerState,
          })

          logChatPreferences("initializeComposerForChat", { chatId, composerState })

          return {
            chatStates: {
              ...state.chatStates,
              [chatId]: composerState,
            },
          }
        }),
      setComposerState: (chatId, composerState) =>
        set((state) => ({
          chatStates: {
            ...state.chatStates,
            [chatId]: composerState.provider === "claude"
              ? {
                ...composerState,
                provider: "claude",
                model: normalizeClaudePreference(composerState).model,
                modelOptions: normalizeClaudePreference(composerState).modelOptions,
                planMode: composerState.planMode,
              }
              : composerState.provider === "pi"
                ? {
                  ...composerState,
                  provider: "pi",
                  model: normalizePiPreference(composerState).model,
                  modelOptions: normalizePiPreference(composerState).modelOptions,
                  planMode: composerState.planMode,
                }
                : cloneComposerState(composerState),
          },
        })),
      setChatComposerProvider: (chatId, provider) =>
        set((state) => withChatComposerState(state, chatId, () => composerFromProviderDefaults(provider, state.providerDefaults))),
      setChatComposerModel: (chatId, model) =>
        set((state) => withChatComposerState(state, chatId, (composerState) => (
          composerState.provider === "claude"
            ? {
              ...composerState,
              provider: "claude",
              model: normalizeClaudePreference({
                ...composerState,
                model,
              }).model,
              modelOptions: normalizeClaudePreference({
                ...composerState,
                model,
              }).modelOptions,
              planMode: composerState.planMode,
            }
            : composerState.provider === "opencode"
              ? { ...composerState, provider: "opencode", model: normalizeOpencodePreference({ model }).model }
            : isLocalAcpProvider(composerState.provider)
              ? { ...composerState, model: normalizeLocalAcpPreference({ model }).model }
            : composerState.provider === "antigravity"
              ? { ...composerState, provider: "antigravity", model: normalizeAntigravityPreference({ model }).model }
            : composerState.provider === "pi"
              ? {
                ...composerState,
                provider: "pi",
                model: normalizePiPreference({
                  ...composerState,
                  model,
                }).model,
                modelOptions: normalizePiPreference({
                  ...composerState,
                  model,
                }).modelOptions,
                planMode: composerState.planMode,
              }
              : {
                ...composerState,
                provider: "codex",
                model,
                modelOptions: normalizeCodexPreference({
                  ...composerState,
                  model,
                }).modelOptions,
                planMode: composerState.planMode,
              }
        ))),
      setChatComposerModelOptions: (chatId, modelOptions) =>
        set((state) => withChatComposerState(state, chatId, (composerState) => (
          composerState.provider === "claude"
            ? {
              ...composerState,
              provider: "claude",
              model: composerState.model,
              modelOptions: normalizeClaudePreference({
                ...composerState,
                modelOptions: {
                  ...composerState.modelOptions,
                  ...modelOptions as Partial<ClaudeModelOptions>,
                },
              }).modelOptions,
              planMode: composerState.planMode,
            }
            : composerState.provider === "opencode" || composerState.provider === "antigravity" || isLocalAcpProvider(composerState.provider)
              ? composerState
            : composerState.provider === "pi"
              ? {
                ...composerState,
                provider: "pi",
                model: composerState.model,
                modelOptions: normalizePiPreference({
                  ...composerState,
                  modelOptions: {
                    ...composerState.modelOptions,
                    ...modelOptions as Partial<PiModelOptions>,
                  },
                }).modelOptions,
                planMode: composerState.planMode,
              }
              : {
                ...composerState,
                provider: "codex",
                model: composerState.model,
                modelOptions: normalizeCodexPreference({
                  ...composerState,
                  modelOptions: {
                    ...composerState.modelOptions,
                    ...modelOptions as Partial<CodexModelOptions>,
                  },
                }).modelOptions,
                planMode: composerState.planMode,
              }
        ))),
      setChatComposerPlanMode: (chatId, planMode) =>
        set((state) => withChatComposerState(state, chatId, (composerState) => ({
          ...composerState,
          planMode: isLocalAcpProvider(composerState.provider) ? false : planMode,
        }))),
      resetChatComposerFromProvider: (chatId, provider) =>
        set((state) => ({
          chatStates: {
            ...state.chatStates,
            [chatId]: composerFromProviderDefaults(provider, state.providerDefaults),
          },
        })),
  }),
  {
    // Persist per-chat composer prefs (model / effort / context window / plan
    // mode) so they survive a refresh. The store already carried the full
    // migration machinery but was no longer wrapped in persist, so every
    // reload reset each chat's composer to the provider defaults (BUG INPUT-1).
    name: "chat-preferences",
    partialize: (state) => ({
      defaultProvider: state.defaultProvider,
      providerDefaults: state.providerDefaults,
      chatStates: state.chatStates,
      legacyComposerState: state.legacyComposerState,
    }),
    merge: (persisted, current) => ({
      ...current,
      ...migrateChatPreferencesState(persisted as Partial<PersistedChatPreferencesState> | undefined),
    }),
  },
  )
)
