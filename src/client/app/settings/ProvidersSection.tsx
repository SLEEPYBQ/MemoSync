import { translateUiText } from "../../i18n/uiText"
import { t, useI18n } from "../../i18n"
import { EngineCard } from "./EngineCard"
import { ConnectionDialog, ConnectionsSection } from "./ConnectionsSection"
import { useModelAccessStore } from "../../model-access/modelAccess"
import { useEffect, useState } from "react"
import type { ApiProtocol, EngineId } from "../../../shared/model-access"
import type {
  AgentProvider,
  AppSettingsPatch,
  ClaudeModelOptions,
  CodexModelOptions,
  PiModelOptions,
} from "../../../shared/types"
import { AGENT_PROVIDERS, isLocalAcpProvider } from "../../../shared/types"
import { ChatPreferenceControls, type ModelOptionChange } from "../../components/chat-ui/ChatPreferenceControls"
import { SelectItem } from "../../components/ui/select"
import { useChatPreferencesStore } from "../../stores/chatPreferencesStore"
import type { AppState } from "../useAppState"
import { SETTINGS_ROWS, type SettingsRowDef } from "./registry"
import {
  SettingsErrorBanner,
  SettingsGroups,
  SettingsGroup,
  SettingsRow,
  SettingsSelect,
} from "./shared"

const DEFAULTS_ROWS: Record<AgentProvider, SettingsRowDef> = {
  claude: SETTINGS_ROWS.claudeDefaults,
  codex: SETTINGS_ROWS.codexDefaults,
  pi: SETTINGS_ROWS.piDefaults,
  opencode: SETTINGS_ROWS.opencodeDefaults,
  antigravity: SETTINGS_ROWS.antigravityDefaults,
  devin: SETTINGS_ROWS.devinDefaults,
  omp: SETTINGS_ROWS.ompDefaults,
}

/** The option a picker change sets on that provider's saved defaults, if it is one this provider has. */
function modelOptionsPatch(
  provider: AgentProvider,
  change: ModelOptionChange,
): Partial<ClaudeModelOptions | CodexModelOptions | PiModelOptions> | null {
  switch (change.type) {
    case "claudeReasoningEffort":
      return provider === "claude" ? { reasoningEffort: change.effort, ultracode: false } : null
    case "ultracode":
      return provider === "claude" ? { ultracode: change.ultracode } : null
    case "contextWindow":
      return provider === "claude" ? { contextWindow: change.contextWindow } : null
    case "codexReasoningEffort":
      return provider === "codex" ? { reasoningEffort: change.effort } : null
    case "fastMode":
      return provider === "codex" ? { fastMode: change.fastMode } : null
    case "piReasoningEffort":
      return provider === "pi" ? { reasoningEffort: change.effort } : null
    default:
      return null
  }
}

/** A deep link (/settings/providers#claudeDefaults) opens the engine that holds its row. */
function engineFromHash(rawHash = typeof window === "undefined" ? "" : window.location.hash): EngineId[] {
  const hash = rawHash.replace(/^#/, "")
  return (Object.entries(DEFAULTS_ROWS) as [EngineId, SettingsRowDef][])
    .filter(([, row]) => row.id === hash)
    .map(([engine]) => engine)
}

export function ProvidersSection({
  state,
  defaultExpanded,
  hash,
}: {
  state: Pick<AppState, "handleWriteAppSettings" | "availableProviders"> & Partial<Pick<AppState, "socket" | "localProjects">>
  /** Engines open on first render (tests); otherwise only the one a deep link targets. */
  defaultExpanded?: readonly EngineId[]
  /** The page's current location hash, so search jumps open the target engine. */
  hash?: string
}) {
  useI18n()
  const preferences = useChatPreferencesStore()
  const [error, setError] = useState<string | null>(null)
  const providers = state.availableProviders
  const snapshot = useModelAccessStore((s) => s.snapshot)
  const hostPlatform = snapshot?.hostPlatform ?? state.localProjects?.machine.platform
  const [adding, setAdding] = useState<{ protocol?: ApiProtocol } | null>(null)
  const [expandedEngines, setExpandedEngines] = useState<ReadonlySet<EngineId>>(() => new Set(defaultExpanded ?? engineFromHash(hash)))
  useEffect(() => {
    const targets = engineFromHash(hash)
    if (targets.length) setExpandedEngines((current) => new Set([...current, ...targets]))
  }, [hash])
  const toggleEngine = (engine: EngineId) => setExpandedEngines((current) => {
    const next = new Set(current)
    if (next.has(engine)) next.delete(engine)
    else next.add(engine)
    return next
  })

  async function save(patch: AppSettingsPatch) {
    try {
      setError(null)
      await state.handleWriteAppSettings(patch)
    } catch (error) {
      setError(error instanceof Error ? error.message : t("settings:unableToSaveProviderSettings"))
    }
  }

  function renderDefaults(provider: AgentProvider) {
    const defaults = preferences.providerDefaults[provider]
    const engineStatus = snapshot?.engines[provider]
    // Nested model defaults appear only once the local account catalog is live.
    if (isLocalAcpProvider(provider) && !engineStatus?.ready) return null
    const setup = engineStatus?.setup
    const access = setup?.access
    const connectionMode = provider !== "antigravity" && access?.mode === "connection"
    return (
      <SettingsRow
        key={provider}
        def={DEFAULTS_ROWS[provider]}
        title={t("modelAccess:defaults")}
        description={null}
        wideControl
        alignStart
      >
        <div className="min-w-0 max-w-full @2xl:max-w-[420px]">
          <ChatPreferenceControls
            availableProviders={providers}
            selectedProvider={provider}
            showProviderPicker={false}
            useModelAccess={connectionMode}
            selectedConnectionOnly
            connectionId={connectionMode ? access.connectionId : undefined}
            providerLocked
            model={
              connectionMode
                ? (access.defaultModel ??
                  snapshot?.connections.find((connection) => connection.id === access.connectionId)?.models[0]?.id ??
                  t("modelAccess:chooseModel"))
                : defaults.model
            }
            modelOptions={defaults.modelOptions}
            onModelChange={(_, model) => {
              if (setup && connectionMode && state.socket) {
                setError(null)
                void state.socket
                  .command({
                    type: "modelAccess.setEngine",
                    engine: provider,
                    setup: { ...setup, access: { ...access, defaultModel: model } },
                  })
                  .catch((reason) =>
                    setError(reason instanceof Error ? reason.message : t("modelAccess:commandFailed")),
                  )
                return
              }
              preferences.setProviderDefaultModel(provider, model)
              void save({ providerDefaults: { [provider]: { model } } })
            }}
            onModelOptionChange={(change) => {
              const modelOptions = modelOptionsPatch(provider, change)
              if (!modelOptions) return
              preferences.setProviderDefaultModelOptions(provider, modelOptions)
              void save({
                providerDefaults: { [provider]: { modelOptions: { ...defaults.modelOptions, ...modelOptions } } },
              })
            }}
            planMode={defaults.planMode}
            onPlanModeChange={(planMode) => {
              preferences.setProviderDefaultPlanMode(provider, planMode)
              void save({ providerDefaults: { [provider]: { planMode } } })
            }}
            includePlanMode={provider !== "pi" && provider !== "opencode" && !isLocalAcpProvider(provider)}
            className="justify-start flex-wrap"
          />
        </div>
      </SettingsRow>
    )
  }

  return (
    <div className="model-access-ui @container">
      {error ? <SettingsErrorBanner message={translateUiText(error)} /> : null}
      <SettingsGroups>
        <SettingsGroup>
          <SettingsRow def={SETTINGS_ROWS.defaultProvider}>
            <SettingsSelect
              aria-label={t("settings:defaultProvider")}
              value={preferences.defaultProvider}
              onValueChange={(value) => {
                preferences.setDefaultProvider(value as "last_used" | AgentProvider)
                void save({ defaultProvider: value as "last_used" | AgentProvider })
              }}
            >
              <SelectItem value="last_used">{t("settings:lastUsed")}</SelectItem>
              {providers.map((provider) => {
                // Only an opted-in, ready local account can be the default —
                // a stored one stays recognizable but disabled.
                const localUnavailable = isLocalAcpProvider(provider.id) && !snapshot?.engines[provider.id]?.ready
                if (localUnavailable && provider.id !== preferences.defaultProvider) return null
                return (
                  <SelectItem key={provider.id} value={provider.id} disabled={localUnavailable}>
                    {provider.id === "claude" ? "Claude Code" : provider.label}
                  </SelectItem>
                )
              })}
            </SettingsSelect>
          </SettingsRow>
        </SettingsGroup>
        <section id={SETTINGS_ROWS.modelEngines.id} data-settings-row className="scroll-mt-6 rounded-xl">
          <SettingsGroup title={t("modelAccess:engines")}>
            {AGENT_PROVIDERS.map((engine) => (
              <EngineCard
                key={engine}
                engine={engine}
                status={snapshot?.engines[engine]}
                hostPlatform={hostPlatform}
                connections={snapshot?.connections ?? []}
                socket={state.socket}
                onAddConnection={(protocol) => setAdding({ protocol })}
                expanded={expandedEngines.has(engine)}
                onToggle={() => toggleEngine(engine)}
              >
                {renderDefaults(engine)}
              </EngineCard>
            ))}
          </SettingsGroup>
        </section>
        <div id={SETTINGS_ROWS.apiConnections.id} data-settings-row className="scroll-mt-6 rounded-xl">
          <ConnectionsSection
            connections={snapshot?.connections ?? []}
            presets={snapshot?.presets ?? []}
            socket={state.socket}
            onAddConnection={() => setAdding({})}
          />
        </div>
      </SettingsGroups>
      {adding && state.socket ? (
        <ConnectionDialog
          presets={snapshot?.presets ?? []}
          initialProtocol={adding.protocol}
          socket={state.socket}
          onClose={() => setAdding(null)}
        />
      ) : null}
    </div>
  )
}
