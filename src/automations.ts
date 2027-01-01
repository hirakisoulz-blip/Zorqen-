export interface AutomationView {
  id: string;
  description: string;
  type: string;
  time: number;
  cron?: string;
  intervalSeconds?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Expose only the fields the Automations UI needs.
 * The scheduler payload is untrusted and must never be returned wholesale.
 */
export function toAutomationView(schedule: unknown): AutomationView | null {
  if (!isRecord(schedule)) return null;
  if (schedule.callback !== "executeTask") return null;
  if (typeof schedule.id !== "string" || schedule.id.length === 0) return null;
  if (typeof schedule.type !== "string" || typeof schedule.time !== "number") {
    return null;
  }
  if (!Number.isFinite(schedule.time)) return null;

  const result: AutomationView = {
    id: schedule.id,
    description:
      typeof schedule.payload === "string"
        ? schedule.payload.slice(0, 500)
        : "Scheduled reminder",
    type: schedule.type,
    time: schedule.time
  };

  if (typeof schedule.cron === "string") result.cron = schedule.cron;
  if (
    typeof schedule.intervalSeconds === "number" &&
    Number.isFinite(schedule.intervalSeconds)
  ) {
    result.intervalSeconds = schedule.intervalSeconds;
  }

  return result;
}

/**
 * Parse a future local date/time only when its ISO string includes an explicit
 * timezone. This prevents silently treating a user's local time as UTC.
 */
export function parseFutureScheduleDate(
  value: unknown,
  now = Date.now()
): Date | null {
  if (typeof value !== "string") return null;
  if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;

  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= now) return null;
  return date;
}

/** Format browser-local wall time with its explicit UTC offset for scheduling. */
export function formatLocalDateTimeWithOffset(
  date: Date,
  offsetMinutes: number
): string | null {
  if (!Number.isFinite(date.getTime())) return null;
  if (!Number.isInteger(offsetMinutes) || Math.abs(offsetMinutes) > 14 * 60) {
    return null;
  }

  const pad = (value: number) => String(value).padStart(2, "0");
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absoluteOffset = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(absoluteOffset / 60))}:${pad(absoluteOffset % 60)}`;

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${offset}`;
}
