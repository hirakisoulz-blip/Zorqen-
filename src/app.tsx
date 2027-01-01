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
import { isToolUIPart, type UIMessage } from "ai";
import type { ChatAgent, ConversationAgent } from "./server";
import { formatLocalDateTimeWithOffset } from "./automations";
import { ActivityCard, ApprovalCard } from "./chat-parts";
import { cleanAnswer, failureMessage, isVisibleChatPart } from "./presentation";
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
  ChatCircleDotsIcon,
  CircleIcon,
  MoonIcon,
  SunIcon,
  PlusIcon,
  XIcon,
  PaperclipIcon,
  ImageIcon,
  SignOutIcon,
  AppWindowIcon,
  LightningIcon,
  ClockCounterClockwiseIcon,
  GearIcon,
  ArrowLeftIcon,
  ListIcon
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

interface ConversationItem {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

interface AutomationItem {
  id: string;
  description: string;
  type: string;
  time: number;
  cron?: string;
  intervalSeconds?: number;
}

interface AutomationRun {
  id: string;
  schedule_id: string;
  description: string;
  status: "triggered" | "failed";
  executed_at: number;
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

function AutomationsPanel({
  onOpenChat,
  onLoad,
  onCancel
}: {
  onOpenChat: () => void;
  onLoad: () => Promise<AutomationItem[]>;
  onCancel: (id: string) => Promise<boolean>;
}) {
  const [items, setItems] = useState<AutomationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setItems(await onLoad());
      setError("");
    } catch {
      setError("Automations could not be loaded. Please try again.");
    } finally {
      setLoading(false);
    }
  }, [onLoad]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const cancel = async (id: string) => {
    setBusyId(id);
    try {
      const cancelled = await onCancel(id);
      if (!cancelled) {
        setError(
          "This automation could not be cancelled. Refresh and try again."
        );
        return;
      }
      await refresh();
    } catch {
      setError("This automation could not be cancelled. Please try again.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-3xl mx-auto px-5 py-6 space-y-5">
        <SectionHeader
          title="Automations"
          description="Manage your scheduled reminders."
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
        {error && (
          <Text size="sm" variant="secondary">
            {error}
          </Text>
        )}
        {loading ? (
          <Text size="sm" variant="secondary">
            Loading automations…
          </Text>
        ) : items.length === 0 ? (
          <EmptyCard
            icon={<LightningIcon size={30} />}
            title="No scheduled reminders"
          >
            <div className="space-y-3">
              <Text size="sm" variant="secondary">
                Ask Zorqen in chat to remind you at a specific time or on a
                recurring schedule. Your scheduled reminders will appear here.
              </Text>
              <Button variant="outline" size="sm" onClick={onOpenChat}>
                Create a reminder
              </Button>
            </div>
          </EmptyCard>
        ) : (
          <div className="space-y-3">
            {items.map((item) => (
              <Surface
                key={item.id}
                className="rounded-xl ring ring-kumo-line p-4 flex flex-col gap-3"
              >
                <div className="min-w-0 space-y-1">
                  <Text size="sm" bold>
                    {item.description}
                  </Text>
                  <Text size="xs" variant="secondary">
                    Next run: {new Date(item.time * 1000).toLocaleString()}
                  </Text>
                  <Text size="xs" variant="secondary">
                    {item.type === "cron" && item.cron
                      ? `Recurring · ${item.cron}`
                      : item.type === "interval" && item.intervalSeconds
                        ? `Repeats every ${item.intervalSeconds} seconds`
                        : "One-time reminder"}
                  </Text>
                </div>
                <div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busyId !== null}
                    onClick={() => void cancel(item.id)}
                  >
                    {busyId === item.id ? "Cancelling…" : "Cancel reminder"}
                  </Button>
                </div>
              </Surface>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function HistoryPanel({ onLoad }: { onLoad: () => Promise<AutomationRun[]> }) {
  const [items, setItems] = useState<AutomationRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setItems(await onLoad());
      setError("");
    } catch {
      setError("History could not be loaded. Please try again.");
    } finally {
      setLoading(false);
    }
  }, [onLoad]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-3xl mx-auto px-5 py-6 space-y-5">
        <SectionHeader
          title="History"
          description="Your recent scheduled reminder activity."
        />
        {error && (
          <Text size="sm" variant="secondary">
            {error}
          </Text>
        )}
        {loading ? (
          <Text size="sm" variant="secondary">
            Loading history…
          </Text>
        ) : items.length === 0 ? (
          <EmptyCard
            icon={<ClockCounterClockwiseIcon size={30} />}
            title="No reminder activity yet"
          >
            <Text size="sm" variant="secondary">
              When a scheduled reminder is triggered, its record will appear
              here.
            </Text>
          </EmptyCard>
        ) : (
          <div className="space-y-3">
            {items.map((item) => (
              <Surface
                key={item.id}
                className="rounded-xl ring ring-kumo-line p-4 space-y-2"
              >
                <Text size="sm" bold>
                  {item.description}
                </Text>
                <div className="flex items-center justify-between gap-3">
                  <Text size="xs" variant="secondary">
                    {new Date(item.executed_at).toLocaleString()}
                  </Text>
                  <Text size="xs" variant="secondary">
                    {item.status === "triggered"
                      ? "Reminder triggered"
                      : "Failed"}
                  </Text>
                </div>
              </Surface>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Settings ───────────────────────────────────────────────────────────

function SettingsPanel({ onBack }: { onBack: () => void }) {
  const sections = [
    {
      title: "Account",
      description:
        "Your sign-in and profile are managed securely through your account provider.",
      status: "Use the profile menu in the header to manage your account."
    },
    {
      title: "Security",
      description: "Account sign-in and security settings.",
      status: "Security controls are managed by your sign-in provider."
    },
    {
      title: "Execution permissions",
      description:
        "Control how Zorqen handles actions that affect your connected apps.",
      status:
        "Sensitive write actions remain protected. Permission controls will appear here when available."
    },
    {
      title: "Notifications",
      description: "Automation updates and important account notices.",
      status: "Notification preferences are not available yet."
    },
    {
      title: "Usage & credits",
      description:
        "Keep track of AI messages, execution credits, connected apps and automations.",
      status: "Usage tracking is not available yet."
    },
    {
      title: "Pricing & plans",
      description: "Choose the plan that fits your needs. All prices are monthly.",
      status: "Plans are displayed for information only. Payments and plan activation will be available later."
    },
    {
      title: "Help & support",
      description: "Find help or report a problem with Zorqen.",
      status: "Support options are coming soon."
    }
  ];

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-3xl mx-auto px-5 py-6 space-y-5">
        <div className="flex items-center gap-3">
          <Button
            variant="secondary"
            shape="square"
            aria-label="Back to Zorqen"
            icon={<ArrowLeftIcon size={16} />}
            onClick={onBack}
          />
          <div className="min-w-0">
            <Text variant="heading3" as="h2">
              Settings
            </Text>
            <Text size="sm" variant="secondary">
              Manage your Zorqen account and preferences.
            </Text>
          </div>
        </div>
        <div className="grid gap-3">
          {sections.map((section) =>
            section.title === "Pricing & plans" ? (
              <Surface
                key={section.title}
                className="rounded-xl ring ring-kumo-line p-4 flex flex-col gap-4"
              >
                <div className="space-y-1">
                  <Text size="sm" bold as="h3">
                    {section.title}
                  </Text>
                  <Text size="sm" variant="secondary">
                    {section.description}
                  </Text>
                  <Text size="xs" variant="secondary">
                    {section.status}
                  </Text>
                </div>
                <div className="space-y-3">
                  {[
                    {
                      name: "Free",
                      price: "$0",
                      description: "For getting started.",
                      features: [
                        "100 AI messages",
                        "50 execution credits",
                        "2 connected apps",
                        "2 active automations",
                        "Basic AI access",
                        "Chat and app execution",
                        "7-day history",
                        "Basic usage dashboard",
                        "Community support"
                      ]
                    },
                    {
                      name: "Starter",
                      price: "$5",
                      description: "For everyday productivity.",
                      features: [
                        "1,000 AI messages",
                        "500 execution credits",
                        "5 connected apps",
                        "10 active automations",
                        "Standard AI access",
                        "Scheduled automations",
                        "30-day history",
                        "Usage and credits dashboard",
                        "Email support"
                      ]
                    },
                    {
                      name: "Pro",
                      price: "$12",
                      description: "For serious productivity.",
                      popular: true,
                      features: [
                        "3,000 AI messages",
                        "2,000 execution credits",
                        "15 connected apps",
                        "30 active automations",
                        "Advanced AI access",
                        "Scheduled and supported event-triggered automations",
                        "90-day history",
                        "Priority execution queue",
                        "Advanced analytics",
                        "Priority email support"
                      ]
                    },
                    {
                      name: "Business",
                      price: "$29",
                      description: "For teams and growing businesses.",
                      features: [
                        "10,000 AI messages",
                        "6,000 execution credits",
                        "30 connected apps",
                        "100 active automations",
                        "Advanced AI access",
                        "Supported event-triggered workflows",
                        "365-day history",
                        "Higher execution priority",
                        "Advanced analytics",
                        "Team workspace",
                        "Team usage management",
                        "Priority support"
                      ]
                    }
                  ].map((plan) => (
                    <div
                      key={plan.name}
                      className={`rounded-xl border p-4 space-y-3 ${plan.popular ? "border-kumo-success bg-kumo-panel" : "border-kumo-line"}`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1">
                          <Text size="sm" bold as="h4">
                            {plan.name}
                          </Text>
                          <div className="flex items-baseline gap-1">
                            <Text variant="heading2" as="p">
                              {plan.price}
                            </Text>
                            <Text size="xs" variant="secondary">
                              / month
                            </Text>
                          </div>
                          <Text size="sm" variant="secondary">
                            {plan.description}
                          </Text>
                        </div>
                        {plan.popular && (
                          <span className="shrink-0 rounded-full bg-kumo-success/10 px-2.5 py-1 text-xs font-medium text-kumo-success">
                            Most popular
                          </span>
                        )}
                      </div>
                      <ul className="space-y-2">
                        {plan.features.map((feature) => (
                          <li
                            key={feature}
                            className="flex items-start gap-2 text-sm text-kumo-default"
                          >
                            <span className="text-kumo-success" aria-hidden="true">
                              ✓
                            </span>
                            <span>{feature}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
                <Text size="xs" variant="secondary">
                  Monthly renewal. AI messages and execution credits are separate and reset each month. Failed Zorqen actions do not consume credits. Usage is limited by each plan; no unlimited usage. Payments, subscriptions and plan activation are not available yet.
                </Text>
              </Surface>
            ) : (
              <Surface
                key={section.title}
                className="rounded-xl ring ring-kumo-line p-4 flex flex-col gap-2"
              >
                <Text size="sm" bold as="h3">
                  {section.title}
                </Text>
                <Text size="sm" variant="secondary">
                  {section.description}
                </Text>
                <Text size="xs" variant="secondary">
                  {section.status}
                </Text>
              </Surface>
            )
          )}
        </div>
      </div>
    </div>
  );
}

// ── Main chat ─────────────────────────────────────────────────────────

function Chat() {
  const [connected, setConnected] = useState(false);
  const [accountConnected, setAccountConnected] = useState(false);
  const [conversations, setConversations] = useState<ConversationItem[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<
    string | null
  >(null);
  const [conversationsReady, setConversationsReady] = useState(false);
  const [showConversations, setShowConversations] = useState(false);
  const [input, setInput] = useState("");
  const [showSettings, setShowSettings] = useState(false);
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

  // This account-level connection owns the conversation directory and shared
  // automations.
  const agent = useAgent<ChatAgent>({
    agent: "ChatAgent",
    basePath: "chat",
    onOpen: useCallback(() => setAccountConnected(true), []),
    onClose: useCallback(() => setAccountConnected(false), []),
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
              title: "Scheduled reminder triggered",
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

  // Each selected conversation has its own AIChatAgent transcript.
  const conversationAgent = useAgent<ConversationAgent>({
    agent: "ConversationAgent",
    basePath: `chat/${activeConversationId ?? "pending"}`,
    onOpen: useCallback(() => setConnected(true), []),
    onClose: useCallback(() => setConnected(false), [])
  });

  const { messages, sendMessage, addToolApprovalResponse, stop, status } =
    useAgentChat({
      agent: conversationAgent,
      experimental_throttle: 100,
      onToolCall: async ({ toolCall, addToolOutput }) => {
        if (toolCall.toolName === "getUserTimezone") {
          const now = new Date();
          const utcOffsetMinutes = -now.getTimezoneOffset();
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: {
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              localTime: now.toLocaleTimeString(),
              localDateTime: formatLocalDateTimeWithOffset(
                now,
                utcOffsetMinutes
              ),
              utcOffsetMinutes
            }
          });
        }
      }
    });

  const refreshConversations = useCallback(async () => {
    if (!accountConnected) return;
    try {
      const result = await agent.call("ensureConversations", []);
      if (!Array.isArray(result)) throw new Error("Invalid conversation list");
      const items = result as ConversationItem[];
      setConversations(items);
      setActiveConversationId((current) =>
        current && items.some((item) => item.id === current)
          ? current
          : (items[0]?.id ?? null)
      );
      setConversationsReady(true);
    } catch {
      setConversationsReady(false);
    }
  }, [accountConnected, agent]);

  useEffect(() => {
    void refreshConversations();
  }, [refreshConversations]);

  const loadAutomations = useCallback(async (): Promise<AutomationItem[]> => {
    const result = await agent.call("listAutomations", []);
    return Array.isArray(result) ? (result as AutomationItem[]) : [];
  }, [agent]);

  const cancelAutomation = useCallback(
    async (id: string): Promise<boolean> => {
      return (await agent.call("cancelAutomation", [id])) === true;
    },
    [agent]
  );

  const loadAutomationHistory = useCallback(async (): Promise<
    AutomationRun[]
  > => {
    const result = await agent.call("listAutomationHistory", []);
    return Array.isArray(result) ? (result as AutomationRun[]) : [];
  }, [agent]);

  const isStreaming = status === "streaming" || status === "submitted";

  const startNewChat = useCallback(async () => {
    if (isStreaming || !accountConnected) return;
    try {
      const created = (await agent.call("createConversation", [
        "New chat"
      ])) as ConversationItem;
      setConversations((current) => [
        created,
        ...current.filter((item) => item.id !== created.id)
      ]);
      setActiveConversationId(created.id);
      setShowConversations(false);
      setInput("");
      for (const attachment of attachments) {
        URL.revokeObjectURL(attachment.preview);
      }
      setAttachments([]);
    } catch {
      toasts.add({
        title: "Could not start a new chat",
        description: "Please try again.",
        timeout: 5000
      });
    }
  }, [accountConnected, agent, attachments, isStreaming, toasts]);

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
    if (text && activeConversationId) {
      void agent
        .call("setConversationTitleFromMessage", [activeConversationId, text])
        .then(() => refreshConversations())
        .catch(() => undefined);
    }
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  }, [
    input,
    attachments,
    isStreaming,
    sendMessage,
    activeConversationId,
    agent,
    refreshConversations
  ]);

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
            <h1 className="flex items-center" aria-label="Zorqen">
              <img
                src="/zorqen-symbol.png"
                alt="Zorqen logo"
                width={40}
                height={40}
                className="h-10 w-10 rounded-md bg-black object-contain"
              />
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
              aria-label="Saved chats"
              icon={<ListIcon size={16} />}
              disabled={!conversationsReady}
              onClick={() => setShowConversations((visible) => !visible)}
            />
            <Button
              variant="secondary"
              shape="square"
              aria-label="New chat"
              icon={<PlusIcon size={16} />}
              disabled={isStreaming || !accountConnected}
              onClick={() => void startNewChat()}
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
            <Button
              variant="secondary"
              shape="square"
              aria-label="Settings"
              icon={<GearIcon size={16} />}
              onClick={() => setShowSettings(true)}
            />
          </div>
        </div>
        <TopNavigation active={activeTab} onChange={setActiveTab} />
      </header>

      <main className="flex-1 min-h-0">
        {showSettings ? (
          <SettingsPanel onBack={() => setShowSettings(false)} />
        ) : (
          <>
            <section
              className={
                activeTab === "chat" ? "flex h-full flex-col" : "hidden"
              }
            >
              {showConversations && (
                <div className="border-b border-kumo-line bg-kumo-base">
                  <div className="max-w-3xl mx-auto px-5 py-3 space-y-2">
                    <div className="flex items-center justify-between gap-3">
                      <Text size="sm" bold>
                        Saved chats
                      </Text>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setShowConversations(false)}
                      >
                        Close
                      </Button>
                    </div>
                    {conversations.length === 0 ? (
                      <Text size="sm" variant="secondary">
                        Your conversations will appear here.
                      </Text>
                    ) : (
                      <div className="max-h-48 overflow-y-auto space-y-1">
                        {conversations.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            disabled={isStreaming}
                            onClick={() => {
                              setActiveConversationId(item.id);
                              setShowConversations(false);
                              setInput("");
                              setAttachments((current) => {
                                current.forEach((attachment) =>
                                  URL.revokeObjectURL(attachment.preview)
                                );
                                return [];
                              });
                            }}
                            className={[
                              "w-full rounded-lg px-3 py-2 text-left text-sm transition-colors",
                              activeConversationId === item.id
                                ? "bg-kumo-control text-kumo-default"
                                : "text-kumo-subtle hover:bg-kumo-control"
                            ].join(" ")}
                          >
                            <span className="block truncate">{item.title}</span>
                            <span className="block text-xs text-kumo-subtle">
                              {new Date(item.updatedAt).toLocaleDateString()}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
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
                              disabled={!connected || isStreaming}
                              onClick={() => {
                                sendMessage({
                                  role: "user",
                                  parts: [{ type: "text", text: prompt }]
                                });
                                if (activeConversationId) {
                                  void agent
                                    .call("setConversationTitleFromMessage", [
                                      activeConversationId,
                                      prompt
                                    ])
                                    .then(() => refreshConversations())
                                    .catch(() => undefined);
                                }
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
                      message.role === "assistant" &&
                      index === messages.length - 1;
                    // A failed app action is authoritative for this turn.
                    // Suppress any model-written success claim that follows it.
                    const hasFailedAppAction = message.parts.some(
                      (part) =>
                        isToolUIPart(part) &&
                        (part.state === "output-error" ||
                          failureMessage(
                            (part as { output?: unknown }).output
                          ) !== null)
                    );

                    return (
                      <div key={message.id} className="space-y-2">
                        {/* One quiet status for the turn; internal steps stay hidden */}
                        {!isUser ? (
                          <ActivityCard
                            message={message}
                            streaming={isLastAssistant && isStreaming}
                          />
                        ) : null}

                        {/* Render parts in chronological (array) order. Model
                            planning is kept for the model and never shown. */}
                        {message.parts.map((part, i) => {
                          const key = `${message.id}-${i}`;

                          if (!isVisibleChatPart(part.type)) return null;

                          if (isToolUIPart(part)) {
                            if (part.state === "approval-requested") {
                              return (
                                <ApprovalCard
                                  key={key}
                                  part={part}
                                  addToolApprovalResponse={
                                    addToolApprovalResponse
                                  }
                                />
                              );
                            }
                            return null;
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
                            if (!isUser && hasFailedAppAction) return null;
                            const answer = isUser
                              ? part.text
                              : cleanAnswer(part.text);
                            if (!answer) return null;

                            if (isUser) {
                              return (
                                <div key={key} className="flex justify-end">
                                  <div className="max-w-[85%] px-4 py-2.5 rounded-2xl rounded-br-md bg-kumo-contrast text-kumo-inverse leading-relaxed">
                                    {answer}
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
                                    {answer}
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
                          (!input.trim() && attachments.length === 0) ||
                          !connected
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
              <AutomationsPanel
                onOpenChat={() => setActiveTab("chat")}
                onLoad={loadAutomations}
                onCancel={cancelAutomation}
              />
            )}
            {activeTab === "history" && (
              <HistoryPanel onLoad={loadAutomationHistory} />
            )}
          </>
        )}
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
          <h1 className="flex items-center" aria-label="Zorqen">
            <img
              src="/zorqen-symbol.png"
              alt="Zorqen logo"
              width={40}
              height={40}
              className="h-10 w-10 rounded-md bg-black object-contain"
            />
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
