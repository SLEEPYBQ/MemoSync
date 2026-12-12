import { watch, type FSWatcher } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { getSettingsFilePath, LOG_PREFIX } from "../shared/branding"
import {
  DEFAULT_CLAUDE_MODEL_OPTIONS,
  DEFAULT_CODEX_MODEL_OPTIONS,
  DEFAULT_DEEPSEEK_MODEL_ID,
  DEFAULT_PI_MODEL,
  DEFAULT_PI_MODEL_OPTIONS,
  isAgentProvider,
  isClaudeReasoningEffort,
  isCodexReasoningEffort,
  isPiReasoningEffort,
  normalizeClaudeContextWindow,
  normalizeClaudeModelId,
  normalizeCodexModelId,
  normalizePiModelId,
  type AppSettingsPatch,
  type AppSettingsSnapshot,
  type AppThemePreference,
  type ChatBrowserNotificationPreference,
  type ChatProviderPreferences,
  type ChatSoundId,
  type ChatSoundPreference,
  type ClaudeModelOptions,
  type CodexModelOptions,
  type DefaultProviderPreference,
  type EditorPreset,
  type MemoryPreviewSettings,
  type MemorySettings,
  type PiModelOptions,
  type OpencodeModelOptions,
  type AntigravityModelOptions,
  type LocalAcpModelOptions,
  type ProviderPreference,
  type RemoteAccessSettings,
  type SubmitWhileRunning,
} from "../shared/types"

interface AppSettingsFile {
  browserSettingsMigrated?: unknown
  theme?: unknown
  chatSoundPreference?: unknown
  chatSoundId?: unknown
  chatBrowserNotificationPreference?: unknown
  language?: unknown
  submitWhileRunning?: unknown
  terminal?: {
    scrollbackLines?: unknown
    minColumnWidth?: unknown
  }
  editor?: {
    preset?: unknown
    commandTemplate?: unknown
  }
  defaultProvider?: unknown
  providerDefaults?: {
    claude?: Partial<ProviderPreference<Partial<ClaudeModelOptions>>> & { effort?: unknown }
    codex?: Partial<ProviderPreference<Partial<CodexModelOptions>>> & { effort?: unknown }
    pi?: Partial<ProviderPreference<Partial<PiModelOptions>>> & { effort?: unknown }
    opencode?: Partial<ProviderPreference<OpencodeModelOptions>>
    antigravity?: Partial<ProviderPreference<AntigravityModelOptions>>
    devin?: Partial<ProviderPreference<LocalAcpModelOptions>>
    omp?: Partial<ProviderPreference<LocalAcpModelOptions>>
  }
  memory?: {
    control?: unknown
    enabled?: unknown
    learn?: unknown
  }
  memoryPreview?: {
    enabled?: unknown
    autoProceedWhenEmpty?: unknown
    confirmationMode?: unknown
  }
  remoteAccess?: {
    enabled?: unknown
  }
}

function normalizeMemory(value: AppSettingsFile["memory"] | undefined): MemorySettings {
  return {
    control: value?.control === "auto" ? "auto" : "review",
    enabled: typeof value?.enabled === "boolean" ? value.enabled : true,
    learn: typeof value?.learn === "boolean" ? value.learn : true,
  }
}

function normalizeMemoryPreview(value: AppSettingsFile["memoryPreview"] | undefined): MemoryPreviewSettings {
  return {
    enabled: typeof value?.enabled === "boolean" ? value.enabled : true,
    autoProceedWhenEmpty: typeof value?.autoProceedWhenEmpty === "boolean" ? value.autoProceedWhenEmpty : true,
    confirmationMode: value?.confirmationMode === "every_turn" ? "every_turn" : "on_change",
  }
}

function normalizeRemoteAccess(value: AppSettingsFile["remoteAccess"] | undefined): RemoteAccessSettings {
  return {
    enabled: typeof value?.enabled === "boolean" ? value.enabled : false,
  }
}

type AppSettingsState = AppSettingsSnapshot

interface NormalizedAppSettings {
  payload: AppSettingsState
  warning: string | null
  shouldWrite: boolean
}

const DEFAULT_TERMINAL_SCROLLBACK = 1_000
const MIN_TERMINAL_SCROLLBACK = 500
const MAX_TERMINAL_SCROLLBACK = 5_000
const DEFAULT_TERMINAL_MIN_COLUMN_WIDTH = 450
const MIN_TERMINAL_MIN_COLUMN_WIDTH = 250
const MAX_TERMINAL_MIN_COLUMN_WIDTH = 900
const DEFAULT_EDITOR_PRESET: EditorPreset = "cursor"
const DEFAULT_CHAT_SOUND_PREFERENCE: ChatSoundPreference = "always"
const DEFAULT_CHAT_SOUND_ID: ChatSoundId = "funk"
// Off until the user opts in: turning it on is what asks for browser permission.
const DEFAULT_CHAT_BROWSER_NOTIFICATION_PREFERENCE: ChatBrowserNotificationPreference = "never"
const DEFAULT_SUBMIT_WHILE_RUNNING: SubmitWhileRunning = "queue"

function formatDisplayPath(filePath: string) {
  const homePath = homedir()
  if (filePath === homePath) return "~"
  if (filePath.startsWith(`${homePath}${path.sep}`)) {
    return `~${filePath.slice(homePath.length)}`
  }
  return filePath
}

function getDefaultEditorCommandTemplate(preset: EditorPreset) {
  switch (preset) {
    case "vscode":
      return "code {path}"
    case "xcode":
      return "xed {path}"
    case "windsurf":
      return "windsurf {path}"
    case "custom":
    case "cursor":
    default:
      return "cursor {path}"
  }
}

function createDefaultProviderDefaults(): ChatProviderPreferences {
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
    opencode: { model: "", modelOptions: {}, planMode: false },
      antigravity: { model: "", modelOptions: {}, planMode: false },
      devin: { model: "", modelOptions: {}, planMode: false },
      omp: { model: "", modelOptions: {}, planMode: false },
    pi: {
      model: DEFAULT_PI_MODEL,
      modelOptions: { ...DEFAULT_PI_MODEL_OPTIONS },
      planMode: false,
    },
  }
}

function clampNumber(value: unknown, fallback: number, min: number, max: number) {
  const numberValue = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(numberValue)) return fallback
  return Math.min(max, Math.max(min, Math.round(numberValue)))
}

function normalizeTheme(value: unknown): AppThemePreference {
  return value === "light" || value === "dark" || value === "system" ? value : "system"
}

function normalizeChatSoundPreference(value: unknown): ChatSoundPreference {
  return value === "never" || value === "unfocused" || value === "always" ? value : DEFAULT_CHAT_SOUND_PREFERENCE
}

function normalizeChatSoundId(value: unknown): ChatSoundId {
  switch (value) {
    case "blow":
    case "bottle":
    case "frog":
    case "funk":
    case "glass":
    case "ping":
    case "pop":
    case "purr":
    case "tink":
      return value
    default:
      return DEFAULT_CHAT_SOUND_ID
  }
}

function normalizeChatBrowserNotificationPreference(value: unknown): ChatBrowserNotificationPreference {
  return value === "never" || value === "unfocused" || value === "always"
    ? value
    : DEFAULT_CHAT_BROWSER_NOTIFICATION_PREFERENCE
}

function normalizeSubmitWhileRunning(value: unknown): SubmitWhileRunning {
  return value === "steer" ? "steer" : DEFAULT_SUBMIT_WHILE_RUNNING
}

function normalizeDefaultProvider(value: unknown): DefaultProviderPreference {
  return isAgentProvider(value) || value === "last_used" ? value : "last_used"
}

function normalizeEditorPreset(value: unknown): EditorPreset {
  return value === "vscode" || value === "xcode" || value === "windsurf" || value === "custom" || value === "cursor"
    ? value
    : DEFAULT_EDITOR_PRESET
}

function normalizeEditorCommandTemplate(value: unknown, preset: EditorPreset) {
  const trimmed = typeof value === "string" ? value.trim() : ""
  return trimmed || getDefaultEditorCommandTemplate(preset)
}

function normalizeClaudePreference(value?: {
  model?: unknown
  effort?: unknown
  modelOptions?: Partial<Record<keyof ClaudeModelOptions, unknown>>
  planMode?: unknown
}): ProviderPreference<ClaudeModelOptions> {
  const model = value?.modelOptions?.connectionId && typeof value.model === "string" ? value.model : normalizeClaudeModelId(typeof value?.model === "string" ? value.model : undefined)
  const reasoningEffort = value?.modelOptions?.reasoningEffort
  const normalizedEffort = isClaudeReasoningEffort(reasoningEffort)
    ? reasoningEffort
    : isClaudeReasoningEffort(value?.effort)
      ? value.effort
      : DEFAULT_CLAUDE_MODEL_OPTIONS.reasoningEffort

  return {
    model,
    modelOptions: {
      ...(typeof value?.modelOptions?.connectionId === "string" ? { connectionId: value.modelOptions.connectionId } : {}),
      reasoningEffort: normalizedEffort,
      contextWindow: normalizeClaudeContextWindow(model, value?.modelOptions?.contextWindow),
    },
    planMode: value?.planMode === true,
  }
}

function normalizeCodexPreference(value?: {
  model?: unknown
  effort?: unknown
  modelOptions?: Partial<Record<keyof CodexModelOptions, unknown>>
  planMode?: unknown
}): ProviderPreference<CodexModelOptions> {
  const reasoningEffort = value?.modelOptions?.reasoningEffort
  return {
    model: value?.modelOptions?.connectionId && typeof value.model === "string" ? value.model : normalizeCodexModelId(typeof value?.model === "string" ? value.model : undefined),
    modelOptions: {
      ...(typeof value?.modelOptions?.connectionId === "string" ? { connectionId: value.modelOptions.connectionId } : {}),
      reasoningEffort: isCodexReasoningEffort(reasoningEffort)
        ? reasoningEffort
        : isCodexReasoningEffort(value?.effort)
          ? value.effort
          : DEFAULT_CODEX_MODEL_OPTIONS.reasoningEffort,
      fastMode: typeof value?.modelOptions?.fastMode === "boolean"
        ? value.modelOptions.fastMode
        : DEFAULT_CODEX_MODEL_OPTIONS.fastMode,
    },
    planMode: value?.planMode === true,
  }
}

function normalizePiPreference(value?: {
  model?: unknown
  effort?: unknown
  modelOptions?: Partial<Record<keyof PiModelOptions, unknown>>
  planMode?: unknown
}): ProviderPreference<PiModelOptions> {
  const reasoningEffort = value?.modelOptions?.reasoningEffort
  return {
    model: normalizePiModelId(typeof value?.model === "string" ? value.model : undefined),
    modelOptions: {
      ...(typeof value?.modelOptions?.connectionId === "string" ? { connectionId: value.modelOptions.connectionId } : {}),
      reasoningEffort: isPiReasoningEffort(reasoningEffort)
        ? reasoningEffort
        : isPiReasoningEffort(value?.effort)
          ? value.effort
          : DEFAULT_PI_MODEL_OPTIONS.reasoningEffort,
    },
    planMode: value?.planMode === true,
  }
}

function normalizeProviderDefaults(value: AppSettingsFile["providerDefaults"] | undefined): ChatProviderPreferences {
  const defaults = createDefaultProviderDefaults()
  return {
    claude: normalizeClaudePreference(value?.claude ?? defaults.claude),
    codex: normalizeCodexPreference(value?.codex ?? defaults.codex),
    pi: normalizePiPreference(value?.pi ?? defaults.pi),
    opencode: { model: typeof value?.opencode?.model === "string" ? value.opencode.model.trim() : "", modelOptions: {}, planMode: false },
    antigravity: { model: typeof value?.antigravity?.model === "string" ? value.antigravity.model.trim() : "", modelOptions: {}, planMode: value?.antigravity?.planMode === true },
    devin: { model: typeof value?.devin?.model === "string" ? value.devin.model.trim() : "", modelOptions: {}, planMode: false },
    omp: { model: typeof value?.omp?.model === "string" ? value.omp.model.trim() : "", modelOptions: {}, planMode: false },
  }
}

function toFilePayload(state: AppSettingsState) {
  return {
    browserSettingsMigrated: state.browserSettingsMigrated,
    theme: state.theme,
    chatSoundPreference: state.chatSoundPreference,
    chatSoundId: state.chatSoundId,
    chatBrowserNotificationPreference: state.chatBrowserNotificationPreference,
    language: state.language,
    submitWhileRunning: state.submitWhileRunning,
    terminal: state.terminal,
    editor: state.editor,
    defaultProvider: state.defaultProvider,
    providerDefaults: state.providerDefaults,
    memory: state.memory,
    memoryPreview: state.memoryPreview,
    remoteAccess: state.remoteAccess,
  }
}

function toSnapshot(state: AppSettingsState): AppSettingsSnapshot {
  return {
    browserSettingsMigrated: state.browserSettingsMigrated,
    theme: state.theme,
    chatSoundPreference: state.chatSoundPreference,
    chatSoundId: state.chatSoundId,
    chatBrowserNotificationPreference: state.chatBrowserNotificationPreference,
    language: state.language,
    submitWhileRunning: state.submitWhileRunning,
    terminal: state.terminal,
    editor: state.editor,
    defaultProvider: state.defaultProvider,
    providerDefaults: state.providerDefaults,
    memory: state.memory,
    memoryPreview: state.memoryPreview,
    remoteAccess: state.remoteAccess,
    warning: state.warning,
    filePathDisplay: state.filePathDisplay,
  }
}

function normalizeAppSettings(
  value: unknown,
  filePath = getSettingsFilePath(homedir())
): NormalizedAppSettings {
  const source = value && typeof value === "object" && !Array.isArray(value)
    ? value as AppSettingsFile
    : null
  const warnings: string[] = []

  if (value !== undefined && value !== null && !source) {
    warnings.push("Settings file must contain a JSON object")
  }

  const editorPreset = normalizeEditorPreset(source?.editor?.preset)
  const state: AppSettingsState = {
    browserSettingsMigrated: source?.browserSettingsMigrated === true,
    theme: normalizeTheme(source?.theme),
    chatSoundPreference: normalizeChatSoundPreference(source?.chatSoundPreference),
    chatSoundId: normalizeChatSoundId(source?.chatSoundId),
    chatBrowserNotificationPreference: normalizeChatBrowserNotificationPreference(source?.chatBrowserNotificationPreference),
    language: source?.language === "en" || source?.language === "zh-CN" ? source.language : "system",
    submitWhileRunning: normalizeSubmitWhileRunning(source?.submitWhileRunning),
    terminal: {
      scrollbackLines: clampNumber(source?.terminal?.scrollbackLines, DEFAULT_TERMINAL_SCROLLBACK, MIN_TERMINAL_SCROLLBACK, MAX_TERMINAL_SCROLLBACK),
      minColumnWidth: clampNumber(source?.terminal?.minColumnWidth, DEFAULT_TERMINAL_MIN_COLUMN_WIDTH, MIN_TERMINAL_MIN_COLUMN_WIDTH, MAX_TERMINAL_MIN_COLUMN_WIDTH),
    },
    editor: {
      preset: editorPreset,
      commandTemplate: normalizeEditorCommandTemplate(source?.editor?.commandTemplate, editorPreset),
    },
    defaultProvider: normalizeDefaultProvider(source?.defaultProvider),
    providerDefaults: normalizeProviderDefaults(source?.providerDefaults),
    memory: normalizeMemory(source?.memory),
    memoryPreview: normalizeMemoryPreview(source?.memoryPreview),
    remoteAccess: normalizeRemoteAccess(source?.remoteAccess),
    warning: null,
    filePathDisplay: formatDisplayPath(filePath),
  }

  const shouldWrite = JSON.stringify(source ? toComparablePayload(source) : null) !== JSON.stringify(toFilePayload(state))
  state.warning = warnings.length > 0
    ? `Some settings were reset to defaults: ${warnings.join("; ")}`
    : null

  return {
    payload: state,
    warning: state.warning,
    shouldWrite,
  }
}

function toComparablePayload(source: AppSettingsFile) {
  return {
    browserSettingsMigrated: source.browserSettingsMigrated,
    theme: source.theme,
    chatSoundPreference: source.chatSoundPreference,
    chatSoundId: source.chatSoundId,
    chatBrowserNotificationPreference: source.chatBrowserNotificationPreference,
    language: source.language,
    submitWhileRunning: source.submitWhileRunning,
    terminal: source.terminal,
    editor: source.editor,
    defaultProvider: source.defaultProvider,
    providerDefaults: source.providerDefaults,
    memory: source.memory,
    memoryPreview: source.memoryPreview,
    remoteAccess: source.remoteAccess,
  }
}

function applyPatch(state: AppSettingsState, patch: AppSettingsPatch): AppSettingsState {
  return normalizeAppSettings({
    ...toFilePayload(state),
    ...patch,
    terminal: {
      ...state.terminal,
      ...patch.terminal,
    },
    editor: {
      ...state.editor,
      ...patch.editor,
    },
    providerDefaults: {
      claude: {
        ...state.providerDefaults.claude,
        ...patch.providerDefaults?.claude,
        modelOptions: {
          ...state.providerDefaults.claude.modelOptions,
          ...patch.providerDefaults?.claude?.modelOptions,
        },
      },
      codex: {
        ...state.providerDefaults.codex,
        ...patch.providerDefaults?.codex,
        modelOptions: {
          ...state.providerDefaults.codex.modelOptions,
          ...patch.providerDefaults?.codex?.modelOptions,
        },
      },
      opencode: { ...state.providerDefaults.opencode, ...patch.providerDefaults?.opencode, modelOptions: { ...state.providerDefaults.opencode.modelOptions, ...patch.providerDefaults?.opencode?.modelOptions }, planMode: false },
      antigravity: {
        ...state.providerDefaults.antigravity,
        ...patch.providerDefaults?.antigravity,
        modelOptions: {
          ...state.providerDefaults.antigravity.modelOptions,
          ...patch.providerDefaults?.antigravity?.modelOptions,
        },
        planMode: (patch.providerDefaults?.antigravity?.planMode ?? state.providerDefaults.antigravity.planMode) === true,
      },
      devin: { ...state.providerDefaults.devin, ...patch.providerDefaults?.devin, modelOptions: {}, planMode: false },
      omp: { ...state.providerDefaults.omp, ...patch.providerDefaults?.omp, modelOptions: {}, planMode: false },
      pi: {
        ...state.providerDefaults.pi,
        ...patch.providerDefaults?.pi,
        modelOptions: {
          ...state.providerDefaults.pi.modelOptions,
          ...patch.providerDefaults?.pi?.modelOptions,
        },
      },
    },
    memory: {
      ...state.memory,
      ...patch.memory,
    },
    memoryPreview: {
      ...state.memoryPreview,
      ...patch.memoryPreview,
    },
    remoteAccess: {
      ...state.remoteAccess,
      ...patch.remoteAccess,
    },
  }, state.filePathDisplay).payload
}

export async function readAppSettingsSnapshot(filePath = getSettingsFilePath(homedir())) {
  try {
    const text = await readFile(filePath, "utf8")
    if (!text.trim()) {
      const normalized = normalizeAppSettings(undefined, filePath)
      return {
        ...toSnapshot(normalized.payload),
        warning: "Settings file was empty. Using defaults.",
      } satisfies AppSettingsSnapshot
    }

    return toSnapshot(normalizeAppSettings(JSON.parse(text), filePath).payload)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return toSnapshot(normalizeAppSettings(undefined, filePath).payload)
    }
    if (error instanceof SyntaxError) {
      return {
        ...toSnapshot(normalizeAppSettings(undefined, filePath).payload),
        warning: "Settings file is invalid JSON. Using defaults.",
      } satisfies AppSettingsSnapshot
    }
    throw error
  }
}

export class AppSettingsManager {
  readonly filePath: string
  private watcher: FSWatcher | null = null
  private state: AppSettingsState
  private readonly listeners = new Set<(snapshot: AppSettingsSnapshot) => void>()

  constructor(filePath = getSettingsFilePath(homedir())) {
    this.filePath = filePath
    this.state = normalizeAppSettings(undefined, filePath).payload
  }

  async initialize() {
    await mkdir(path.dirname(this.filePath), { recursive: true })
    await this.reload({ persistNormalized: true })
    this.startWatching()
  }

  dispose() {
    this.watcher?.close()
    this.watcher = null
    this.listeners.clear()
  }

  getSnapshot() {
    return toSnapshot(this.state)
  }

  getState() {
    return this.state
  }

  onChange(listener: (snapshot: AppSettingsSnapshot) => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async reload(options?: { persistNormalized?: boolean }) {
    const nextState = await this.readState(options)
    this.setState(nextState)
  }

  async writePatch(patch: AppSettingsPatch) {
    const nextState = {
      ...applyPatch(this.state, patch),
      warning: null,
      filePathDisplay: formatDisplayPath(this.filePath),
    }
    await mkdir(path.dirname(this.filePath), { recursive: true })
    await writeFile(this.filePath, `${JSON.stringify(toFilePayload(nextState), null, 2)}\n`, "utf8")
    this.setState(nextState)
    return toSnapshot(nextState)
  }

  private async readState(options?: { persistNormalized?: boolean }) {
    const file = Bun.file(this.filePath)

    try {
      const text = await file.text()
      const hasText = text.trim().length > 0
      const normalized = normalizeAppSettings(hasText ? JSON.parse(text) : undefined, this.filePath)
      if (options?.persistNormalized && (!hasText || normalized.shouldWrite)) {
        await writeFile(this.filePath, `${JSON.stringify(toFilePayload(normalized.payload), null, 2)}\n`, "utf8")
      }
      return {
        ...normalized.payload,
        warning: !hasText ? "Settings file was empty. Using defaults." : normalized.warning,
      } satisfies AppSettingsState
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT" && !(error instanceof SyntaxError)) {
        throw error
      }

      const normalized = normalizeAppSettings(undefined, this.filePath)
      if (options?.persistNormalized) {
        await writeFile(this.filePath, `${JSON.stringify(toFilePayload(normalized.payload), null, 2)}\n`, "utf8")
      }
      return {
        ...normalized.payload,
        warning: error instanceof SyntaxError ? "Settings file is invalid JSON. Using defaults." : null,
      } satisfies AppSettingsState
    }
  }

  private setState(state: AppSettingsState) {
    this.state = state
    const snapshot = toSnapshot(state)
    for (const listener of this.listeners) {
      listener(snapshot)
    }
  }

  private startWatching() {
    this.watcher?.close()
    try {
      this.watcher = watch(path.dirname(this.filePath), { persistent: false }, (_eventType, filename) => {
        if (filename && filename !== path.basename(this.filePath)) {
          return
        }
        void this.reload().catch((error: unknown) => {
          console.warn(`${LOG_PREFIX} Failed to reload settings:`, error)
        })
      })
      // A watched directory can vanish under the watcher (temp data dirs in
      // tests, aggressive cleanup tools). Without a listener that surfaces as
      // an UNCAUGHT 'error' event and kills the process.
      this.watcher.on("error", (error: unknown) => {
        console.warn(`${LOG_PREFIX} Settings watcher error:`, error)
        this.watcher?.close()
        this.watcher = null
      })
    } catch (error) {
      console.warn(`${LOG_PREFIX} Failed to watch settings file:`, error)
      this.watcher = null
    }
  }
}
