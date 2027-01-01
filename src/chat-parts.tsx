import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { Button, Surface, Text } from "@cloudflare/kumo";
import { CheckCircleIcon, GearIcon, XCircleIcon } from "@phosphor-icons/react";
import {
  actionTitle,
  answerFallback,
  approvalDetail,
  cleanAnswer,
  failureMessage,
  progressMessage,
  slugFromInput
} from "./presentation";

/**
 * Chat tool presentation.
 *
 * A user sees one short progress line and, when needed, one plain result or
 * error line. Tool names, slugs, arguments, JSON and provider errors never
 * reach the page.
 */

function ActivityLine({
  text,
  busy,
  failed
}: {
  text: string;
  busy?: boolean;
  failed?: boolean;
}) {
  return (
    <div className="flex justify-start">
      <Surface className="max-w-[85%] px-4 py-2.5 rounded-xl ring ring-kumo-line">
        <output className="flex items-center gap-2">
          {failed ? (
            <XCircleIcon size={14} className="text-kumo-danger" />
          ) : (
            <GearIcon
              size={14}
              className={
                busy ? "text-kumo-inactive animate-spin" : "text-kumo-inactive"
              }
            />
          )}
          <Text size="sm" variant="secondary">
            {text}
          </Text>
        </output>
      </Surface>
    </div>
  );
}

function NoticeLine({ text }: { text: string }) {
  return (
    <div className="flex justify-start">
      <Surface className="max-w-[85%] px-4 py-2.5 rounded-xl ring ring-kumo-line">
        <div className="flex items-start gap-2">
          <GearIcon size={14} className="mt-0.5 text-kumo-inactive" />
          <Text size="sm" variant="secondary">
            {text}
          </Text>
        </div>
      </Surface>
    </div>
  );
}

/**
 * One short status for a whole assistant turn.
 *
 * Completed internal steps stay hidden. While a step runs, its friendly line
 * replaces the last one, so a task never shows a list of machinery.
 */
export function ActivityCard({
  message,
  streaming
}: {
  message: UIMessage;
  streaming: boolean;
}) {
  const tools = message.parts.filter(isToolUIPart);
  const latest = tools[tools.length - 1];
  // Text the cleaner would remove does not count as an answer.
  const hasText = message.parts.some(
    (part) => part.type === "text" && cleanAnswer(part.text).trim()
  );
  const denied = tools.some(
    (part) =>
      part.state === "output-denied" ||
      (part as { approval?: { approved?: boolean } }).approval?.approved ===
        false
  );

  if (!latest) {
    if (denied && !hasText) {
      return <ActivityLine text="Cancelled. Nothing was run." />;
    }
    if (streaming && !hasText) {
      return <ActivityLine busy text="Zorqen is working…" />;
    }
    return null;
  }

  // The approval card is its own block; no progress line above it.
  if (latest.state === "approval-requested") return null;

  const tool = getToolName(latest);
  const slug = slugFromInput(latest.input);

  if (
    latest.state === "input-available" ||
    latest.state === "input-streaming"
  ) {
    return <ActivityLine busy text={progressMessage(tool, slug, "running")} />;
  }

  // A failed or incomplete action is always stated, even when the model also
  // wrote an answer. Truthful outcome first, polish second.
  if (latest.state === "output-error") {
    return (
      <ActivityLine
        failed
        text="That action did not finish. Please try again."
      />
    );
  }

  const failure = failureMessage(latest.output);
  if (failure) return <ActivityLine failed text={failure} />;

  if (hasText) return null;
  if (streaming)
    return <ActivityLine busy text="Putting the answer together…" />;
  return <NoticeLine text={answerFallback(latest.output)} />;
}

/** Approval stays explicit, with a plain description instead of raw JSON. */
export function ApprovalCard({
  part,
  addToolApprovalResponse
}: {
  part: UIMessage["parts"][number];
  addToolApprovalResponse: (response: {
    id: string;
    approved: boolean;
  }) => void;
}) {
  if (!isToolUIPart(part)) return null;
  const approvalId = (part.approval as { id?: string })?.id;
  const tool = getToolName(part);
  const slug = slugFromInput(part.input);
  const detail = approvalDetail(tool, part.input);
  const inputRecord =
    part.input && typeof part.input === "object" && !Array.isArray(part.input)
      ? (part.input as Record<string, unknown>)
      : {};
  const rawDraftArguments = inputRecord.arguments;
  const draftArguments =
    slug === "GMAIL_CREATE_EMAIL_DRAFT" &&
    rawDraftArguments &&
    typeof rawDraftArguments === "object" &&
    !Array.isArray(rawDraftArguments)
      ? (rawDraftArguments as Record<string, unknown>)
      : null;
  const draftRecipient =
    typeof draftArguments?.recipient_email === "string"
      ? draftArguments.recipient_email
      : "";
  const draftSubject =
    typeof draftArguments?.subject === "string" ? draftArguments.subject : "";
  const draftBody =
    typeof draftArguments?.body === "string" ? draftArguments.body : "";

  return (
    <div className="flex justify-start">
      <Surface className="max-w-[85%] px-4 py-3 rounded-xl ring-2 ring-kumo-warning">
        <div className="flex items-center gap-2 mb-2">
          <GearIcon size={14} className="text-kumo-warning" />
          <Text size="sm" bold>
            Approval needed: {actionTitle(tool, slug)}
          </Text>
        </div>
        {draftArguments ? (
          <div className="space-y-3 mb-3 rounded-lg bg-kumo-elevated p-3">
            <div className="space-y-1">
              <Text size="xs" variant="secondary">
                To
              </Text>
              <Text size="sm">{draftRecipient || "Missing recipient"}</Text>
            </div>
            <div className="space-y-1">
              <Text size="xs" variant="secondary">
                Subject
              </Text>
              <Text size="sm">{draftSubject || "Missing subject"}</Text>
            </div>
            <div className="space-y-1">
              <Text size="xs" variant="secondary">
                Message
              </Text>
              <div className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words text-sm text-kumo-default">
                {draftBody || "Missing message body"}
              </div>
            </div>
          </div>
        ) : detail ? (
          <Text size="sm">
            <span className="font-mono">{detail}</span>
          </Text>
        ) : null}
        <Text size="xs" variant="secondary">
          Nothing runs until you choose. You can stop at any time.
        </Text>
        <div className="flex gap-2 mt-3">
          <Button
            variant="primary"
            size="sm"
            icon={<CheckCircleIcon size={14} />}
            onClick={() => {
              if (approvalId) {
                addToolApprovalResponse({ id: approvalId, approved: true });
              }
            }}
          >
            Approve
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<XCircleIcon size={14} />}
            onClick={() => {
              if (approvalId) {
                addToolApprovalResponse({ id: approvalId, approved: false });
              }
            }}
          >
            Reject
          </Button>
        </div>
      </Surface>
    </div>
  );
}
