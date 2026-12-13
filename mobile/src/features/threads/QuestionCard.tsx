import React, { useState } from "react"
import { Pressable, ScrollView, Text, View } from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { useTheme } from "../../theme"
import { MarkdownLight } from "../../components/MarkdownLight"
import type { AskUserQuestionItem as Question, ToolCallEntry } from "../../types"
import { allowText, answerPayload, execution, executionInfo, type Answer } from "../../lib/questionForm"
import type { PendingApprovalOption } from "./PendingApprovalCard"
import { Action, Copy, Field, Inset, Panel, Rail, Rule, mono } from "./MemorySurface"

export function Request({ question, toolId }: { question: string; toolId: string }) {
  const { colors: c } = useTheme()
  const [show, setShow] = useState(false)
  const { prompt, raw, fields: parsed } = executionInfo(question)
  const fields =
    toolId.startsWith("approval:") &&
    /^Allow (commandExecution|Bash|bash|run_command|shell) once\?$/.test(prompt)
      ? parsed
      : []
  return (
    <>
      <Copy strong>{prompt}</Copy>
      {fields.map(([label, value]) => (
        <View key={label} style={{ gap: 4 }}>
          <Copy small quiet>
            {label}
          </Copy>
          <ScrollView
            nestedScrollEnabled
            style={{
              maxHeight: 144,
              backgroundColor: label === "Command" ? c.muted : undefined,
              padding: label === "Command" ? 9 : 0,
              borderRadius: 7,
            }}
          >
            <Text
              selectable
              style={{
                color: c.foreground,
                fontFamily: label === "Reason" ? undefined : mono,
                fontSize: 14,
                lineHeight: 20,
              }}
            >
              {value}
            </Text>
          </ScrollView>
        </View>
      ))}
      {raw && fields.length ? (
        <Action
          label={show ? "Hide full request" : "Full request"}
          icon={show ? "chevron-up" : "chevron-down"}
          press={() => setShow(!show)}
        />
      ) : null}
      {raw && (show || !fields.length) ? (
        <Inset>
          <ScrollView nestedScrollEnabled style={{ maxHeight: 192 }}>
            <Text selectable style={{ fontFamily: mono, fontSize: 12, color: c.foreground, lineHeight: 18 }}>
              {raw}
            </Text>
          </ScrollView>
        </Inset>
      ) : null}
    </>
  )
}
export function QuestionCard({
  entry,
  toolUseId,
  disabled,
  respondingKey,
  onRespond,
  onInlineInputFocusChange: focus,
}: {
  entry: ToolCallEntry
  toolUseId: string
  disabled: boolean
  respondingKey: string | null
  onRespond: (id: string, answer: PendingApprovalOption) => Promise<void>
  onInlineInputFocusChange: (focused: boolean) => void
}) {
  const { colors: c } = useTheme()
  const source = (entry.tool.input as { questions?: Question[] } | null)?.questions
  const questions = Array.isArray(source) ? source : []
  const [state, setState] = useState<Answer[]>(() => questions.map(() => ({ picks: [], text: "" })))
  const busy = disabled || respondingKey !== null
  const result = answerPayload(questions, state)
  const key = `answers:${toolUseId}`
  const permission = questions.some(execution)
  return (
    <Panel
      title={permission ? "Execution approval" : questions.length > 1 ? "Questions" : "Question"}
      icon={permission ? "shield-checkmark-outline" : "help-circle-outline"}
      meta={questions.length > 1 ? `${questions.length} parts` : undefined}
    >
      {questions.map((q, i) => {
        const current = state[i] ?? { picks: [], text: "" }
        const set = (next: Answer) =>
          setState((old) => {
            const copy = old.slice()
            copy[i] = next
            return copy
          })
        return (
          <View key={i} style={{ gap: 9 }}>
            {i > 0 ? <Rule /> : null}
            {execution(q) ? (
              <Request question={q.question} toolId={toolUseId} />
            ) : (
              <>
                {q.header ? (
                  <Copy small strong>
                    {q.header}
                  </Copy>
                ) : null}
                <MarkdownLight text={q.question} colors={c} />
              </>
            )}
            {q.multiSelect ? (
              <Copy quiet small>
                Choose all that apply.
              </Copy>
            ) : null}
            {q.options?.map(({ label, description }, j) => {
              const checked = current.picks.includes(label)
              return (
                <Pressable
                  key={j}
                  accessibilityRole={q.multiSelect ? "checkbox" : "radio"}
                  accessibilityLabel={label}
                  accessibilityState={{ checked, disabled: busy }}
                  disabled={busy}
                  onPress={() =>
                    set({
                      picks: q.multiSelect
                        ? checked
                          ? current.picks.filter((v) => v !== label)
                          : [...current.picks, label]
                        : [label],
                      text: q.multiSelect ? current.text : "",
                    })
                  }
                  style={{
                    borderColor: checked ? c.foreground : c.border,
                    borderWidth: 1,
                    borderRadius: 9,
                    padding: 11,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 9,
                    minHeight: 46,
                    backgroundColor: checked ? c.muted : c.card,
                  }}
                >
                  <Ionicons
                    name={
                      q.multiSelect
                        ? checked
                          ? "checkbox"
                          : "square-outline"
                        : checked
                          ? "radio-button-on"
                          : "radio-button-off"
                    }
                    size={18}
                    color={checked ? c.foreground : c.mutedForeground}
                  />
                  <View style={{ flex: 1, gap: 3 }}>
                    <Copy strong={checked}>{label}</Copy>
                    {description ? (
                      <Copy small quiet>
                        {description}
                      </Copy>
                    ) : null}
                  </View>
                </Pressable>
              )
            })}
            {allowText(q) ? (
              <Field
                editable={!busy}
                value={current.text}
                onChangeText={(text) =>
                  set({ text, picks: q.multiSelect || !text.trim() ? current.picks : [] })
                }
                accessibilityLabel={`Answer ${i + 1}`}
                placeholder={q.options?.length ? "Another answer" : "Your answer"}
                onFocus={() => focus(true)}
                onBlur={() => focus(false)}
              />
            ) : null}
          </View>
        )
      })}
      {!questions.length || new Set(questions.map((q) => q.id || q.question)).size !== questions.length ? (
        <Copy quiet>The host did not supply distinct questions. Check the request on the host.</Copy>
      ) : null}
      <Rail end>
        <Action
          label="Submit"
          tone="solid"
          disabled={!result || busy}
          loading={respondingKey === key}
          press={() => {
            if (result) {
              focus(false)
              void onRespond(toolUseId, { key, label: "Submit", result })
            }
          }}
        />
      </Rail>
    </Panel>
  )
}
