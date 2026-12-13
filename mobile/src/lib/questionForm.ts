import type { AskUserQuestionItem as Question } from "../types"
export const answerKey = (q: Question) => q.id || q.question
export const execution = (q: Question) => q.header?.trim() === "Execution approval"
export const allowText = (q: Question) => q.allowCustomAnswer !== false && !execution(q)
export type Answer = { picks: string[]; text: string }
export function answerPayload(questions: Question[], state: Answer[]) {
  const keys = questions.map(answerKey)
  if (!questions.length || new Set(keys).size !== keys.length) return null
  const values = questions.map((q, index) => {
    const { picks, text } = state[index] ?? { picks: [], text: "" }
    if (
      picks.some((value) => !q.options?.some((o) => o.label === value)) ||
      new Set(picks).size !== picks.length
    )
      return []
    const values = [...picks, ...(allowText(q) && text.trim() ? [text.trim()] : [])]
    return !q.multiSelect && values.length !== 1 ? [] : values
  })
  if (values.some((v) => !v.length)) return null
  return { questions, answers: Object.fromEntries(keys.map((k, i) => [k, values[i]!])) }
}
export function executionInfo(question: string) {
  const offset = question.indexOf("\n")
  const raw = offset < 0 ? "" : question.slice(offset + 1)
  const prompt = offset < 0 ? question : question.slice(0, offset)
  const fields: Array<[string, string]> = []
  try {
    const info = JSON.parse(raw)
    const command = info.command ?? info.CommandLine
    const reason = info.reason ?? info.description
    if (typeof command === "string" && command.trim()) fields.push(["Command", command])
    else if (
      Array.isArray(info.patterns) &&
      info.patterns.length &&
      info.patterns.every((s: unknown) => typeof s === "string" && s.trim())
    )
      fields.push(["Command", info.patterns.join("\n")])
    if (fields.length) {
      if (typeof reason === "string" && reason.trim()) fields.push(["Reason", reason])
      if (typeof info.cwd === "string" && info.cwd.trim()) fields.push(["Directory", info.cwd])
    }
  } catch {
    /* Non-JSON requests stay visible verbatim. */
  }
  return { prompt, raw, fields }
}
