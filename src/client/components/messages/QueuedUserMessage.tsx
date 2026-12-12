import { t, useI18n } from "../../i18n"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import type { QueuedChatMessage } from "../../../shared/types"
import { isLocalAcpProvider } from "../../../shared/types"
import { cn } from "../../lib/utils"
import { Button } from "../ui/button"
import { escapeAngleBracketsOutsideCode, markdownComponentsWithLinks } from "./shared"
import { ArrowUp, X } from "lucide-react"

interface QueuedUserMessageProps {
  message: QueuedChatMessage
  connections?: readonly { id: string }[]
  onRemove: () => void
  onSendNow: () => void
}

export function QueuedUserMessage({ message, connections, onRemove, onSendNow }: QueuedUserMessageProps) {
  useI18n()
  const connectionId = message.modelOptions?.connectionId
    ?? (message.provider && message.provider !== "opencode" && message.provider !== "antigravity" && !isLocalAcpProvider(message.provider) ? message.modelOptions?.[message.provider]?.connectionId : undefined)
  const missingConnection = connectionId && connections && !connections.some(connection => connection.id === connectionId)
  return (
    <div className="flex justify-end py-2">
      <div className="flex min-w-0 max-w-[85%] sm:max-w-[80%] flex-col items-end gap-1.5">
        {message.attachments.length > 0 ? (
          <div className="flex flex-wrap justify-end gap-2">
            {message.attachments.map((attachment) => (
              <div
                key={attachment.id}
                className="max-w-[220px] rounded-xl border border-dashed border-border bg-transparent px-3 py-2 text-left"
              >
                <div className="truncate text-[13px] font-medium text-foreground">{attachment.displayName}</div>
                <div className="truncate text-[11px] text-muted-foreground">{attachment.mimeType}</div>
              </div>
            ))}
          </div>
        ) : null}
        <div className="relative group min-w-0 max-w-full">
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-end gap-2.5 rounded-[20px] border border-dashed border-border bg-transparent pl-3.5 pr-1.5 py-1.5 prose prose-sm prose-invert text-left text-primary [&_p]:whitespace-pre-line">
            <div className="min-w-0 [overflow-wrap:anywhere]">
              {message.rejection ? (
                <span className="whitespace-pre-wrap">{message.content}</span>
              ) : message.content ? (
                <Markdown remarkPlugins={[remarkGfm]} components={markdownComponentsWithLinks}>{escapeAngleBracketsOutsideCode(message.content)}</Markdown>
              ) : (
                <p className="text-muted-foreground">{t("chat:queued")}</p>
              )}
            </div>
            {message.rejection ? null : <Button
              type="button"
              variant="default"
              size="none"
              className="shrink-0 rounded-full size-[24px] bg-muted text-muted-foreground border border-primary/10 group-hover:!text-primary hover:bg-muted/60"
              aria-label={t("chat:steerNow")}
              onClick={onSendNow}
            >
              <ArrowUp className="size-3.5"/>
            </Button>}
            {message.rejection ? (
              <div className="col-span-2 pr-2 text-xs text-muted-foreground">{t("chat:staleQueuedNativeCommand")}</div>
            ) : missingConnection ? (
              <div className="col-span-2 pr-2 text-xs text-muted-foreground">{t("chat:queuedConnectionMissing")}</div>
            ) : null}
          </div>
          <Button
            type="button"
            variant="none"
            size="none"
            className={cn(
              "!p-0.5 border rounded-full text-xs font-medium text-muted-foreground hover:text-foreground gap-0.5 absolute top-0 left-0 bg-background -translate-x-[28%] -translate-y-[28%]",
              !message.rejection && "opacity-0 scale-[0.1] group-hover:scale-100 group-hover:opacity-100 focus-visible:scale-100 focus-visible:opacity-100",
            )}
            aria-label={t("chat:removeQueuedMessage")}
            onClick={onRemove}
          >
            <X className="size-3"/>
          </Button>
        </div>

      </div>
    </div>
  )
}
