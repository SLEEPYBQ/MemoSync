import { t, useI18n } from "../../i18n"
import { useRef, useState } from "react"
import { Check, ChevronLeft, MessageCircleQuestion } from "lucide-react"
import type { ProcessedToolCall, AskUserQuestionItem, AskUserQuestionOption } from "./types"
import type { AskUserQuestionAnswerMap } from "../../../shared/types"
import { Button } from "../ui/button"
import { cn } from "../../lib/utils"
import { isImeComposingKeyEvent } from "../../lib/imeKeys"
import { useTranscriptRenderOptions } from "./render-context"

interface Props {
  message: Extract<ProcessedToolCall, { toolKind: "ask_user_question" }>
  onSubmit: (toolUseId: string, questions: AskUserQuestionItem[], answers: AskUserQuestionAnswerMap) => void | Promise<void>
  isLatest: boolean
}

// Keep the original question as the native answer key, including its exact JSON.
function approvalPrompt(toolId: string, item: AskUserQuestionItem) {
  if (!toolId.startsWith("approval:") || item.header !== "Execution approval" || item.allowCustomAnswer !== false) return null
  const match = /^Allow ([^\r\n]+) once\?\n(\{[\s\S]*\})$/.exec(item.question)
  if (!match) return null
  const [, name, raw] = match
  let input: Record<string, unknown>
  try { input = JSON.parse(raw) } catch { return null }
  const command = input.command ?? input.CommandLine
  const shell = ["commandExecution", "Bash", "bash", "run_command", "shell"].includes(name)
  const commands = !shell ? [] : typeof command === "string" && command.trim() ? [command]
    : Array.isArray(input.patterns) && input.patterns.every(p => typeof p === "string" && p.trim()) ? input.patterns as string[] : []
  const reason = input.reason ?? input.description
  return {
    title: t("harness:allowToolOnce", { name }),
    body: (
      <div className="min-w-0 space-y-1.5 text-xs font-normal [overflow-wrap:anywhere]">
        {commands.length > 0 ? (
          <>
            <pre dir="ltr" className="whitespace-pre-wrap rounded-lg bg-muted px-3 py-2 font-mono text-foreground">{commands.join("\n")}</pre>
            {typeof reason === "string" && reason ? <p className="whitespace-pre-wrap">{reason}</p> : null}
            {typeof input.cwd === "string" && input.cwd ? <p className="text-muted-foreground">{t("harness:workingDirectory")}: <bdi className="font-mono">{input.cwd}</bdi></p> : null}
          </>
        ) : null}
        <details open={commands.length === 0}>
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">{t("harness:fullRequest")}</summary>
          <pre dir="ltr" className="mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-2 font-mono text-foreground">{raw}</pre>
        </details>
      </div>
    ),
  }
}

// Local components for DRY

function QuestionCard({
  question,
  currentIndex,
  totalQuestions,
  onBack,
  details,
  children
}: {
  question: string
  currentIndex: number
  totalQuestions: number
  onBack?: () => void
  details?: React.ReactNode
  children: React.ReactNode
}) {
  useI18n()
  const showBackButton = onBack && currentIndex > 0

  return (
    <div className="rounded-2xl border border-border overflow-hidden">
      <div className="relative">
        <h3 className={cn("font-medium text-foreground text-sm p-3 px-4 bg-card border-border text-foreground flex flex-row items-center gap-2 [overflow-wrap:anywhere]", details ? "pb-1.5" : "border-b")}>
          {showBackButton ? (
            <button
              onClick={onBack}
              className=" text-muted-foreground hover:opacity-60 transition-all flex items-center"
            >
              <ChevronLeft className="h-4 w-4 -ml-0.5" strokeWidth={3} />
            </button>
          ) : totalQuestions > 1 ? (
            <span className="font-bold text-muted-foreground whitespace-nowrap">{currentIndex + 1} {t("chat:of")}{totalQuestions}</span>
          ) : null}
          {question}
        </h3>
        {details ? <div className="border-b border-border bg-card px-4 pb-3">{details}</div> : null}
        {/* Progress bar */}
        {totalQuestions > 1 && (
          <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-border">
            <div
              className="h-full bg-muted-foreground/40 transition-all duration-300"
              style={{ width: `${(currentIndex / (totalQuestions)) * 100}%` }}
            />
          </div>
        )}
      </div>
      {children}
    </div>
  )
}

function OptionContent({ label, description }: { label: string; description?: string }) {
  useI18n()
  return (
    <>
      <span className="text-foreground text-sm">{label}</span>
      {description && (
        <p className="text-xs text-muted-foreground mt-0.5">{description}</p>
      )}
    </>
  )
}

function Checkbox({
  selected,
  multiSelect,
  onClick
}: {
  selected: boolean
  multiSelect?: boolean
  onClick?: () => void
}) {
  useI18n()
  const className = cn(
    "inline-flex shrink-0 items-center justify-center size-5 border-1",
    multiSelect ? "rounded" : "rounded-full",
    selected ? "border-transparent bg-foreground" : "border-muted-foreground/50 bg-background",
  )
  const icon = selected && <Check strokeWidth={3} className="size-3 text-background" />
  return onClick ? (
    <button type="button" aria-label={t("harness:clearCustomAnswer")} onClick={onClick} className={className}>{icon}</button>
  ) : <span aria-hidden className={className}>{icon}</span>
}

function OptionRow({
  option,
  selected,
  multiSelect,
  onClick,
  isLast
}: {
  option: AskUserQuestionOption
  selected: boolean
  multiSelect?: boolean
  onClick?: () => void
  isLast?: boolean
}) {
  useI18n()
  const baseClasses = "w-full text-left p-3 pt-2.5 pl-4 pr-5 bg-background"
  const borderClass = !isLast ? "border-b border-border" : ""

  if (onClick) {
    return (
      <button
        type="button"
        aria-pressed={selected}
        onClick={onClick}
        className={cn(baseClasses, borderClass, "transition-all cursor-pointer")}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex-1 min-w-0">
            <OptionContent label={option.label} description={option.description} />
          </div>
          <Checkbox selected={selected} multiSelect={multiSelect} />
        </div>
      </button>
    )
  }

  return (
    <div className={cn(baseClasses, borderClass)}>
      <OptionContent label={option.label} description={option.description} />
    </div>
  )
}

function parseAnswersFromResult(
  result: Extract<ProcessedToolCall, { toolKind: "ask_user_question" }>["result"]
): AskUserQuestionAnswerMap | undefined {
  return result?.answers
}

function getQuestionKey(question: AskUserQuestionItem): string {
  return question.id || question.question
}

export function AskUserQuestionMessage({ message, onSubmit, isLatest }: Props) {
  useI18n()
  const renderOptions = useTranscriptRenderOptions()
  const questions = message.input.questions
  const approval = questions.length === 1 ? approvalPrompt(message.toolId, questions[0]!) : null
  const isComplete = !!message.result
  const savedAnswers = parseAnswersFromResult(message.result)
  const isDiscarded = message.result?.discarded === true

  const [currentIndex, setCurrentIndex] = useState(0)
  // Selections stored as string[] (single-select = 0/1 element). Previously
  // multiSelect joined labels with ", " and split them back, so any option
  // whose label contained ", " (e.g. "Yes, continue") could never be selected
  // and got torn into fragments on submit (BUG MSG-7).
  const [answers, setAnswers] = useState<Record<string, string[]>>({})
  const [customInputs, setCustomInputs] = useState<Record<string, string>>({})
  const [submittedAnswers, setSubmittedAnswers] = useState<AskUserQuestionAnswerMap | null>(savedAnswers ?? null)
  const [isSubmitted, setIsSubmitted] = useState(isComplete)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const submittingRef = useRef(false)

  const getEffectiveAnswers = (questionKey: string, question?: AskUserQuestionItem) => {
    const selected = answers[questionKey] ?? []
    const q = question || questions.find((candidate) => getQuestionKey(candidate) === questionKey)
    const custom = q?.allowCustomAnswer === false ? undefined : customInputs[questionKey]?.trim()

    if (q?.multiSelect) {
      return [...selected, ...(custom ? [custom] : [])]
    }

    const value = custom || selected[0]
    return value ? [value] : []
  }

  const getSelectedOptions = (question: AskUserQuestionItem) => {
    return answers[getQuestionKey(question)] ?? []
  }

  const handleOptionSelect = (question: AskUserQuestionItem, label: string) => {
    const key = getQuestionKey(question)

    if (question.multiSelect) {
      const current = answers[key] ?? []
      const newSelection = current.includes(label)
        ? current.filter((o) => o !== label)
        : [...current, label]
      setAnswers({ ...answers, [key]: newSelection })
    } else {
      setAnswers({ ...answers, [key]: [label] })
      setCustomInputs({ ...customInputs, [key]: "" })
      // Auto-advance to next question for single select
      if (currentIndex < questions.length - 1) {
        setTimeout(() => setCurrentIndex(currentIndex + 1), 150)
      }
    }
  }

  const handleCustomInputChange = (question: AskUserQuestionItem, value: string) => {
    const key = getQuestionKey(question)
    setCustomInputs({ ...customInputs, [key]: value })
    if (value && !question.multiSelect) {
      setAnswers({ ...answers, [key]: [] })
    }
  }

  const clearCustomInput = (question: AskUserQuestionItem) => {
    const key = getQuestionKey(question)
    if (question.multiSelect && customInputs[key]) {
      setCustomInputs({ ...customInputs, [key]: "" })
    }
  }

  const allQuestionsAnswered = questions.every((question) => getEffectiveAnswers(getQuestionKey(question), question).length > 0)
  const currentQuestion = questions[currentIndex]
  const isLastQuestion = currentIndex === questions.length - 1
  const currentHasAnswer = currentQuestion
    && getEffectiveAnswers(getQuestionKey(currentQuestion), currentQuestion).length > 0

  const handleNext = () => {
    if (currentIndex < questions.length - 1) {
      setCurrentIndex(currentIndex + 1)
    }
  }

  const handleBack = () => {
    if (currentIndex > 0) {
      setCurrentIndex(currentIndex - 1)
    }
  }

  const handleSubmit = async () => {
    if (!allQuestionsAnswered || submittingRef.current) return

    submittingRef.current = true
    setIsSubmitting(true)
    const finalAnswers: AskUserQuestionAnswerMap = {}
    for (const q of questions) {
      const key = getQuestionKey(q)
      finalAnswers[key] = getEffectiveAnswers(key, q)
    }
    try {
      await onSubmit(message.toolId, questions, finalAnswers)
      setSubmittedAnswers(finalAnswers)
      setIsSubmitted(true)
    } catch {
    } finally {
      submittingRef.current = false
      setIsSubmitting(false)
    }
  }

  const handleCustomInputEnter = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // Enter during IME composition commits a candidate, not the answer (MSG-8).
    if (isImeComposingKeyEvent(event.nativeEvent)) return
    if (event.key !== "Enter") return
    if (!currentQuestion || !currentHasAnswer) return

    event.preventDefault()

    if (isLastQuestion) {
      void handleSubmit()
      return
    }

    handleNext()
  }

  // Completed state
  if (isSubmitted || isComplete) {
    const displayAnswers = savedAnswers || submittedAnswers || {}

    return (
      <div className="w-full">
        <div className="rounded-2xl border border-border overflow-hidden">
          <div className="font-medium text-sm p-3 px-4 pr-5 bg-muted  border-b border-border flex flex-row items-center justify-between">
            <p>{t("chat:questionCount", { count: questions.length })}</p>
            <p className="">{isDiscarded ? t("chat:discarded") : t("chat:answers")}</p>
          </div>
          {questions.map((question, index) => {
            const answerValue = displayAnswers[getQuestionKey(question)] || displayAnswers[question.question] || []
            const isLast = index === questions.length - 1

            return (
              <div
                key={getQuestionKey(question)}
                className={cn(
                  "w-full p-3 pt-2.5 pl-4 pr-5 bg-background flex items-center justify-between gap-3",
                  !isLast && "border-b border-border"
                )}
              >
                <div className="min-w-0 flex-1 space-y-1.5 text-sm [overflow-wrap:anywhere]">{approval ? <><p className="font-medium">{approval.title}</p>{approval.body}</> : question.question}</div>
                {answerValue.length > 0 && <div className={cn("text-sm font-medium text-right max-w-[50%] text-pretty", approval && "shrink-0 [overflow-wrap:anywhere]")}>{answerValue.join(", ")}</div>}
                {answerValue.length === 0 && (
                  <div className="text-sm font-medium text-right italic">
                    {isDiscarded ? t("chat:discarded") : t("chat:noResponse")}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  if (renderOptions.readonly) {
    return (
      <div className="w-full">
        <div className="rounded-2xl border border-border overflow-hidden">
          <div className="font-medium text-sm p-3 px-4 pr-5 bg-muted border-b border-border flex flex-row items-center justify-between gap-3">
            <p>{t("chat:questionCount", { count: questions.length })}</p>
            <p className="text-muted-foreground">{t("chat:awaitingResponse")}</p>
          </div>
          {questions.map((question, index) => (
            <div
              key={getQuestionKey(question)}
              className={cn(
                "w-full p-3 pt-2.5 pl-4 pr-5 bg-background flex items-center justify-between gap-3",
                index < questions.length - 1 && "border-b border-border",
              )}
            >
              <div className="min-w-0 flex-1 space-y-1.5 text-sm [overflow-wrap:anywhere]">{approval ? <><p className="font-medium">{approval.title}</p>{approval.body}</> : question.question}</div>
              <div className="max-w-[50%] text-right text-xs text-muted-foreground text-pretty">
                {question.options?.map((option) => option.label).join(", ") || t("chat:freeformResponse")}
              </div>
            </div>
          ))}
        </div>
      </div>
    )
  }

  // Pending state (not latest)
  if (!isLatest) {
    return (
      <div className="w-full py-2">
        <div className="flex items-center gap-2">
          <MessageCircleQuestion className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm text-muted-foreground">{t("chat:questionsPendingNewerQuestionActive")}</span>
        </div>
      </div>
    )
  }

  // Active state - show one question at a time
  if (!currentQuestion) return null

  const selectedOptions = getSelectedOptions(currentQuestion)
  const customInput = currentQuestion.allowCustomAnswer === false ? "" : customInputs[getQuestionKey(currentQuestion)] || ""

  return (
    <fieldset disabled={isSubmitting} className="w-full min-w-0 space-y-3">
      <QuestionCard
        question={approval?.title ?? currentQuestion.question}
        details={approval?.body}
        currentIndex={currentIndex}
        totalQuestions={questions.length}
        onBack={currentIndex > 0 ? handleBack : undefined}
      >
        {currentQuestion.options?.map((option) => (
          <OptionRow
            key={option.label}
            option={option}
            selected={selectedOptions.includes(option.label)}
            multiSelect={currentQuestion.multiSelect}
            onClick={() => handleOptionSelect(currentQuestion, option.label)}
          />
        ))}

        {/* Custom input */}
        {currentQuestion.allowCustomAnswer !== false && (
          <div className="transition-all bg-background">
            <div className="flex pr-5 items-center justify-between gap-3">
              <input
                type="text"
                value={customInput}
                onChange={(e) => handleCustomInputChange(currentQuestion, e.target.value)}
                onKeyDown={handleCustomInputEnter}
                placeholder={t("chat:other")}
                className="flex-1 px-3 !py-1 pl-4 min-h-[55px] min-w-0 text-sm bg-transparent outline-none text-foreground placeholder:text-muted-foreground"
              />
              <Checkbox
                selected={!!customInput}
                multiSelect={currentQuestion.multiSelect}
                onClick={currentQuestion.multiSelect && customInput ? () => clearCustomInput(currentQuestion) : undefined}
              />
            </div>
          </div>
        )}
      </QuestionCard>

      <div className="flex justify-end gap-2 mx-2">
        {!isLastQuestion && currentHasAnswer && (currentQuestion.multiSelect || !!customInput) && (
          <Button size="sm" onClick={handleNext}>
            {t("chat:next")}</Button>
        )}
        {isLastQuestion && (
          <Button
            size="sm"
            onClick={() => { void handleSubmit() }}
            disabled={!allQuestionsAnswered || isSubmitting}
            className={cn(!allQuestionsAnswered && "opacity-50 cursor-not-allowed", "rounded-full")}
          >
            {t("chat:submit")}</Button>
        )}
      </div>
    </fieldset>
  )
}
