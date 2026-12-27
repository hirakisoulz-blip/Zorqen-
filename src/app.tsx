import {
  Suspense,
  useCallback,
  useState,
  useEffect,
  useRef,
  type ReactNode
} from "react";
import { SignIn, SignUp, UserButton, useAuth, useClerk } from "@clerk/react";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import type { ChatAgent } from "./server";
import {
  Badge,
  Button,
  Empty,
  InputArea,
  PoweredByCloudflare,
  Surface,
  Text
} from "@cloudflare/kumo";
import { Toasty, useKumoToastManager } from "@cloudflare/kumo/components/toast";
import { Streamdown } from "streamdown";
import { code } from "@streamdown/code";
import {
  PaperPlaneRightIcon,
  StopIcon,
  TrashIcon,
  GearIcon,
  ChatCircleDotsIcon,
  CircleIcon,
  MoonIcon,
  SunIcon,
  CheckCircleIcon,
  XCircleIcon,
  BrainIcon,
  CaretDownIcon,
  PlusIcon,
  XIcon,
  PaperclipIcon,
  ImageIcon,
  SignOutIcon,
  AppWindowIcon,
  LightningIcon,
  ClockCounterClockwiseIcon
} from "@phosphor-icons/react";

// ── Tabs ──────────────────────────────────────────────────────────────

const TABS = [
  { id: "chat", label: "Chat", Icon: ChatCircleDotsIcon },
  { id: "apps", label: "Apps", Icon: AppWindowIcon },
  { id: "automations", label: "Automations", Icon: LightningIcon },
  { id: "history", label: "History", Icon: ClockCounterClockwiseIcon }
] as const;

type TabId = (typeof TABS)[number]["id"];

function TopNavigation({
  active,
  onChange
}: {
  active: TabId;
  onChange: (tab: TabId) => void;
}) {
  return (
    <nav aria-label="Main" className="max-w-3xl mx-auto px-5">
      <ul className="flex items-stretch gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {TABS.map((tab) => {
          const isActive = tab.id === active;
          const Icon = tab.Icon;
          return (
            <li key={tab.id} className="shrink-0">
              <button
                type="button"
                onClick={() => onChange(tab.id)}
                aria-current={isActive ? "page" : undefined}
                className={`flex items-center gap-2 whitespace-nowrap border-b-2 px-3 py-2.5 text-sm transition-colors ${
                  isActive
                    ? "border-kumo-success font-medium text-kumo-default"
                    : "border-transparent text-kumo-subtle hover:border-kumo-line hover:text-kumo-default"
                }`}
              >
                <Icon
                  size={16}
                  weight={isActive ? "fill" : "regular"}
                  className={isActive ? "text-kumo-success" : undefined}
                />
                {tab.label}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

// ── Attachment helpers ────────────────────────────────────────────────

interface Attachment {
  id: string;
  file: File;
  preview: string;
  mediaType: string;
}

function createAttachment(file: File): Attachment {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    file,
    preview: URL.createObjectURL(file),
    mediaType: file.type || "application/octet-stream"
  };
}

function fileToDataUri(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// ── Small components ──────────────────────────────────────────────────

function ThemeToggle() {
  const [dark, setDark] = useState(
    () => document.documentElement.getAttribute("data-mode") === "dark"
  );

  const toggle = useCallback(() => {
    const next = !dark;
    setDark(next);
    const mode = next ? "dark" : "light";
    document.documentElement.setAttribute("data-mode", mode);
    document.documentElement.style.colorScheme = mode;
    localStorage.setItem("theme", mode);
  }, [dark]);

  return (
    <Button
      variant="secondary"
      shape="square"
      icon={dark ? <SunIcon size={16} /> : <MoonIcon size={16} />}
      onClick={toggle}
      aria-label="Toggle theme"
    />
  );
}

// ── Tool rendering ────────────────────────────────────────────────────

function ToolIO({ label, value }: { label: string; value: unknown }) {
  if (value === undefined || value === null) return null;
  const text =
    typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (!text) return null;
  return (
    <div className="mt-1">
      <Text size="xs" variant="secondary" bold>
        {label}
      </Text>
      <pre className="mt-0.5 font-mono text-xs text-kumo-subtle whitespace-pre-wrap overflow-auto max-h-64">
        {text}
      </pre>
    </div>
  );
}

/** Short, plain progress text for a tool call. No tool names in chat. */
const TOOL_PROGRESS: Record<
  string,
  { running: string; done: string; failed: string }
> = {
  runAppTool: {
    running: "Working with your apps…",
    done: "App action finished",
    failed: "The app action did not finish"
  },
  searchAppTools: {
    running: "Looking for app actions…",
    done: "App search finished",
    failed: "The app search did not finish"
  },
  getAppToolSchemas: {
    running: "Checking app action details…",
    done: "App details ready",
    failed: "Could not read the app details"
  },
  getWeather: {
    running: "Checking the weather…",
    done: "Weather ready",
    failed: "Could not get the weather"
  },
  calculate: {
    running: "Calculating…",
    done: "Calculation ready",
    failed: "The calculation did not finish"
  },
  scheduleTask: {
    running: "Scheduling the task…",
    done: "Task scheduled",
    failed: "Could not schedule the task"
  },
  getScheduledTasks: {
    running: "Reading your tasks…",
    done: "Tasks ready",
    failed: "Could not read your tasks"
  },
  cancelScheduledTask: {
    running: "Cancelling the task…",
    done: "Task cancelled",
    failed: "Could not cancel the task"
  }
};

function toolProgress(
  toolName: string,
  phase: "running" | "done" | "failed"
): string {
  const entry = TOOL_PROGRESS[toolName];
  if (entry) return entry[phase];
  if (phase === "running") return "Working…";
  if (phase === "done") return "Step finished";
  return "A step did not finish";
}

/** A plain name for a tool, so raw provider names never reach the UI. */
const TOOL_NAMES: Record<string, string> = {
  runAppTool: "App action",
  searchAppTools: "App search",
  getAppToolSchemas: "App details",
  getWeather: "Weather check",
  calculate: "Calculation",
  scheduleTask: "Scheduled task",
  getScheduledTasks: "Scheduled tasks",
  cancelScheduledTask: "Scheduled task"
};

function toolTitle(toolName: string): string {
  return TOOL_NAMES[toolName] ?? "Action";
}

/** Read the safe error message from an app tool result, or null. */
function appResultError(output: unknown): string | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return null;
  }
  const record = output as Record<string, unknown>;
  if (typeof record.error !== "string" || !record.error) return null;
  const message = record.message;
  return typeof message === "string" && message
    ? message
    : "The action did not finish.";
}

/** Technical input, output and error text, folded away by default. */
function TechnicalDetails({
  input,
  output,
  errorText
}: {
  input?: unknown;
  output?: unknown;
  errorText?: string;
}) {
  if (input === undefined && output === undefined && !errorText) return null;
  return (
    <details className="mt-1">
      <summary className="cursor-pointer select-none text-xs text-kumo-subtle">
        Technical details
      </summary>
      {errorText ? <ToolIO label="Error" value={errorText} /> : null}
      <ToolIO label="Input" value={input} />
      <ToolIO label="Output" value={output} />
    </details>
  );
}

function ToolPartView({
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
  const toolName = getToolName(part);

  // Completed. The model writes the real answer; this is a short progress line.
  if (part.state === "output-available") {
    const failure = appResultError(part.output);
    return (
      <div className="flex justify-start">
        <Surface
          className={`max-w-[85%] px-4 py-2.5 rounded-xl ${
            failure ? "ring-2 ring-kumo-danger" : "ring ring-kumo-line"
          }`}
        >
          <output className="flex items-center gap-2">
            <GearIcon
              size={14}
              className={failure ? "text-kumo-danger" : "text-kumo-inactive"}
            />
            <Text size="sm" bold>
              {toolProgress(toolName, failure ? "failed" : "done")}
            </Text>
            <Badge variant={failure ? "destructive" : "secondary"}>
              {failure ? "Failed" : "Done"}
            </Badge>
          </output>
          {failure ? (
            <div className="mt-1">
              <Text size="xs" variant="secondary">
                {failure}
              </Text>
            </div>
          ) : null}
          <TechnicalDetails input={part.input} output={part.output} />
        </Surface>
      </div>
    );
  }

  // Needs approval
  if ("approval" in part && part.state === "approval-requested") {
    const approvalId = (part.approval as { id?: string })?.id;
    return (
      <div className="flex justify-start">
        <Surface className="max-w-[85%] px-4 py-3 rounded-xl ring-2 ring-kumo-warning">
          <div className="flex items-center gap-2 mb-2">
            <GearIcon size={14} className="text-kumo-warning" />
            <Text size="sm" bold>
              Approval needed: {toolTitle(toolName)}
            </Text>
          </div>
          <div className="font-mono mb-3">
            <Text size="xs" variant="secondary">
              {JSON.stringify(part.input, null, 2)}
            </Text>
          </div>
          <div className="flex gap-2">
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

  // Rejected / denied
  if (
    part.state === "output-denied" ||
    ("approval" in part &&
      (part.approval as { approved?: boolean })?.approved === false)
  ) {
    return (
      <div className="flex justify-start">
        <Surface className="max-w-[85%] px-4 py-2.5 rounded-xl ring ring-kumo-line">
          <div className="flex items-center gap-2">
            <XCircleIcon size={14} className="text-kumo-danger" />
            <Text size="xs" variant="secondary" bold>
              {toolTitle(toolName)}
            </Text>
            <Badge variant="secondary">Rejected</Badge>
          </div>
        </Surface>
      </div>
    );
  }

  // Errored. The model explains it; raw error text stays in the details.
  if (part.state === "output-error") {
    return (
      <div className="flex justify-start">
        <Surface className="max-w-[85%] px-4 py-2.5 rounded-xl ring-2 ring-kumo-danger">
          <output className="flex items-center gap-2">
            <XCircleIcon size={14} className="text-kumo-danger" />
            <Text size="sm" bold>
              {toolProgress(toolName, "failed")}
            </Text>
            <Badge variant="destructive">Error</Badge>
          </output>
          <div className="mt-1">
            <Text size="xs" variant="secondary">
              Please try again.
            </Text>
          </div>
          <TechnicalDetails
            input={part.input}
            errorText={part.errorText || "Tool call failed"}
          />
        </Surface>
      </div>
    );
  }

  // Executing. A plain progress line only; input may still be streaming.
  if (part.state === "input-available" || part.state === "input-streaming") {
    return (
      <div className="flex justify-start">
        <Surface className="max-w-[85%] px-4 py-2.5 rounded-xl ring ring-kumo-line">
          <output className="flex items-center gap-2">
            <GearIcon size={14} className="text-kumo-inactive animate-spin" />
            <Text size="sm" variant="secondary">
              {toolProgress(toolName, "running")}
            </Text>
          </output>
        </Surface>
      </div>
    );
  }

  return null;
}

// ── Sections ──────────────────────────────────────────────────────────

function SectionHeader({
  title,
  description,
  action
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-3 flex-wrap">
      <div className="space-y-1 min-w-0">
        <Text variant="heading3" as="h2">
          {title}
        </Text>
        <Text size="sm" variant="secondary">
          {description}
        </Text>
      </div>
      {action}
    </div>
  );
}

function EmptyCard({
  icon,
  title,
  children
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <Surface className="rounded-xl ring ring-kumo-line">
      <Empty icon={icon} title={title} contents={children} />
    </Surface>
  );
}

// ── Apps ──────────────────────────────────────────────────────────────

/** Mirrors the safe app summary the Worker returns. No IDs or tokens. */
type AppState =
  | "connected"
  | "pending"
  | "attention"
  | "no_auth"
  | "not_connected";

interface AppItem {
  slug: string;
  name: string;
  description: string;
  authRequired: boolean;
  state: AppState;
}

interface AppsNotice {
  result: string;
  slug: string;
}

function appStatusText(app: AppItem): string {
  switch (app.state) {
    case "connected":
      return "Connected";
    case "pending":
      return "Waiting for sign-in";
    case "attention":
      return "Needs attention";
    case "no_auth":
      return "Ready to use";
    default:
      return "Not connected";
  }
}

function appsNoticeText(notice: AppsNotice, apps: AppItem[] | null): string {
  const name = apps?.find((app) => app.slug === notice.slug)?.name;
  const label = name ? ` ${name}` : " this app";
  switch (notice.result) {
    case "connected":
      return `${name ?? "The app"} is connected to your account.`;
    case "pending":
      return `The sign-in for${label} is not finished yet. Open the app card to try again.`;
    case "signin":
      return "Please sign in again to connect apps.";
    case "unsupported":
      return "This app is not available in Zorqen.";
    default:
      return `The sign-in for${label} did not finish. Please try again.`;
  }
}

/**
 * Official brand mark for an app, keyed by toolkit slug.
 *
 * The marks are bundled in `public/app-logos` as small SVG files, so the card
 * never loads an external image. A slug without a mark falls back to the
 * app's initial letter, so a new allowlisted app still looks right.
 */
const APP_LOGOS: Record<string, { src: string }> = {
  gmail: { src: "/app-logos/gmail.svg" },
  googlecalendar: { src: "/app-logos/google-calendar.svg" },
  github: { src: "/app-logos/github.svg" },
  slack: { src: "/app-logos/slack.svg" }
};

function AppLogo({ app }: { app: AppItem }) {
  const [failed, setFailed] = useState(false);
  const logo = APP_LOGOS[app.slug.toLowerCase()];

  if (!logo || failed) {
    return (
      <div
        className="shrink-0 h-11 w-11 rounded-lg bg-kumo-control ring ring-kumo-line flex items-center justify-center text-base font-semibold text-kumo-default select-none"
        aria-hidden="true"
      >
        {app.name.slice(0, 1).toUpperCase()}
      </div>
    );
  }

  return (
    <div className="shrink-0 h-11 w-11 rounded-lg bg-white ring ring-kumo-line flex items-center justify-center">
      <img
        src={logo.src}
        alt={`${app.name} logo`}
        width={24}
        height={24}
        className="h-6 w-6"
        decoding="async"
        onError={() => setFailed(true)}
      />
    </div>
  );
}

function AppCard({
  app,
  busy,
  busyAction,
  confirming,
  connectEnabled,
  message,
  onConnect,
  onAskDisconnect,
  onCancelDisconnect,
  onCancelPending,
  onDisconnect
}: {
  app: AppItem;
  busy: boolean;
  busyAction?: "connect" | "disconnect";
  confirming: boolean;
  connectEnabled: boolean;
  message?: string;
  onConnect: () => void;
  onAskDisconnect: () => void;
  onCancelDisconnect: () => void;
  onCancelPending: () => void;
  onDisconnect: () => void;
}) {
  const isConnected = app.state === "connected";
  const isPending = app.state === "pending";
  const needsAttention = app.state === "attention";
  const connecting = busy && busyAction === "connect";
  const disconnecting = busy && busyAction === "disconnect";

  return (
    <Surface className="rounded-xl ring ring-kumo-line p-4 flex flex-col gap-3">
      <div className="flex items-start gap-3">
        <AppLogo app={app} />
        <div className="min-w-0 flex-1 space-y-1">
          <Text size="sm" bold as="h3">
            {app.name}
          </Text>
          <Text size="xs" variant="secondary">
            {app.description || "Connects this app to your Zorqen account."}
          </Text>
        </div>
      </div>

      <div className="flex items-center gap-1.5">
        <CircleIcon
          size={8}
          weight="fill"
          className={
            isConnected
              ? "text-kumo-success"
              : needsAttention
                ? "text-kumo-danger"
                : isPending
                  ? "text-kumo-warning"
                  : "text-kumo-inactive"
          }
        />
        <Text size="xs" variant="secondary">
          {appStatusText(app)}
        </Text>
      </div>

      {message && (
        <Text size="xs" variant="secondary">
          {message}
        </Text>
      )}

      <div className="mt-auto flex flex-wrap gap-2">
        {confirming ? (
          <>
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={onDisconnect}
            >
              {disconnecting ? "Disconnecting…" : "Confirm disconnect"}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={onCancelDisconnect}
            >
              Cancel
            </Button>
          </>
        ) : isConnected ? (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={onAskDisconnect}
          >
            {disconnecting ? "Disconnecting…" : "Disconnect"}
          </Button>
        ) : isPending ? (
          <>
            <Button
              variant="primary"
              size="sm"
              disabled={busy || !connectEnabled}
              onClick={onConnect}
            >
              {connecting ? "Opening…" : "Try again"}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={onCancelPending}
            >
              {disconnecting ? "Cancelling…" : "Cancel"}
            </Button>
          </>
        ) : needsAttention ? (
          <>
            <Button
              variant="primary"
              size="sm"
              disabled={busy || !connectEnabled}
              onClick={onConnect}
            >
              {connecting ? "Opening…" : "Try again"}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={onAskDisconnect}
            >
              {disconnecting ? "Removing…" : "Remove"}
            </Button>
          </>
        ) : connectEnabled ? (
          <Button
            variant={app.state === "no_auth" ? "secondary" : "primary"}
            size="sm"
            disabled={busy}
            onClick={onConnect}
          >
            {connecting ? "Opening…" : "Connect"}
          </Button>
        ) : (
          <Text size="xs" variant="secondary">
            Connecting is not open yet.
          </Text>
        )}
      </div>
    </Surface>
  );
}

function AppsPanel() {
  const [apps, setApps] = useState<AppItem[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<{
    slug: string;
    action: "connect" | "disconnect";
  } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<AppsNotice | null>(null);
  const [connectEnabled, setConnectEnabled] = useState(true);
  const [attempt, setAttempt] = useState(0);

  // Read the callback result once, then drop it from the address bar.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get("result");
    if (params.get("tab") === "apps" || result) {
      window.history.replaceState(null, "", window.location.pathname);
    }
    if (result) setNotice({ result, slug: params.get("app") ?? "" });
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    (async () => {
      try {
        const response = await fetch("/api/apps", {
          credentials: "same-origin",
          headers: { accept: "application/json" }
        });
        const data = (await response.json().catch(() => null)) as {
          apps?: AppItem[];
          connectEnabled?: boolean;
          message?: string;
        } | null;
        if (cancelled) return;
        if (response.status === 401) {
          setLoadError("Your session ended. Reload the page to sign in again.");
        } else if (!response.ok || !Array.isArray(data?.apps)) {
          setLoadError(data?.message ?? "Could not load your apps.");
        } else {
          setApps(data.apps);
          setConnectEnabled(data.connectEnabled === true);
        }
      } catch {
        if (!cancelled) setLoadError("Could not load your apps.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const setMessage = useCallback((slug: string, message: string) => {
    setMessages((prev) => ({ ...prev, [slug]: message }));
  }, []);

  const connect = useCallback(
    async (app: AppItem) => {
      setBusy({ slug: app.slug, action: "connect" });
      setMessage(app.slug, "");
      try {
        const response = await fetch(
          `/api/apps/${encodeURIComponent(app.slug)}/connect`,
          { method: "POST", credentials: "same-origin" }
        );
        const data = (await response.json().catch(() => null)) as {
          redirectUrl?: string;
          message?: string;
        } | null;
        if (response.ok && typeof data?.redirectUrl === "string") {
          window.location.assign(data.redirectUrl);
          return;
        }
        setMessage(
          app.slug,
          data?.message ?? "Could not start the sign-in. Please try again."
        );
      } catch {
        setMessage(app.slug, "Could not start the sign-in. Please try again.");
      } finally {
        setBusy(null);
      }
    },
    [setMessage]
  );

  const disconnect = useCallback(
    async (app: AppItem) => {
      setBusy({ slug: app.slug, action: "disconnect" });
      setMessage(app.slug, "");
      try {
        const response = await fetch(
          `/api/apps/${encodeURIComponent(app.slug)}/disconnect`,
          { method: "POST", credentials: "same-origin" }
        );
        const data = (await response.json().catch(() => null)) as {
          message?: string;
        } | null;
        if (!response.ok) {
          setMessage(
            app.slug,
            data?.message ?? "Could not disconnect this app."
          );
          return;
        }
        setConfirming(null);
        setAttempt((n) => n + 1);
      } catch {
        setMessage(app.slug, "Could not disconnect this app.");
      } finally {
        setBusy(null);
      }
    },
    [setMessage]
  );

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-3xl mx-auto px-5 py-6 space-y-5">
        <SectionHeader
          title="Apps"
          description="Connect apps so Zorqen can work with your tools."
        />

        {notice && (
          <Surface className="rounded-xl ring ring-kumo-line px-4 py-3 flex items-start justify-between gap-3">
            <Text size="sm">{appsNoticeText(notice, apps)}</Text>
            <Button
              variant="ghost"
              shape="square"
              aria-label="Dismiss message"
              icon={<XIcon size={14} />}
              onClick={() => setNotice(null)}
            />
          </Surface>
        )}

        {loading && apps === null && (
          <Surface className="rounded-xl ring ring-kumo-line px-4 py-6 text-center">
            <Text size="sm" variant="secondary">
              Loading apps…
            </Text>
          </Surface>
        )}

        {loadError && (
          <EmptyCard
            icon={<AppWindowIcon size={30} />}
            title="Apps unavailable"
          >
            <div className="space-y-3">
              <Text size="sm" variant="secondary">
                {loadError}
              </Text>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setAttempt((n) => n + 1)}
              >
                Try again
              </Button>
            </div>
          </EmptyCard>
        )}

        {!loadError && apps !== null && apps.length === 0 && (
          <EmptyCard
            icon={<AppWindowIcon size={30} />}
            title="No apps available"
          >
            <Text size="sm" variant="secondary">
              The owner has not enabled any apps yet. Check back later.
            </Text>
          </EmptyCard>
        )}

        {!loadError && apps !== null && apps.length > 0 && (
          <div className="grid gap-3 sm:grid-cols-2">
            {apps.map((app) => (
              <AppCard
                key={app.slug}
                app={app}
                busy={busy?.slug === app.slug}
                busyAction={busy?.slug === app.slug ? busy.action : undefined}
                confirming={confirming === app.slug}
                connectEnabled={connectEnabled}
                message={messages[app.slug] || undefined}
                onConnect={() => void connect(app)}
                onAskDisconnect={() => {
                  setConfirming(app.slug);
                  setMessage(app.slug, "");
                }}
                onCancelDisconnect={() => setConfirming(null)}
                onCancelPending={() => void disconnect(app)}
                onDisconnect={() => void disconnect(app)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function AutomationsPanel({ onOpenChat }: { onOpenChat: () => void }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-3xl mx-auto px-5 py-6 space-y-5">
        <SectionHeader
          title="Automations"
          description="Tasks that Zorqen runs for you on a schedule."
          action={
            <Button
              variant="primary"
              icon={<PlusIcon size={16} />}
              onClick={onOpenChat}
            >
              Create in chat
            </Button>
          }
        />
        <EmptyCard
          icon={<LightningIcon size={30} />}
          title="No automations yet"
        >
          <div className="space-y-3">
            <Text size="sm" variant="secondary">
              Ask Zorqen in chat to schedule a task. New automations will show
              here.
            </Text>
            <Button variant="outline" size="sm" onClick={onOpenChat}>
              Go to chat
            </Button>
          </div>
        </EmptyCard>
      </div>
    </div>
  );
}

function HistoryPanel() {
  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-3xl mx-auto px-5 py-6 space-y-5">
        <SectionHeader
          title="History"
          description="Runs of your automations, newest first."
        />
        <EmptyCard
          icon={<ClockCounterClockwiseIcon size={30} />}
          title="No runs yet"
        >
          <Text size="sm" variant="secondary">
            When an automation runs, its record will show here.
          </Text>
        </EmptyCard>
      </div>
    </div>
  );
}

// ── Main chat ─────────────────────────────────────────────────────────

function Chat() {
  const [connected, setConnected] = useState(false);
  const [input, setInput] = useState("");
  const [activeTab, setActiveTab] = useState<TabId>(() => {
    // A sign-in return trip lands on the Apps tab.
    const params = new URLSearchParams(window.location.search);
    return params.get("tab") === "apps" || params.get("result")
      ? "apps"
      : "chat";
  });
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const toasts = useKumoToastManager();

  const { signOut } = useClerk();

  // The Worker picks the ChatAgent instance for the signed-in user. `basePath`
  // sends the socket to /chat, and the Worker adds the verified user name.
  const agent = useAgent<ChatAgent>({
    agent: "ChatAgent",
    basePath: "chat",
    onOpen: useCallback(() => setConnected(true), []),
    onClose: useCallback(() => setConnected(false), []),
    onError: useCallback(
      (error: Event) => console.error("WebSocket error:", error),
      []
    ),
    onMessage: useCallback(
      (message: MessageEvent) => {
        try {
          const data = JSON.parse(String(message.data));
          if (data.type === "scheduled-task") {
            toasts.add({
              title: "Scheduled task completed",
              description: data.description,
              timeout: 0
            });
          }
        } catch {
          // Not JSON or not our event
        }
      },
      [toasts]
    )
  });

  const {
    messages,
    sendMessage,
    clearHistory,
    addToolApprovalResponse,
    stop,
    status
  } = useAgentChat({
    agent,
    experimental_throttle: 100,
    onToolCall: async ({ toolCall, addToolOutput }) => {
      if (toolCall.toolName === "getUserTimezone") {
        addToolOutput({
          toolCallId: toolCall.toolCallId,
          output: {
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            localTime: new Date().toLocaleTimeString()
          }
        });
      }
    }
  });

  const isStreaming = status === "streaming" || status === "submitted";

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // Re-focus the input after streaming ends
  useEffect(() => {
    if (!isStreaming && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [isStreaming]);

  const addFiles = useCallback((files: FileList | File[]) => {
    const images = Array.from(files).filter((f) => f.type.startsWith("image/"));
    if (images.length === 0) return;
    setAttachments((prev) => [...prev, ...images.map(createAttachment)]);
  }, []);

  const removeAttachment = useCallback((id: string) => {
    setAttachments((prev) => {
      const att = prev.find((a) => a.id === id);
      if (att) URL.revokeObjectURL(att.preview);
      return prev.filter((a) => a.id !== id);
    });
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer.types.includes("Files")) setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.currentTarget === e.target) setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);
      if (e.dataTransfer.files.length > 0) addFiles(e.dataTransfer.files);
    },
    [addFiles]
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (const item of items) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        addFiles(files);
      }
    },
    [addFiles]
  );

  const send = useCallback(async () => {
    const text = input.trim();
    if ((!text && attachments.length === 0) || isStreaming) return;
    setInput("");

    const parts: Array<
      | { type: "text"; text: string }
      | { type: "file"; mediaType: string; url: string }
    > = [];
    if (text) parts.push({ type: "text", text });

    for (const att of attachments) {
      const dataUri = await fileToDataUri(att.file);
      parts.push({ type: "file", mediaType: att.mediaType, url: dataUri });
    }

    for (const att of attachments) URL.revokeObjectURL(att.preview);
    setAttachments([]);

    sendMessage({ role: "user", parts });
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  }, [input, attachments, isStreaming, sendMessage]);

  return (
    <div
      className="flex flex-col h-screen bg-kumo-elevated relative"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragging && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-kumo-elevated/80 backdrop-blur-sm border-2 border-dashed border-kumo-brand rounded-xl m-2 pointer-events-none">
          <div className="flex flex-col items-center gap-2 text-kumo-brand">
            <ImageIcon size={40} />
            <Text variant="heading3" as="span">
              Drop images here
            </Text>
          </div>
        </div>
      )}

      {/* Header */}
      <header className="bg-kumo-base border-b border-kumo-line">
        <div className="max-w-3xl mx-auto px-5 py-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <h1 className="text-lg font-semibold text-kumo-default whitespace-nowrap">
              <span className="mr-2">⛅</span>Zorqen
            </h1>
            <Badge variant="secondary" className="hidden sm:inline-flex">
              <ChatCircleDotsIcon size={12} weight="bold" className="mr-1" />
              AI Chat
            </Badge>
          </div>
          <div className="flex items-center gap-2 sm:gap-3">
            <div
              className="flex items-center gap-1.5"
              title={connected ? "Chat connected" : "Chat disconnected"}
            >
              <CircleIcon
                size={8}
                weight="fill"
                className={connected ? "text-kumo-success" : "text-kumo-danger"}
              />
              <span className="hidden sm:inline">
                <Text size="xs" variant="secondary">
                  {connected ? "Connected" : "Disconnected"}
                </Text>
              </span>
            </div>
            <ThemeToggle />
            <Button
              variant="secondary"
              shape="square"
              aria-label="Clear chat"
              icon={<TrashIcon size={16} />}
              onClick={clearHistory}
            />
            <Button
              variant="secondary"
              shape="square"
              aria-label="Sign out"
              icon={<SignOutIcon size={16} />}
              onClick={async () => {
                await fetch("/api/session", {
                  method: "DELETE",
                  credentials: "same-origin"
                }).catch(() => undefined);
                await signOut({ redirectUrl: "/" });
              }}
            />
            <UserButton />
          </div>
        </div>
        <TopNavigation active={activeTab} onChange={setActiveTab} />
      </header>

      <main className="flex-1 min-h-0">
        <section
          className={activeTab === "chat" ? "flex h-full flex-col" : "hidden"}
        >
          {/* Messages */}
          <div className="flex-1 overflow-y-auto">
            <div className="max-w-3xl mx-auto px-5 py-6 space-y-5">
              {messages.length === 0 && (
                <Empty
                  icon={<ChatCircleDotsIcon size={32} />}
                  title="Start a conversation"
                  contents={
                    <div className="flex flex-wrap justify-center gap-2">
                      {[
                        "What's the weather in Paris?",
                        "What timezone am I in?",
                        "Calculate 5000 * 3",
                        "Remind me in 5 minutes to take a break"
                      ].map((prompt) => (
                        <Button
                          key={prompt}
                          variant="outline"
                          size="sm"
                          disabled={isStreaming}
                          onClick={() => {
                            sendMessage({
                              role: "user",
                              parts: [{ type: "text", text: prompt }]
                            });
                          }}
                        >
                          {prompt}
                        </Button>
                      ))}
                    </div>
                  }
                />
              )}

              {messages.map((message: UIMessage, index: number) => {
                const isUser = message.role === "user";
                const isLastAssistant =
                  message.role === "assistant" && index === messages.length - 1;

                return (
                  <div key={message.id} className="space-y-2">
                    {/* Render parts in chronological (array) order */}
                    {message.parts.map((part, i) => {
                      const key = `${message.id}-${i}`;

                      if (isToolUIPart(part)) {
                        return (
                          <ToolPartView
                            key={key}
                            part={part}
                            addToolApprovalResponse={addToolApprovalResponse}
                          />
                        );
                      }

                      if (part.type === "reasoning") {
                        if (!part.text.trim()) return null;
                        const isDone = part.state === "done" || !isStreaming;
                        return (
                          <div key={key} className="flex justify-start">
                            <details className="max-w-[85%] w-full">
                              <summary className="flex items-center gap-2 cursor-pointer px-3 py-2 rounded-lg bg-purple-500/10 border border-purple-500/20 text-sm select-none">
                                <BrainIcon
                                  size={14}
                                  className="text-purple-400"
                                />
                                <span className="font-medium text-kumo-default">
                                  Reasoning
                                </span>
                                {isDone ? (
                                  <span className="text-xs text-kumo-success">
                                    Complete
                                  </span>
                                ) : (
                                  <span className="text-xs text-kumo-brand">
                                    Thinking...
                                  </span>
                                )}
                                <CaretDownIcon
                                  size={14}
                                  className="ml-auto text-kumo-inactive"
                                />
                              </summary>
                              <pre className="mt-2 px-3 py-2 rounded-lg bg-kumo-control text-xs text-kumo-default whitespace-pre-wrap overflow-auto max-h-64">
                                {part.text}
                              </pre>
                            </details>
                          </div>
                        );
                      }

                      if (
                        part.type === "file" &&
                        part.mediaType.startsWith("image/")
                      ) {
                        return (
                          <div
                            key={key}
                            className={`flex ${isUser ? "justify-end" : "justify-start"}`}
                          >
                            <img
                              src={part.url}
                              alt="Attachment"
                              className="max-h-64 rounded-xl border border-kumo-line object-contain"
                            />
                          </div>
                        );
                      }

                      if (part.type === "text") {
                        if (!part.text) return null;

                        if (isUser) {
                          return (
                            <div key={key} className="flex justify-end">
                              <div className="max-w-[85%] px-4 py-2.5 rounded-2xl rounded-br-md bg-kumo-contrast text-kumo-inverse leading-relaxed">
                                {part.text}
                              </div>
                            </div>
                          );
                        }

                        return (
                          <div key={key} className="flex justify-start">
                            <div className="max-w-[85%] rounded-2xl rounded-bl-md bg-kumo-base text-kumo-default leading-relaxed">
                              <Streamdown
                                className="sd-theme rounded-2xl rounded-bl-md p-3"
                                plugins={{ code }}
                                controls={false}
                                isAnimating={isLastAssistant && isStreaming}
                              >
                                {part.text}
                              </Streamdown>
                            </div>
                          </div>
                        );
                      }

                      return null;
                    })}
                  </div>
                );
              })}

              <div ref={messagesEndRef} />
            </div>
          </div>

          {/* Input */}
          <div className="border-t border-kumo-line bg-kumo-base">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                send();
              }}
              className="max-w-3xl mx-auto px-5 py-4"
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*"
                aria-label="Upload image attachments"
                className="hidden"
                onChange={(e) => {
                  if (e.target.files) addFiles(e.target.files);
                  e.target.value = "";
                }}
              />

              {attachments.length > 0 && (
                <div className="flex gap-2 mb-2 flex-wrap">
                  {attachments.map((att) => (
                    <div
                      key={att.id}
                      className="relative group rounded-lg border border-kumo-line bg-kumo-control overflow-hidden"
                    >
                      <img
                        src={att.preview}
                        alt={att.file.name}
                        className="h-16 w-16 object-cover"
                      />
                      <button
                        type="button"
                        onClick={() => removeAttachment(att.id)}
                        className="absolute top-0.5 right-0.5 rounded-full bg-kumo-contrast/80 text-kumo-inverse p-0.5 opacity-0 group-hover:opacity-100 transition-opacity"
                        aria-label={`Remove ${att.file.name}`}
                      >
                        <XIcon size={10} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex items-end gap-3 rounded-xl border border-kumo-line bg-kumo-base p-3 shadow-sm focus-within:ring-2 focus-within:ring-kumo-ring focus-within:border-transparent transition-shadow">
                <Button
                  type="button"
                  variant="ghost"
                  shape="square"
                  aria-label="Attach images"
                  icon={<PaperclipIcon size={18} />}
                  onClick={() => fileInputRef.current?.click()}
                  disabled={!connected || isStreaming}
                  className="mb-0.5"
                />
                <InputArea
                  ref={textareaRef}
                  value={input}
                  onValueChange={setInput}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      send();
                    }
                  }}
                  onInput={(e) => {
                    const el = e.currentTarget;
                    el.style.height = "auto";
                    el.style.height = `${el.scrollHeight}px`;
                  }}
                  onPaste={handlePaste}
                  placeholder={
                    attachments.length > 0
                      ? "Add a message or send images..."
                      : "Send a message..."
                  }
                  disabled={!connected || isStreaming}
                  rows={1}
                  className="flex-1 ring-0! focus:ring-0! shadow-none! bg-transparent! outline-none! resize-none max-h-40"
                />
                {isStreaming ? (
                  <Button
                    type="button"
                    variant="secondary"
                    shape="square"
                    aria-label="Stop generation"
                    icon={<StopIcon size={18} />}
                    onClick={stop}
                    className="mb-0.5"
                  />
                ) : (
                  <Button
                    type="submit"
                    variant="primary"
                    shape="square"
                    aria-label="Send message"
                    disabled={
                      (!input.trim() && attachments.length === 0) || !connected
                    }
                    icon={<PaperPlaneRightIcon size={18} />}
                    className="mb-0.5"
                  />
                )}
              </div>
            </form>
            <div className="flex justify-center pb-3">
              <PoweredByCloudflare href="https://developers.cloudflare.com/agents/" />
            </div>
          </div>
        </section>

        {activeTab === "apps" && <AppsPanel />}
        {activeTab === "automations" && (
          <AutomationsPanel onOpenChat={() => setActiveTab("chat")} />
        )}
        {activeTab === "history" && <HistoryPanel />}
      </main>
    </div>
  );
}

// ── Authentication gate ───────────────────────────────────────────────

function CenteredNotice({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center justify-center h-screen px-5 text-center text-kumo-subtle">
      {children}
    </div>
  );
}

function AuthScreen() {
  const [mode, setMode] = useState<"sign-in" | "sign-up">("sign-in");

  const switchMode = (next: "sign-in" | "sign-up") => {
    // Clear Clerk hash routing steps before showing the other component.
    window.history.replaceState(null, "", window.location.pathname);
    setMode(next);
  };

  return (
    <div className="flex flex-col h-screen bg-kumo-elevated">
      <header className="px-5 py-4 bg-kumo-base border-b border-kumo-line">
        <div className="max-w-3xl mx-auto flex items-center gap-3">
          <h1 className="text-lg font-semibold text-kumo-default">
            <span className="mr-2">⛅</span>Zorqen
          </h1>
          <Badge variant="secondary">
            <ChatCircleDotsIcon size={12} weight="bold" className="mr-1" />
            AI Chat
          </Badge>
        </div>
      </header>
      <div className="flex-1 overflow-y-auto flex flex-col items-center justify-center gap-4 p-5">
        {mode === "sign-in" ? (
          <SignIn routing="hash" />
        ) : (
          <SignUp routing="hash" />
        )}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => switchMode(mode === "sign-in" ? "sign-up" : "sign-in")}
        >
          {mode === "sign-in"
            ? "No account yet? Sign up"
            : "Already have an account? Sign in"}
        </Button>
      </div>
    </div>
  );
}

function AuthGate() {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const { signOut } = useClerk();
  const [session, setSession] = useState<"loading" | "ready" | "error">(
    "loading"
  );
  const [attempt, setAttempt] = useState(0);

  // Exchange the Clerk session token for a signed Zorqen cookie. The Worker
  // verifies the token and sets the cookie; the browser never sends a user ID.
  useEffect(() => {
    if (!isLoaded) return;
    if (!isSignedIn) {
      setSession("loading");
      return;
    }
    let cancelled = false;
    setSession("loading");
    (async () => {
      try {
        const token = await getToken();
        if (!token) throw new Error("No Clerk session token");
        const response = await fetch("/api/session", {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          credentials: "same-origin"
        });
        if (cancelled) return;
        setSession(response.ok ? "ready" : "error");
      } catch {
        if (!cancelled) setSession("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isLoaded, isSignedIn, getToken, attempt]);

  // Keep the signed cookie fresh while the tab stays open.
  useEffect(() => {
    if (session !== "ready") return;
    const timer = setInterval(
      () => {
        void (async () => {
          try {
            const token = await getToken();
            if (!token) return;
            await fetch("/api/session", {
              headers: { Authorization: `Bearer ${token}` },
              credentials: "same-origin"
            });
          } catch {
            // The next reconnect or reload will retry.
          }
        })();
      },
      45 * 60 * 1000
    );
    return () => clearInterval(timer);
  }, [session, getToken]);

  if (!isLoaded) return <CenteredNotice>Loading...</CenteredNotice>;
  if (!isSignedIn) return <AuthScreen />;
  if (session === "loading") return <CenteredNotice>Loading...</CenteredNotice>;

  if (session === "error") {
    return (
      <CenteredNotice>
        <div className="flex flex-col items-center gap-3">
          <Text>Could not open a chat session.</Text>
          <div className="flex gap-2">
            <Button variant="primary" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </Button>
            <Button
              variant="secondary"
              onClick={async () => {
                await signOut({ redirectUrl: "/" });
              }}
            >
              Sign out
            </Button>
          </div>
        </div>
      </CenteredNotice>
    );
  }

  return <Chat />;
}

export default function App() {
  return (
    <Toasty>
      <Suspense
        fallback={
          <div className="flex items-center justify-center h-screen text-kumo-inactive">
            Loading...
          </div>
        }
      >
        <AuthGate />
      </Suspense>
    </Toasty>
  );
}
