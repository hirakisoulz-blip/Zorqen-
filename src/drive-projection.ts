// Server-side Google Drive metadata projection (Stage 3G).
//
// Only file discovery and metadata reads are enabled in this stage. Provider
// responses can contain owner addresses, sharing details, links and other
// private fields. This projector copies a small allowlist and never forwards
// the raw response to the model.

import { clipText, plainText } from "./result-projection";

type RecordValue = Record<string, unknown>;

const MAX_FILES = 20;
const MAX_ID = 240;
const MAX_NAME = 160;
const MAX_MIME = 120;
const MAX_DATE = 40;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const URL = /https?:\/\/[^\s"'<>]+/gi;
const WRAPPERS = [
  "data",
  "result",
  "response",
  "response_data",
  "payload",
  "file_data"
];

function record(value: unknown): RecordValue | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as RecordValue;
}

function text(value: unknown, limit: number): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return clipText(
    plainText(String(value))
      .replace(EMAIL, "[redacted]")
      .replace(URL, "[link]"),
    limit
  );
}

function findRows(data: unknown, keys: string[]): unknown[] {
  let level: unknown[] = [data];
  for (let depth = 0; depth < 5 && level.length > 0; depth++) {
    const next: unknown[] = [];
    for (const node of level) {
      if (Array.isArray(node)) {
        const rows = node.filter((item) => record(item));
        if (rows.length > 0) return rows;
        continue;
      }
      const current = record(node);
      if (!current) continue;
      for (const key of keys) {
        if (Array.isArray(current[key])) {
          return (current[key] as unknown[]).filter((item) => record(item));
        }
      }
      for (const key of [...WRAPPERS, "files", "folders", "items", "results"]) {
        const nested = current[key];
        if (nested !== undefined && nested !== null && !Array.isArray(nested)) {
          next.push(nested);
        }
      }
    }
    level = next;
  }
  return [];
}

function fileSummary(value: unknown): RecordValue {
  const file = record(value) ?? {};
  const mimeType = text(file.mimeType ?? file.mime_type, MAX_MIME);
  const sizeValue = file.size;
  const size =
    typeof sizeValue === "number" &&
    Number.isFinite(sizeValue) &&
    sizeValue >= 0
      ? sizeValue
      : null;
  const modified = text(file.modifiedTime ?? file.modified_time, MAX_DATE);
  return {
    fileId: text(file.id ?? file.fileId ?? file.file_id, MAX_ID),
    name: text(file.name ?? file.title, MAX_NAME),
    mimeType,
    modifiedTime: modified,
    size,
    isFolder: mimeType === "application/vnd.google-apps.folder",
    trashed: file.trashed === true
  };
}

function hasMore(data: unknown, total: number, kept: number): boolean {
  const root = record(data);
  const nested = record(root?.data);
  const page = root ?? nested ?? {};
  return (
    total > kept ||
    Boolean(
      page.nextPageToken ??
        page.next_page_token ??
        page.nextPage ??
        page.hasMore
    )
  );
}

function findOneFile(data: unknown): RecordValue | null {
  let level: unknown[] = [data];
  for (let depth = 0; depth < 5 && level.length > 0; depth++) {
    const next: unknown[] = [];
    for (const node of level) {
      const current = record(node);
      if (!current) continue;
      if (
        (typeof current.id === "string" ||
          typeof current.fileId === "string") &&
        (typeof current.name === "string" ||
          typeof current.mimeType === "string")
      ) {
        return current;
      }
      for (const key of ["file", "metadata", ...WRAPPERS]) {
        const nested = current[key];
        if (nested !== undefined && nested !== null) next.push(nested);
      }
    }
    level = next;
  }
  return null;
}

/** Project one Google Drive result. Unknown shapes never pass through raw. */
export function projectGoogleDriveResult(
  toolSlug: string,
  data: unknown
): unknown {
  try {
    if (toolSlug === "GOOGLEDRIVE_FIND_FILE") {
      const rows = findRows(data, [
        "files",
        "items",
        "results",
        "file_list",
        "fileList"
      ]);
      const kept = rows.slice(0, MAX_FILES);
      return {
        files: kept.map(fileSummary),
        count: kept.length,
        hasMore: hasMore(data, rows.length, kept.length)
      };
    }

    if (toolSlug === "GOOGLEDRIVE_FIND_FOLDER") {
      const rows = findRows(data, [
        "folders",
        "items",
        "results",
        "file_list",
        "fileList"
      ]);
      const kept = rows.slice(0, MAX_FILES);
      return {
        folders: kept.map(fileSummary),
        count: kept.length,
        hasMore: hasMore(data, rows.length, kept.length)
      };
    }

    if (toolSlug === "GOOGLEDRIVE_GET_FILE_METADATA") {
      const file = findOneFile(data);
      return { file: file ? fileSummary(file) : null };
    }

    return { note: "This result was not shown in a safe form." };
  } catch {
    return { note: "This result could not be read in a safe form." };
  }
}
