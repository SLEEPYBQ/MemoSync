import { translateUiText } from "../i18n/uiText"
import { Trans } from "react-i18next"
import { t, useI18n } from "../i18n"
import {
  ArrowLeftRight,
  BrainCircuit,
  Check,
  ChevronDown,
  ChevronRight,
  CodeXml,
  Copy,
  Folder,
  Inbox,
  Loader2,
  Monitor,
  Plus,
  Terminal,
} from "lucide-react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type DragEvent, type ReactNode } from "react"
import { useNavigate } from "react-router-dom"
import { DISPLAY_NAME, getCliInvocation, SDK_CLIENT_APP } from "../../shared/branding"
import type { LocalProjectsSnapshot } from "../../shared/types"
import { PageHeader } from "../app/PageHeader"
import type { AppSocket, SocketStatus } from "../app/socket"
import { useLandingDraft } from "../app/useLandingDraft"
import { useRuntimeCommands } from "../app/ChatPage/useRuntimeCommands"
import { hasFileDragTypes } from "../app/ChatPage/utils"
import { NEW_CHAT_COMPOSER_ID, useChatPreferencesStore } from "../stores/chatPreferencesStore"
import type { ChatHarnessSnapshot } from "../../shared/harness-capabilities"
import type { AppState } from "../app/useAppState"
import { copyTextToClipboard } from "../lib/clipboard"
import { getPathBasename } from "../lib/formatters"
import { landingHeadline, resolveLandingProjectPath, summarizeMemoriesForLanding } from "../lib/landing"
import { memoriesApi } from "../lib/memoriesApi"
import { MEMORY_SCOPE_TEXT_CLASSES } from "../lib/memoryCitations"
import { useMemoryStore } from "../stores/memoryStore"
import { BrandIcon } from "./BrandMark"
import { ChatInput } from "./chat-ui/ChatInput"
import { InputPopover, PopoverMenuItem } from "./chat-ui/ChatPreferenceControls"
import { NewProjectModal } from "./NewProjectModal"
import { Button } from "./ui/button"

interface LocalDevProps {
  connectionStatus: SocketStatus
  ready: boolean
  snapshot: LocalProjectsSnapshot | null
  commandError: string | null
  newProjectOpen: boolean
  onNewProjectOpenChange: (open: boolean) => void
  onCreateProject: (project: { mode: "new" | "existing"; localPath: string; title: string }) => Promise<void>
  socket: AppSocket
  onSend: AppState["handleSend"]
  availableProviders: AppState["availableProviders"]
  /** Saved projects can accept uploads even before their hidden draft is ready. */
  projectIdByPath: Record<string, string>
}

export function LandingProjectMenu({
  projectPaths,
  selectedPath,
  onPickPath,
  onAddProject,
}: {
  projectPaths: string[]
  selectedPath: string | null
  onPickPath: (path: string) => void
  onAddProject: () => void
}) {
  useI18n()
  return (
    <>
      {projectPaths.map((path) => (
        <PopoverMenuItem
          key={path}
          selected={path === selectedPath}
          icon={<Folder className="h-4 w-4 text-muted-foreground" />}
          label={getPathBasename(path)}
          description={path}
          onClick={() => onPickPath(path)}
        />
      ))}
      <PopoverMenuItem
        selected={false}
        icon={<Plus className="h-4 w-4 text-muted-foreground" />}
        label={t("chat:addProject")}
        onClick={onAddProject}
      />
    </>
  )
}

function CopyButton({ text }: { text: string }) {
  useI18n()
  const [copied, setCopied] = useState(false)

  async function handleCopy() {
    if (!await copyTextToClipboard(text)) return
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-8 w-8 text-muted-foreground hover:text-foreground"
      onClick={() => void handleCopy()}
    >
      {copied ? <Check className="h-4 w-4 text-green-400" /> : <Copy className="h-4 w-4" />}
    </Button>
  )
}

function CodeBlock({ children }: { children: string }) {
  useI18n()
  return (
    <div className="grid grid-cols-[1fr_auto] items-center group bg-background border border-border text-foreground rounded-xl p-1.5 pl-3 font-mono text-sm">
      <pre className="inline-flex items-center gap-2 overflow-x-auto">
        <ChevronRight className="inline h-4 w-4 opacity-40" />
        <code>{children}</code>
      </pre>
      <CopyButton text={children} />
    </div>
  )
}

function InfoCard({ children }: { children: ReactNode }) {
  useI18n()
  return <div className="bg-card border border-border rounded-2xl p-4">{children}</div>
}

function SectionHeader({ children }: { children: ReactNode }) {
  useI18n()
  return (
    <h2 className="text-[13px] font-medium text-muted-foreground uppercase tracking-wider mb-3">
      {children}
    </h2>
  )
}

function HowItWorksItem({
  icon: Icon,
  title,
  subtitle,
  iconClassName,
}: {
  icon: ComponentType<{ className?: string }>
  title: string
  subtitle: string
  iconClassName?: string
}) {
  useI18n()
  return (
    <div className="flex flex-col items-center gap-0">
      <div className="p-3 mb-2 rounded-xl bg-background border border-border">
        <Icon className={iconClassName || "h-8 w-8 text-muted-foreground"} />
      </div>
      <span className="text-sm font-medium">{title}</span>
      <span className="text-xs text-muted-foreground">{subtitle}</span>
    </div>
  )
}

function HowItWorksConnector() {
  useI18n()
  return <ArrowLeftRight className="h-4 w-4 text-muted-foreground" />
}

function Step({
  number,
  title,
  children,
}: {
  number: number
  title: string
  children: ReactNode
}) {
  useI18n()
  return (
    <div className="flex gap-4">
      <div className="flex-1 min-w-0">
        <div className="grid grid-cols-[auto_1fr] items-baseline gap-3">
          <div className="flex-shrink-0 flex items-center justify-center font-medium text-logo">{number}.</div>
          <h3 className="font-medium text-foreground mb-2">{title}</h3>
        </div>
        <div className="text-muted-foreground text-sm space-y-3">{children}</div>
      </div>
    </div>
  )
}

// Landing counts come from the shared memory store plus one needs-attention
// probe per visit — the same sources the sidebar badge polls.
function useLandingMemorySummary(enabled: boolean) {
  useI18n()
  const items = useMemoryStore((s) => s.items)
  const status = useMemoryStore((s) => s.status)
  const loadAll = useMemoryStore((s) => s.loadAll)
  const [attentionCount, setAttentionCount] = useState(0)

  useEffect(() => {
    if (!enabled) return
    if (status === "idle") void loadAll()
    let disposed = false
    const probe = () => {
      void memoriesApi
        .needsAttention()
        .then((attention) => {
          if (!disposed) setAttentionCount(attention.items.length)
        })
        .catch(() => {
          // keep the last count — a missed probe must not blank the card
        })
    }
    probe()
    // Poll like the sidebar badge (60s) so a conflict raised while the user
    // lingers on the landing surfaces here too, instead of a stale green check
    // that contradicts the sidebar red dot (BUG LAND-4).
    const interval = window.setInterval(() => {
      if (!document.hidden) probe()
    }, 60_000)
    const onFocus = () => probe()
    window.addEventListener("focus", onFocus)
    return () => {
      disposed = true
      window.clearInterval(interval)
      window.removeEventListener("focus", onFocus)
    }
  }, [enabled, status, loadAll])

  const summary = useMemo(() => summarizeMemoriesForLanding(items), [items])
  return { summary, attentionCount }
}

function CardBadge({ count, countTitle }: { count: number; countTitle: string }) {
  useI18n()
  if (count > 0) {
    return (
      <span
        title={countTitle}
        className="absolute right-3 top-3 flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-medium leading-none text-primary-foreground"
      >
        {count}
      </span>
    )
  }
  return null
}

function FeatureCard({
  icon: Icon,
  title,
  description,
  badge,
  onClick,
}: {
  icon: ComponentType<{ className?: string }>
  title: string
  description: ReactNode
  badge?: ReactNode
  onClick: () => void
}) {
  useI18n()
  return (
    <button
      type="button"
      onClick={onClick}
      className="relative flex w-full flex-col items-start gap-1.5 rounded-xl bg-card p-3.5 pr-9 text-left shadow-card transition-shadow hover:shadow-composer sm:w-[240px]"
    >
      {badge}
      <Icon className="mb-1 size-4 text-muted-foreground" />
      <span className="text-[13px] font-medium text-foreground">{title}</span>
      <span className="text-xs leading-5 text-muted-foreground">{description}</span>
    </button>
  )
}

export function LocalDev(props: LocalDevProps) {
  useI18n()
  return <LocalDevContent {...props} />
}

export function LocalDevContent({
  connectionStatus,
  ready,
  snapshot,
  commandError,
  newProjectOpen,
  onNewProjectOpenChange,
  onCreateProject,
  socket,
  onSend,
  availableProviders,
  projectIdByPath,
}: LocalDevProps & { }) {
  useI18n()
  const navigate = useNavigate()
  const projects = useMemo(() => snapshot?.projects ?? [], [snapshot?.projects])
  const projectPaths = useMemo(() => projects.map((project) => project.localPath), [projects])
  const isConnecting = connectionStatus === "connecting" || !ready
  const isConnected = connectionStatus === "connected" && ready

  const [pickedPath, setPickedPath] = useState<string | null>(null)
  const selectedPath = resolveLandingProjectPath(projectPaths, pickedPath)
  // Picking a folder remounts the composer without changing the router location.
  // Give each visit its own lifetime, including A -> B -> A on the same route.
  const landingVisit = useMemo(() => ({ current: false }), [selectedPath, isConnected])
  useLayoutEffect(() => {
    landingVisit.current = true
    return () => { landingVisit.current = false }
  }, [landingVisit])
  const selectedName = selectedPath ? getPathBasename(selectedPath) : null
  const { draft, runtime, pending, restoring, changePolicy, clearReviewer, error: policyError } = useLandingDraft(socket, selectedPath, isConnected)
  const landingError = policyError || commandError
  const projectId = selectedPath ? draft?.projectId ?? projectIdByPath[selectedPath] ?? null : null
  const waitingForProject = restoring || (!projectId && pending)
  const draftChatId = draft?.chatId ?? null
  const commands = useRuntimeCommands(socket, draftChatId, runtime?.provider ?? null, isConnected, runtime?.commandCatalog)
  const machineName = snapshot?.machine.displayName ?? t("chat:thisMachine")

  const { summary, attentionCount } = useLandingMemorySummary(isConnected)
  const showCandidatesCard = true

  const composerElementRef = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    if (isConnected && selectedPath && !waitingForProject && document.activeElement === document.body) {
      composerElementRef.current?.focus()
    }
  }, [isConnected, selectedPath, waitingForProject])

  function blockPendingFileDrop(event: DragEvent) {
    // A disabled composer does not handle drops. Don't let the browser open the file instead.
    if (waitingForProject && hasFileDragTypes(event.dataTransfer.types)) {
      event.preventDefault()
      event.dataTransfer.dropEffect = "none"
    }
  }

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-background overflow-y-auto">
      {!isConnected ? (
        <>
          <PageHeader
            narrow
            icon={CodeXml}
            title={isConnecting ? t("chat:connectingValue0", { v0: DISPLAY_NAME }) : t("chat:connectValue0", { v0: DISPLAY_NAME })}
            subtitle={isConnecting
              ? t("chat:value0IsStartingUpAndLoadingYourLocalProjects", { v0: DISPLAY_NAME })
              : t("chat:runValue0DirectlyOnYourMachineWithFullAccessTo", { v0: DISPLAY_NAME })}
          />
          <div className="max-w-2xl w-full mx-auto pb-12 px-6">
            <SectionHeader>{t("chat:status")}</SectionHeader>
            <div className="mb-8">
              <InfoCard>
                <div className="flex items-center gap-3">
                  <Loader2 className="h-4 w-4 text-muted-foreground animate-spin" />
                  <span className="text-sm text-muted-foreground">
                    {isConnecting ? (
                      t("chat:connectingToYourLocalValue0Server", { v0: DISPLAY_NAME })
                    ) : (
                      <>
                        <Trans ns="chat" i18nKey="notConnectedCommand" values={{ command: getCliInvocation() }} components={{ code: <code className="bg-background border border-border rounded-md mx-0.5 p-1 font-mono text-xs text-foreground" /> }} /></>
                    )}
                  </span>
                </div>
              </InfoCard>
            </div>

            {!isConnecting ? (
              <div className="mb-10">
              <SectionHeader>{t("chat:howItWorks")}</SectionHeader>
              <InfoCard>
                <div className="flex items-center justify-around gap-6 py-4 px-2">
                  <HowItWorksItem icon={Terminal} title={`${DISPLAY_NAME} CLI`} subtitle={t("chat:onYourMachine")} />
                  <HowItWorksConnector />
                  <HowItWorksItem icon={Monitor} title={t("chat:serverTitle", { v0: DISPLAY_NAME })} subtitle={t("chat:localWebSocket")} />
                  <HowItWorksConnector />
                  <HowItWorksItem icon={CodeXml} title={`${DISPLAY_NAME} UI`} subtitle={t("chat:projectChat")} />
                </div>
              </InfoCard>
              </div>
            ) : null}

            {!isConnecting ? (
              <div className="mb-10">
              <SectionHeader>{t("chat:setup")}</SectionHeader>
              <InfoCard>
                <div className="space-y-4">
                  <Step number={1} title={t("chat:startValue0", { v0: DISPLAY_NAME })}>
                    <p>{t("chat:runThisCommandInYourTerminal")}</p>
                    <CodeBlock>{getCliInvocation()}</CodeBlock>
                  </Step>

                  <Step number={2} title={t("chat:openTheLocalUI")}>
                    <p>{DISPLAY_NAME} {t("chat:servesTheAppLocallyAndOpensTheLocalProjectsPage")}</p>
                    <CodeBlock>http://localhost:3210/local</CodeBlock>
                  </Step>

                  <div className="mt-8">
                    <h3 className="text-sm font-medium text-muted-foreground uppercase tracking-wider mb-4">{t("chat:notes")}</h3>
                    <div className="space-y-3 text-sm">
                      <div className="flex gap-4">
                        <code className="font-mono text-foreground whitespace-nowrap">{getCliInvocation("").trim()}</code>
                        <span className="text-muted-foreground">{t("chat:startInTheCurrentDirectory")}</span>
                      </div>
                      <div className="flex gap-4">
                        <code className="font-mono text-foreground whitespace-nowrap">{getCliInvocation("--no-open")}</code>
                        <span className="text-muted-foreground">{t("chat:startTheServerWithoutOpeningTheBrowser")}</span>
                      </div>
                    </div>
                  </div>
                </div>
              </InfoCard>
              </div>
            ) : null}
          </div>
        </>
      ) : (
        <div
          className={
            "flex flex-1 flex-col items-center justify-start px-4 pb-12 pt-[12vh] sm:px-6 sm:pt-[16vh]"
          }
        >
          <div className="flex w-full max-w-3xl flex-col items-center">
            <BrandIcon animated="loop" className="mb-5 size-14" />
            <h1 className="mb-8 text-balance text-center text-3xl font-medium tracking-tight text-foreground sm:text-[34px] sm:leading-tight">
              {landingHeadline(selectedName)}
            </h1>

            <div className="w-full" onDragOver={blockPendingFileDrop} onDrop={blockPendingFileDrop}>
              <ChatInput
                key={selectedPath ?? "landing"}
                onSubmit={(value, options) => {
                  if (!selectedPath) return Promise.reject(new Error(t("chat:openAProjectFirst")))
                  clearReviewer()
                  return onSend(value, { ...options, projectLocalPath: selectedPath, draft: draft ?? undefined }, () => landingVisit.current)
                }}
                disabled={!selectedPath || waitingForProject}
                chatId={null}
                nativeChatId={draftChatId}
                draftKey="landing"
                landingProjectPath={selectedPath}
                commandCatalog={draftChatId ? commands.catalog : undefined}
                commandBusy={commands.busy}
                commandError={commands.error}
                onPrepareCommands={commands.prepare}
                onReadCommands={commands.refresh}
                onExecuteCommand={draftChatId ? async (command, args) => {
                  await commands.execute(command, args)
                  clearReviewer()
                  const preferences = useChatPreferencesStore.getState()
                  preferences.initializeComposerForChat(draftChatId, { sourceState: preferences.getComposerState(NEW_CHAT_COMPOSER_ID) })
                  if (landingVisit.current) navigate(`/chat/${draftChatId}`)
                } : undefined}
                onCancelCommand={commands.cancel}
                harness={runtime?.harness}
                onReadHarness={draftChatId ? engine => socket.command<ChatHarnessSnapshot>({ type: "chat.readHarness", chatId: draftChatId, engine }) : undefined}
                onExecutionPolicyChange={changePolicy}
                projectId={projectId}
                inputElementRef={composerElementRef}
                activeProvider={null}
                availableProviders={availableProviders}
                leadingControls={
                  <>
                    <InputPopover
                      trigger={
                        <>
                          <Folder className="h-3.5 w-3.5" />
                          <span>{selectedName ?? t("chat:noProjectYet")}</span>
                          <ChevronDown className="h-3 w-3 opacity-60" />
                        </>
                      }
                    >
                      {(close) => (
                        <LandingProjectMenu
                          projectPaths={projectPaths}
                          selectedPath={selectedPath}
                          onPickPath={(path) => {
                            setPickedPath(path)
                            close()
                          }}
                          onAddProject={() => {
                            close()
                            onNewProjectOpenChange(true)
                          }}
                        />
                      )}
                    </InputPopover>
                    {waitingForProject ? (
                      <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
                        <Loader2 aria-hidden className="size-3 animate-spin motion-reduce:animate-none" />{t("common:loading")}
                      </span>
                    ) : null}
                    <span className="flex items-center gap-1.5 whitespace-nowrap px-2 py-1 text-sm text-muted-foreground/70">
                      <Monitor className="h-3.5 w-3.5 shrink-0" />
                      <span>{machineName}</span>
                    </span>
                  </>
                }
              />
            </div>

            {landingError ? (
              <div className="mt-4 w-full max-w-[800px] rounded-xl border border-destructive/20 bg-destructive/5 px-4 py-3 text-sm text-destructive">
                {translateUiText(landingError)}
              </div>
            ) : null}

            {(
            <div className="mt-12 flex w-full flex-wrap justify-center gap-3">
              {(
                <FeatureCard
                  icon={BrainCircuit}
                  title={t("common:memoryBoard")}
                  description={
                    <>
                      {summary.active} {t("chat:active")}{" "}
                      <span className={MEMORY_SCOPE_TEXT_CLASSES.personal}>{summary.byScope.personal} {t("chat:personal")}</span>
                      {" · "}
                      <span className={MEMORY_SCOPE_TEXT_CLASSES.project}>{summary.byScope.project} {t("chat:project")}</span>
                      {" · "}
                      <span className={MEMORY_SCOPE_TEXT_CLASSES.session}>{summary.byScope.session} {t("chat:session")}</span>
                    </>
                  }
                  badge={<CardBadge count={attentionCount} countTitle={t("chat:memoryAttention", { count: attentionCount })} />}
                  onClick={() => navigate("/memory")}
                />
              )}
              {showCandidatesCard ? (
                <FeatureCard
                  icon={Inbox}
                  title={t("chat:reviewCandidates")}
                  description={
                    summary.candidates > 0
                      ? t("chat:pendingMemoryDecisions", { count: summary.candidates })
                      : t("chat:proposedMemoriesWaitHereForReviewBeforeTheyBecomeActive")
                  }
                  badge={<CardBadge count={summary.candidates} countTitle={t("chat:value0ToReview", { v0: summary.candidates })} />}
                  onClick={() => navigate("/memory?focus=candidates")}
                />
              ) : null}
              <FeatureCard
                icon={Plus}
                title={t("chat:addAProject")}
                description={t("chat:createOrOpenAFolderOnValue0", { v0: machineName })}
                onClick={() => onNewProjectOpenChange(true)}
              />
            </div>
            )}
          </div>
        </div>
      )}

      {<NewProjectModal
        open={newProjectOpen}
        onOpenChange={onNewProjectOpenChange}
        onConfirm={(project) => {
          void onCreateProject(project)
        }}
      />}

      <div className="py-4 text-center">
        <span className="text-xs text-muted-foreground/50">v{SDK_CLIENT_APP.split("/")[1]}</span>
      </div>
    </div>
  )
}
