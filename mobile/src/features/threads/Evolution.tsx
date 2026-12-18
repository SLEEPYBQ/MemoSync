import React, { useState } from "react"
import { ActivityIndicator, View } from "react-native"
import type { OpenProposalsGate, OpenCheckupGate, OpenTransferGate } from "../../lib/chatState"
import type {
  MemoryTransferSuggestionSummary as Transfer,
  MemoryCheckupSuggestionSummary as Check,
} from "../../types"
import type { Change, Scope } from "../../lib/memoryRequests"
import { Action, Chip, Copy, Field, Inset, Panel, Rail, Rule, ScopeBar, useInk } from "./MemorySurface"
import { DeskError, EditItem, useLibrary } from "./MemoryDesk"

type Stage =
  | ({ kind: "proposals" } & OpenProposalsGate)
  | ({ kind: "transfer" } & OpenTransferGate)
  | ({ kind: "checkup" } & OpenCheckupGate)
export type FinishStage = (kind: Stage["kind"], id: string, key: string, complete: boolean) => Promise<void>
type Decide = (change: Change, receipt: string) => void
function TransferRow({ s, decide, disabled }: { s: Transfer; decide: Decide; disabled: boolean }) {
  const d = useLibrary()
  const [scope, setScope] = useState<Scope>(s.suggestedScope ?? "project")
  const [text, setText] = useState(s.content ?? "")
  const [decline, setDecline] = useState(false)
  const landing = scope === (s.suggestedScope ?? "project") ? s.landing : undefined
  if (s.widening || !s.content || !s.sourceVersion)
    return <Copy quiet>This suggestion is no longer actionable.</Copy>
  const reinforce = landing?.route === "reinforces"
  const accept = () =>
    decide(
      {
        action: "transfer",
        sourceId: s.sourceId,
        data: {
          targetScope: scope,
          targetProjectId: scope === "project" ? d.projectId : undefined,
          targetSessionId: scope === "session" ? d.chatId : undefined,
          chatId: d.chatId,
          sourceVersion: s.sourceVersion,
          content: reinforce ? s.content : text.trim(),
          detail: s.detail,
          abstractionLevel: s.abstractionLevel ?? "contextual",
          verdict: "rewrite",
          edited: !reinforce && text.trim() !== s.content,
          landingRoute: landing?.route ?? "new",
          landingTargetId: landing?.targetId,
          landingTargetVersion: landing?.targetVersion,
          rule: s.rule,
          applicability: s.applicability,
        },
      },
      reinforce ? "Reinforced" : "Brought in",
    )
  return (
    <>
      <Rail>
        <Chip id={s.sourceId} scope={s.sourceScope} inert />
        <Copy small quiet>
          Source · {s.sourceLabel ?? "Another workspace"}
        </Copy>
      </Rail>
      <Inset>
        <Copy selectable>{s.sourceContent}</Copy>
      </Inset>
      {s.rule ? (
        <>
          <Copy small quiet>
            Abstract rule
          </Copy>
          <Copy>{s.rule}</Copy>
        </>
      ) : null}
      <Copy small strong>
        For this workspace
      </Copy>
      <Field
        value={reinforce ? s.content : text}
        onChangeText={setText}
        editable={!disabled && !reinforce}
        accessibilityLabel="Transferred memory"
      />
      <ScopeBar value={scope} onChange={setScope} />
      {landing?.targetId ? (
        <Inset>
          <Copy strong small>
            {reinforce ? "Reinforces" : "Conflicts with"} {landing.targetId}
          </Copy>
          <Copy>{landing.targetContent}</Copy>
        </Inset>
      ) : null}
      {decline ? (
        <Inset scope="candidate">
          <Copy>Stop suggesting this memory for this project?</Copy>
          <Rail end>
            <Action label="Cancel" press={() => setDecline(false)} />
            <Action
              label="Stop suggesting"
              disabled={disabled}
              tone="warn"
              press={() =>
                decide(
                  {
                    action: "transfer-decline",
                    sourceId: s.sourceId,
                    data: { contextKey: d.projectId || d.chatId },
                  },
                  "Passed",
                )
              }
            />
          </Rail>
        </Inset>
      ) : (
        <Rail end>
          <Action label="Not this one" disabled={disabled} press={() => setDecline(true)} />
          <Action
            label={reinforce ? "Reinforce" : "Bring in"}
            icon="download-outline"
            tone="solid"
            disabled={disabled || (!reinforce && !text.trim())}
            press={accept}
          />
        </Rail>
      )}
    </>
  )
}
function CheckRow({ s, decide, disabled }: { s: Check; decide: Decide; disabled: boolean }) {
  const d = useLibrary()
  const first = d.items.find((x) => x.id === s.memoryId)
  const second = d.items.find((x) => x.id === s.otherMemoryId)
  if (!first || first.status !== "active" || (s.otherMemoryId && second?.status !== "active"))
    return <Copy quiet>Items have changed. Refresh the Board to review them.</Copy>
  const teamFirst = s.teamMemoryId === first.id
  return (
    <>
      <Copy strong>
        {s.kind === "redundancy"
          ? "Possible duplicate"
          : s.kind === "conflict"
            ? "Conflicting memories"
            : "Review freshness"}
      </Copy>
      {[first, second].map((x) =>
        x ? (
          <Inset key={x.id}>
            <Rail>
              <Chip id={x.id} />
              {x.team ? (
                <Copy quiet small>
                  Team
                </Copy>
              ) : null}
            </Rail>
            <Copy>{x.content}</Copy>
          </Inset>
        ) : null,
      )}
      <Copy small quiet>
        {s.reason}
      </Copy>
      <Rail end>
        {s.kind === "conflict" && second ? (
          <>
            {[first, second].map((x) => (
              <Action
                key={x.id}
                label={`Archive ${x.id}`}
                disabled={disabled}
                tone="outline"
                press={() =>
                  decide(
                    {
                      action: "attention",
                      kind: "conflict",
                      item: x,
                      other: x === first ? second : first,
                      decision: "archive",
                    },
                    `Archived ${x.id}`,
                  )
                }
              />
            ))}
          </>
        ) : s.kind === "redundancy" && second ? (
          <>
            <Action
              label="Keep both"
              disabled={disabled}
              press={() =>
                decide(
                  { action: "attention", kind: "redundant", item: first, other: second, decision: "keep" },
                  "Kept both",
                )
              }
            />
            <Action
              label={s.teamPair ? "Archive local" : "Draft merge"}
              disabled={disabled}
              tone="outline"
              press={() =>
                decide(
                  {
                    action: "attention",
                    kind: "redundant",
                    item: teamFirst ? second : first,
                    other: teamFirst ? first : second,
                    decision: s.teamPair ? "archive" : "merge",
                  },
                  s.teamPair ? "Archived local copy" : "Merge proposed for review",
                )
              }
            />
          </>
        ) : s.kind === "staleness" ? (
          <>
            <Action
              label="Archive"
              tone="warn"
              disabled={disabled}
              press={() =>
                decide({ action: "attention", item: first, kind: "stale", decision: "archive" }, "Archived")
              }
            />
            <Action
              label="Keep"
              tone="outline"
              disabled={disabled}
              press={() =>
                decide({ action: "attention", item: first, kind: "stale", decision: "keep" }, "Renewed")
              }
            />
          </>
        ) : (
          <Copy quiet>Review this item on the Board.</Copy>
        )}
      </Rail>
    </>
  )
}
export function Evolution({
  stage,
  disabled,
  finish,
}: {
  stage: Stage
  disabled: boolean
  finish: FinishStage
}) {
  const d = useLibrary()
  const candidate = useInk("candidate")
  const [done, setDone] = useState<Record<string, string>>({})
  const id =
    stage.kind === "proposals"
      ? stage.proposalsId
      : stage.kind === "transfer"
        ? stage.transferId
        : stage.checkupId
  const scanning = stage.scanning || (stage.kind === "checkup" && stage.waiting)
  const blocked = disabled || d.disabled || stage.superseded || scanning || d.loading
  const keys =
    stage.kind === "proposals"
      ? stage.candidateIds
      : stage.kind === "transfer"
        ? stage.suggestions.map((x) => `${x.sourceId}:${x.sourceVersion}:${x.content}`)
        : stage.suggestions.map((x) => `${x.kind}:${x.memoryId}:${x.otherMemoryId}`)
  const settledLabel = (k: string) =>
    stage.kind === "transfer" ? (d.settledTransfer(stage.transferId, k) ?? done[k]) : done[k]
  const pending = keys.filter(
    (k) =>
      !settledLabel(k) &&
      !(stage.kind === "proposals" && d.items.some((x) => x.id === k && x.status !== "candidate")),
  ).length
  const title =
    stage.kind === "proposals"
      ? "New memory candidates"
      : stage.kind === "transfer"
        ? "Transfer suggestions"
        : "Review saved memories"
  return (
    <Panel
      icon={
        stage.kind === "proposals"
          ? "file-tray-outline"
          : stage.kind === "transfer"
            ? "swap-horizontal-outline"
            : "git-compare-outline"
      }
      tint={candidate.ink}
      title={title}
      meta={scanning ? undefined : `${keys.length - pending} of ${keys.length} handled`}
    >
      {stage.superseded ? (
        <Copy quiet>This review is no longer active.</Copy>
      ) : scanning ? (
        <Rail>
          <ActivityIndicator />
          <Copy quiet small>
            {stage.kind === "checkup" && stage.waiting
              ? "Waiting for the earlier review"
              : "Checking memories..."}
          </Copy>
        </Rail>
      ) : (
        <>
          <DeskError />
          {keys.map((k, i) => {
            const receipt = (label: string) => {
              if (stage.kind === "transfer") d.markTransferSettled(stage.transferId, k, label)
              setDone((prev) => ({ ...prev, [k]: label }))
            }
            const decide: Decide = (change, label) => {
              if (!blocked)
                void d.change(change, "chat_gate").then((saved) => {
                  if (saved) receipt(label)
                })
            }
            const label = settledLabel(k)
            const item = d.items.find((x) => x.id === k)
            return (
              <View key={k} style={{ gap: 9 }}>
                {i ? <Rule /> : null}
                {label ? (
                  <Copy small quiet>
                    {label}
                  </Copy>
                ) : stage.kind === "proposals" ? (
                  item?.status === "candidate" ? (
                    <>
                      <Rail>
                        <Chip id={item.id} scope={item.scope} />
                        <Copy small ink={candidate.ink}>
                          Candidate
                        </Copy>
                      </Rail>
                      <EditItem
                        key={`${k}:${item.version}`}
                        item={item}
                        surface="chat_gate"
                        finish={() => receipt(`${k} reviewed`)}
                      />
                    </>
                  ) : d.loading ? (
                    <ActivityIndicator />
                  ) : (
                    <Copy quiet>
                      {k} · {item?.status ?? "No longer pending"}
                    </Copy>
                  )
                ) : stage.kind === "transfer" ? (
                  <TransferRow s={stage.suggestions[i]!} decide={decide} disabled={blocked} />
                ) : (
                  <CheckRow s={stage.suggestions[i]!} decide={decide} disabled={blocked} />
                )}
              </View>
            )
          })}
          <Rule />
          <Rail end>
            <Action icon="library-outline" label="Board" press={() => d.open({ view: "board" })} />
            <Action
              label={pending ? `Skip ${pending} remaining` : "Continue"}
              icon="arrow-forward"
              tone={pending ? "outline" : "solid"}
              disabled={disabled || d.busy || !d.ready}
              press={() => void finish(stage.kind, id, `step:${id}`, pending === 0)}
            />
          </Rail>
        </>
      )}
    </Panel>
  )
}
