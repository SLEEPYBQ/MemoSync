import { useState, type ReactNode } from "react"
import { ArrowUpCircle, Check, ChevronRight, Copy, Layers, Loader2, MoreHorizontal, RefreshCw, SquareTerminal } from "lucide-react"
import { isLocalAcpProvider } from "../../../shared/types"
import {
  ENGINE_PROTOCOLS,
  ENGINES_WITH_ACCOUNT_MODE,
  compatibleEndpointForEngine,
  memoryAnalysisTarget,
  type ApiConnection,
  type ApiProtocol,
  type EngineId,
  type EngineSetup,
  type EngineStatus,
  type MemoryAnalysisTarget,
} from "../../../shared/model-access"
import type { AppSocket } from "../socket"
import { t, useI18n } from "../../i18n"
import { translateUiText } from "../../i18n/uiText"
import { engineProblemMessage, incompatibleConnectionMessage } from "../../model-access/modelAccess"
import { Button } from "../../components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogBody,
  DialogFooter,
} from "../../components/ui/dialog"
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover"
import { SelectItem } from "../../components/ui/select"
import {
  SETTINGS_ICON_BUTTON_CLASS,
  SettingsActionButton,
  SettingsNotice,
  SettingsRow,
  SettingsSegmented,
  SettingsSelect,
} from "./shared"
import { BrandTile, ENGINE_BRANDS } from "../../components/brand/BrandIcon"
import { SETTINGS_ROWS } from "./registry"
import { cn } from "../../lib/utils"
import { CONNECTION_FIELD_CLASS, Hint, MODEL_ACCESS_FOCUS_CLASS } from "./modelAccessUi"

const ENGINE_NAMES = { claude: "Claude Code", codex: "Codex", pi: "Pi", opencode: "OpenCode", antigravity: "Antigravity", devin: "Devin Local", omp: "OMP" }

export function antigravityInstallCommand(hostPlatform?: NodeJS.Platform) {
  return hostPlatform === "win32"
    ? "irm https://antigravity.google/cli/install.ps1 | iex"
    : "curl -fsSL https://antigravity.google/cli/install.sh | bash"
}

export function EngineCard({
  engine,
  status,
  hostPlatform,
  connections,
  socket,
  onAddConnection,
  expanded,
  onToggle,
  children,
}: {
  engine: EngineId
  status?: EngineStatus
  /** Host OS running the MemoSync server and engine executables. */
  hostPlatform?: NodeJS.Platform
  connections: ApiConnection[]
  socket?: Pick<AppSocket, "command">
  onAddConnection: (protocol: ApiProtocol) => void
  /** Engines list as one card of overview rows; a row opens to its settings. */
  expanded: boolean
  onToggle: () => void
  children: ReactNode
}) {
  useI18n()
  const [path, setPath] = useState("")
  const [pathOpen, setPathOpen] = useState(false)
  const [analysisChoice, setAnalysisChoice] = useState<{ connection: ApiConnection; model: string; target: MemoryAnalysisTarget } | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const setup = status?.setup
  const access = setup?.access
  const executable = status?.executable
  const selectedConnection =
    access?.mode === "connection" ? connections.find((c) => c.id === access.connectionId) : undefined
  async function command(action: () => Promise<unknown>, onSuccess?: () => void) {
    if (pending) return
    setPending(true)
    setError(null)
    try {
      await action()
      onSuccess?.()
    } catch (reason) {
      setError(reason instanceof Error ? translateUiText(reason.message) : t("modelAccess:commandFailed"))
    } finally {
      setPending(false)
    }
  }
  function setSetup(next: EngineSetup) {
    if (socket) void command(() => socket.command({ type: "modelAccess.setEngine", engine, setup: next }))
  }
  function chooseConnection(connectionId: string) {
    if (connectionId === "__add__") {
      onAddConnection(ENGINE_PROTOCOLS[engine][0])
      return
    }
    const connection = connections.find((c) => c.id === connectionId)
    if (setup)
      setSetup({ ...setup, access: { mode: "connection", connectionId, defaultModel: connection?.models[0]?.id } })
  }
  const sourceKeys = {
    configured: "sourceConfigured",
    path: "sourcePath",
    "known-dir": "sourceKnown",
    bundled: "sourceBundled",
  } as const
  const belowMinimum = executable?.state === "incompatible" && executable.belowMinimum === true
  // Pi is held to one major line, so a mismatch can also mean newer than MemoSync supports.
  const piUnsupported = engine === "pi" && executable?.state === "incompatible" && !belowMinimum
  // OpenCode majors without a verified server adapter read as "too old": the
  // fix is picking a compatible executable, so no upgrade/minimum/copy UI.
  const opencodeUnsupported = engine === "opencode" && executable?.state === "incompatible" && !belowMinimum
  const upgrade = status?.upgrade
  const upgrading = upgrade?.state === "running"
  const localEngine = isLocalAcpProvider(engine)
  const badgeKey = !status
    ? "loadingShort"
    : status.ready
      ? "ready"
      : status.problem === "local-acp-disabled"
        ? "localAcpDisabled"
        : executable?.state === "missing"
          ? "notFoundStatus"
          : executable?.state === "incompatible"
            ? (piUnsupported || opencodeUnsupported) ? "unsupportedVersionStatus" : "oldVersionStatus"
            : executable?.state === "broken"
              ? "brokenStatus"
              : "notReadyStatus"
  const installCommand = localEngine
    ? ""
    : engine === "claude"
      ? "npm install -g @anthropic-ai/claude-code"
      : engine === "pi"
        ? "npm install -g --ignore-scripts @earendil-works/pi-coding-agent"
        : engine === "opencode"
          ? "npm install -g opencode-ai"
          : engine === "antigravity"
            ? antigravityInstallCommand(hostPlatform)
            : "npm install -g @openai/codex"
  // Opt-in analysis models for local ACP engines: user-saved connections only,
  // endpoint pinned by the shared validator (chat/responses, listed model).
  const analysisChoices = localEngine
    ? connections
        .filter((connection) => !connection.readOnly)
        .flatMap((connection) =>
          connection.models
            .map((model) => ({ connection, model: model.id, target: memoryAnalysisTarget(connection, model.id) }))
            .filter((choice): choice is { connection: ApiConnection; model: string; target: MemoryAnalysisTarget } => Boolean(choice.target)),
        )
    : []
  const analysisValue = setup?.memoryAnalysis ? JSON.stringify([setup.memoryAnalysis.connectionId, setup.memoryAnalysis.model]) : "__manual__"
  const supportsConnections = ENGINE_PROTOCOLS[engine].length > 0
  const bundledPi = engine === "pi" && (!executable || executable.state === "not-needed")
  const needsInstall = executable && !["ready", "not-needed"].includes(executable.state)
  const upgradeCommand = belowMinimum && !opencodeUnsupported ? executable.upgradeCommand : undefined
  const shownCommand = upgradeCommand ?? installCommand
  // Collapsed, the row says what is wrong; open, the notice below says it in full.
  const summary = !status
    ? null
    : !status.ready
      ? expanded ? null
        : status.problem === "local-acp-disabled"
          ? (executable?.version ? `v${executable.version}` : null)
          : status.problem === "account-signed-out" && !status.accountIsolated
            ? t("modelAccess:signedOutShort")
            : engineProblemMessage(status)
      : supportsConnections && access?.mode === "connection"
        ? (() => {
            const modelId = access.defaultModel ?? selectedConnection?.models[0]?.id
            const model = selectedConnection?.models.find((candidate) => candidate.id === modelId)
            return [selectedConnection?.name, model?.label ?? modelId].filter(Boolean).join(" · ")
          })()
        : [t("modelAccess:account"), executable?.version ? `v${executable.version}` : null].filter(Boolean).join(" · ")
  const detailsId = `engine-details-${engine}`
  return (
    <div data-engine={engine} data-access-mode={access?.mode} data-executable-state={executable?.state} data-expanded={expanded || undefined}>
      <div className="flex items-center gap-1 pr-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={onToggle}
          className="flex min-h-[60px] min-w-0 flex-1 cursor-pointer items-center gap-3 px-4 py-3 text-left outline-none focus-visible:bg-black/[0.03] dark:focus-visible:bg-white/[0.03]"
        >
          <BrandTile brand={ENGINE_BRANDS[engine]}>
            {engine === "devin" ? (
              <SquareTerminal data-provider-icon="devin" aria-hidden="true" />
            ) : engine === "omp" ? (
              <Layers data-provider-icon="omp" aria-hidden="true" />
            ) : undefined}
          </BrandTile>
          <span className="min-w-0 flex-1">
            <span className="block text-[13.5px] font-medium leading-5 text-foreground">{ENGINE_NAMES[engine]}</span>
            {summary ? (
              <span className={cn("block truncate text-[12.5px] leading-[18px]", status?.ready || status?.problem === "local-acp-disabled" ? "text-muted-foreground" : "text-cand-fg")}>
                {summary}
              </span>
            ) : null}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[12.5px] text-muted-foreground">
            <span className={cn("size-1.5 rounded-full", status?.ready ? "bg-success" : status && status.problem !== "local-acp-disabled" ? "bg-cand-dot" : "bg-muted-foreground/40")} />
            <span role="status">{t(`modelAccess:${badgeKey}`)}</span>
          </span>
          <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground/70 transition-transform duration-150", expanded && "rotate-90")} />
        </button>
        {!bundledPi ? (
          <Popover open={menuOpen} onOpenChange={setMenuOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={SETTINGS_ICON_BUTTON_CLASS}
                aria-label={t("modelAccess:engineActions", { engine: ENGINE_NAMES[engine] })}
                disabled={!socket || !status || pending || upgrading}
              >
                <MoreHorizontal className="size-4" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="model-access-ui w-48 p-1">
              <Button
                type="button"
                variant="ghost"
                className="w-full justify-start rounded-lg"
                size="sm"
                onClick={() => {
                  setPath(setup?.executablePath ?? "")
                  setError(null)
                  setMenuOpen(false)
                  setPathOpen(true)
                }}
              >
                {t("modelAccess:changePath")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="w-full justify-start rounded-lg"
                size="sm"
                onClick={() => {
                  setMenuOpen(false)
                  if (socket) void command(() => socket.command({ type: "modelAccess.refreshExecutables" }))
                }}
              >
                <RefreshCw className="size-4" />
                {t("modelAccess:refresh")}
              </Button>
            </PopoverContent>
          </Popover>
        ) : (
          // Keeps Pi's status and chevron in line with the rows that have a menu.
          <span aria-hidden="true" className="size-8 shrink-0" />
        )}
      </div>
      {expanded ? (
      <div id={detailsId} className="divide-y divide-border/60 border-t border-border/60 bg-black/[0.015] dark:bg-black/[0.12]">
        <SettingsRow
          title={t("modelAccess:executablePath")}
          description={
            bundledPi ? (
              t("modelAccess:piBundled")
            ) : executable?.path ? (
              <Hint
                text={[executable.path, executable.source ? t(`modelAccess:${sourceKeys[executable.source]}`) : ""]
                  .filter(Boolean)
                  .join(" · ")}
              >
                <span
                  tabIndex={0}
                  className={`flex min-w-0 max-w-full rounded-sm font-mono text-[11.5px] ${MODEL_ACCESS_FOCUS_CLASS}`}
                >
                  <span className="shrink-0 whitespace-pre">
                    {executable.version ?? t("modelAccess:versionUnknown")} ·{" "}
                  </span>
                  <span data-path-start className="min-w-0 truncate">
                    {executable.path.slice(0, -23)}
                  </span>
                  <span data-path-end className="shrink-0">
                    {executable.path.slice(-23)}
                  </span>
                </span>
              </Hint>
            ) : (
              t("modelAccess:autoDiscover")
            )
          }
        >
          {null}
        </SettingsRow>
        {status && !status.ready && status.problem !== "local-acp-disabled" ? (
          <div className="p-3">
            <SettingsNotice tone="warning">
              <p>
                {engineProblemMessage(status)}{" "}
                {needsInstall && engine !== "pi" && !opencodeUnsupported
                  ? t(
                      engine === "devin"
                        ? "modelAccess:installDevin"
                        : engine === "omp"
                          ? "modelAccess:installOmp"
                        : engine === "claude"
                        ? "modelAccess:installClaude"
                        : engine === "opencode"
                          ? "modelAccess:installOpencode"
                          : engine === "antigravity"
                            ? "modelAccess:installAntigravity"
                            : "modelAccess:installCodex",
                    )
                  : null}
              </p>
              {status.problemDetail ? (
                <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11.5px] leading-4">{status.problemDetail}</pre>
              ) : null}
              {status.problem === "connection-key-missing" ? <p>{t("modelAccess:keyMissingFix")}</p> : null}
              {status.problem === "connection-protocol-unsupported" ? <p>{t("modelAccess:protocolFix")}</p> : null}
              {executable?.state === "incompatible" && executable.minimumVersion && !piUnsupported && !opencodeUnsupported ? (
                <p>{t("modelAccess:minimumVersion", { version: executable.minimumVersion })}</p>
              ) : null}
              {needsInstall ? (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {/* Local ACP CLIs get a sentence, never a copyable command. */}
                  {piUnsupported || localEngine || opencodeUnsupported ? null : <><code className="min-w-0 flex-1 break-all text-xs">{shownCommand}</code>
                  <Hint text={t("modelAccess:copyCommand")}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={t("modelAccess:copyCommand")}
                      onClick={() => {
                        void navigator.clipboard
                          .writeText(shownCommand)
                          .then(() => setCopied(true))
                          .catch(() => setError(t("modelAccess:copyFailed")))
                      }}
                    >
                      {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                    </Button>
                  </Hint></>}
                  {upgradeCommand ? (
                    <SettingsActionButton
                      prominent
                      className={`text-xs ${MODEL_ACCESS_FOCUS_CLASS}`}
                      disabled={!socket || pending || upgrading}
                      icon={upgrading ? <Loader2 className="size-3.5 animate-spin" /> : <ArrowUpCircle className="size-3.5" />}
                      onClick={() => {
                        if (socket) void command(() => socket.command({ type: "modelAccess.upgradeExecutable", engine }))
                      }}
                    >
                      {t(upgrading ? "modelAccess:upgrading" : "modelAccess:upgrade")}
                    </SettingsActionButton>
                  ) : null}
                  <SettingsActionButton
                    className={`text-xs ${MODEL_ACCESS_FOCUS_CLASS}`}
                    disabled={!socket || pending || upgrading}
                    onClick={() => {
                      setPath(setup?.executablePath ?? "")
                      setPathOpen(true)
                    }}
                  >
                    {t("modelAccess:choosePath")}
                  </SettingsActionButton>
                </div>
              ) : null}
              {upgrade?.state === "failed" ? (
                <div className="mt-2" role="alert">
                  <p>{t("modelAccess:upgradeFailed")}</p>
                  <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[11.5px] leading-4">{upgrade.detail}</pre>
                </div>
              ) : null}
            </SettingsNotice>
          </div>
        ) : null}
        <fieldset disabled={!status || !socket || pending} className="min-w-0 divide-y divide-border/60">
          {localEngine ? (
            <>
              <SettingsRow
                {...(!status?.ready ? { def: engine === "devin" ? SETTINGS_ROWS.devinDefaults : SETTINGS_ROWS.ompDefaults } : {})}
                title={t("modelAccess:localAcpAccount")}
                description={t(engine === "devin" ? "modelAccess:devinNative" : "modelAccess:ompNative")}
              >
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!socket || pending || (!setup?.localAcpEnabled && (executable?.state !== "ready" || status?.accountIsolated))}
                  onClick={() =>
                    // Disabling the CLI always drops the analysis grant too —
                    // the field is meaningful only while local ACP is enabled.
                    setSetup({ ...setup, access: { mode: "account" }, localAcpEnabled: !setup?.localAcpEnabled, memoryAnalysis: undefined })
                  }
                >
                  {pending ? t("modelAccess:loadingShort") : t(setup?.localAcpEnabled ? "modelAccess:disableLocalAcp" : "modelAccess:enableLocalAcp")}
                </Button>
              </SettingsRow>
              <p className="px-4 py-2 text-[11.5px] leading-4 text-muted-foreground/70">{t("modelAccess:localAcpProbeNote")}</p>
              {setup?.localAcpEnabled ? (
                <SettingsRow
                  title={t("modelAccess:memoryAnalysis")}
                  description={analysisChoices.length ? t("modelAccess:memoryAnalysisDescription") : t("modelAccess:memoryAnalysisNoConnections")}
                >
                  <SettingsSelect
                    aria-label={t("modelAccess:memoryAnalysis")}
                    value={analysisValue}
                    onValueChange={(value) => {
                      if (value === "__manual__") {
                        if (setup.memoryAnalysis) setSetup({ ...setup, memoryAnalysis: undefined })
                        return
                      }
                      // Every enable goes through the disclosure dialog — never
                      // apply a picked target before the user confirms it.
                      const choice = analysisChoices.find((item) => JSON.stringify([item.connection.id, item.model]) === value)
                      if (choice) setAnalysisChoice(choice)
                    }}
                  >
                    <SelectItem value="__manual__">{t("modelAccess:memoryAnalysisManual")}</SelectItem>
                    {analysisChoices.map((choice) => (
                      <SelectItem key={JSON.stringify([choice.connection.id, choice.model])} value={JSON.stringify([choice.connection.id, choice.model])}>
                        {choice.connection.name} · {choice.model}
                      </SelectItem>
                    ))}
                    {setup.memoryAnalysis && !analysisChoices.some((item) => JSON.stringify([item.connection.id, item.model]) === analysisValue) ? (
                      <SelectItem value={analysisValue} disabled>
                        {t("modelAccess:memoryAnalysisMissing")}
                      </SelectItem>
                    ) : null}
                  </SettingsSelect>
                </SettingsRow>
              ) : null}
            </>
          ) : null}
          {!localEngine ? (
          <SettingsRow
            title={t("modelAccess:access")}
            description={t(
              engine === "pi"
                ? "modelAccess:piAccessDescription"
                : supportsConnections && access?.mode === "connection"
                  ? "modelAccess:connectionAccessDescription"
                  : "modelAccess:accountAccessDescription",
            )}
            wideControl={supportsConnections && engine !== "pi"}
          >
            {ENGINES_WITH_ACCOUNT_MODE.includes(engine) && supportsConnections ? (
              <SettingsSegmented
                aria-label={t("modelAccess:access")}
                value={access?.mode ?? "account"}
                options={[
                  { value: "account", label: t("modelAccess:account") },
                  { value: "connection", label: t("modelAccess:connection") },
                ]}
                onValueChange={(mode) => {
                  if (!setup) return
                  if (mode === "account") setSetup({ ...setup, access: { mode: "account" } })
                  // Nothing to switch to yet: go make one rather than fail on an empty choice.
                  else chooseConnection(connections.find((c) => compatibleEndpointForEngine(engine, c))?.id ?? "__add__")
                }}
              />
            ) : null}
          </SettingsRow>
          ) : null}
          {supportsConnections && (access?.mode === "connection" || engine === "pi") ? (
            <SettingsRow title={t("modelAccess:connectionRow")} description={status?.translated ? t("modelAccess:viaTranslation") : undefined}>
              <SettingsSelect
                aria-label={t("modelAccess:connection")}
                value={access?.mode === "connection" ? access.connectionId || "__empty__" : "__empty__"}
                onValueChange={chooseConnection}
              >
                <SelectItem value="__empty__" disabled>
                  {t("modelAccess:chooseConnection")}
                </SelectItem>
                {access?.mode === "connection" && access.connectionId && !selectedConnection ? (
                  <SelectItem value={access.connectionId} disabled>
                    {t("modelAccess:connectionMissing")}
                  </SelectItem>
                ) : null}
                {connections.map((connection) => {
                  const compatible = Boolean(compatibleEndpointForEngine(engine, connection))
                  return (
                    <SelectItem key={connection.id} value={connection.id} disabled={!compatible}>
                      {connection.name}
                      {compatible ? "" : ` (${incompatibleConnectionMessage(engine)})`}
                    </SelectItem>
                  )
                })}
                <SelectItem value="__add__">{t("modelAccess:addConnectionOption")}</SelectItem>
              </SettingsSelect>
            </SettingsRow>
          ) : null}
        </fieldset>
        {error && !pathOpen ? (
          <div className="p-3">
            <SettingsNotice>{error}</SettingsNotice>
          </div>
        ) : null}
        {children}
      </div>
      ) : null}
      <Dialog
        open={pathOpen}
        onOpenChange={(open) => {
          if (!pending) setPathOpen(open)
        }}
      >
        <DialogContent className="model-access-ui w-[calc(100%-2rem)]" size="md">
          <DialogHeader>
            <DialogTitle>{t("modelAccess:changePath")}</DialogTitle>
            <DialogDescription>{ENGINE_NAMES[engine]}</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              if (setup && socket)
                void command(
                  () =>
                    socket.command({
                      type: "modelAccess.setExecutablePath",
                      engine,
                      executablePath: path.trim() || null,
                    }),
                  () => setPathOpen(false),
                )
            }}
          >
            <DialogBody className="space-y-3">
              <label className="block space-y-2 text-xs text-muted-foreground">
                <span>{t("modelAccess:executablePath")}</span>
                <input
                  className={CONNECTION_FIELD_CLASS}
                  placeholder={t("modelAccess:autoDiscover")}
                  value={path}
                  onChange={(event) => setPath(event.target.value)}
                  disabled={pending}
                />
              </label>
              <Button type="button" variant="ghost" size="sm" onClick={() => setPath("")} disabled={pending}>
                {t("modelAccess:resetPath")}
              </Button>
              {error ? <SettingsNotice>{error}</SettingsNotice> : null}
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="ghost" size="sm" onClick={() => setPathOpen(false)} disabled={pending}>
                {t("modelAccess:cancel")}
              </Button>
              <Button type="submit" size="sm" disabled={pending}>
                {t("modelAccess:save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={Boolean(analysisChoice)}
        onOpenChange={(open) => {
          if (!open && !pending) setAnalysisChoice(null)
        }}
      >
        <DialogContent className="model-access-ui w-[calc(100%-2rem)]" size="md">
          <DialogHeader>
            <DialogTitle>{t("modelAccess:memoryAnalysis")}</DialogTitle>
            <DialogDescription>{t("modelAccess:memoryAnalysisConfirmTitle", { engine: ENGINE_NAMES[engine] })}</DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <dl className="space-y-1 text-[12.5px]">
              <div className="flex gap-2">
                <dt className="shrink-0 text-muted-foreground">{t("modelAccess:connection")}</dt>
                <dd className="min-w-0 break-all font-medium">{analysisChoice?.connection.name}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="shrink-0 text-muted-foreground">{t("modelAccess:memoryAnalysisModel")}</dt>
                <dd className="min-w-0 break-all font-mono text-[11.5px]">{analysisChoice?.model}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="shrink-0 text-muted-foreground">{t("modelAccess:memoryAnalysisEndpoint")}</dt>
                <dd className="min-w-0 break-all font-mono text-[11.5px]">
                  {analysisChoice ? `${analysisChoice.target.protocol} ${analysisChoice.target.baseUrl}` : ""}
                </dd>
              </div>
            </dl>
            <p className="text-[11.5px] leading-4 text-muted-foreground">{t("modelAccess:memoryAnalysisDisclosure")}</p>
            {error ? <SettingsNotice>{error}</SettingsNotice> : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setAnalysisChoice(null)} disabled={pending}>
              {t("modelAccess:cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={pending || !setup?.localAcpEnabled || !socket}
              onClick={() => {
                // A snapshot is stale once the CLI is disabled under the open
                // dialog — never re-enable it from the old setup object.
                if (setup?.localAcpEnabled && socket && analysisChoice)
                  void command(
                    () =>
                      socket.command({
                        type: "modelAccess.setEngine",
                        engine,
                        setup: { ...setup, memoryAnalysis: analysisChoice.target },
                      }),
                    () => setAnalysisChoice(null),
                  )
              }}
            >
              {t("modelAccess:memoryAnalysisEnable")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
