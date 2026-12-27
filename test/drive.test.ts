import assert from "node:assert/strict";
import { test } from "node:test";
import { projectGoogleDriveResult } from "../src/drive-projection.ts";
import { progressMessage } from "../src/presentation.ts";
import {
  classifyTool,
  executableToolSlugs,
  isExecutableTool,
  isReadActionAnywhere,
  projectToolResult
} from "../src/tool-policy.ts";

const READS = [
  "GOOGLEDRIVE_FIND_FILE",
  "GOOGLEDRIVE_FIND_FOLDER",
  "GOOGLEDRIVE_GET_FILE_METADATA"
];

test("Google Drive enables only the exact metadata read actions", () => {
  assert.deepEqual(executableToolSlugs("googledrive").sort(), [...READS].sort());
  for (const slug of READS) {
    assert.equal(classifyTool("googledrive", slug), "read", slug);
    assert.equal(isExecutableTool("googledrive", slug), true, slug);
    assert.equal(isReadActionAnywhere(slug), true, slug);
  }
});

test("Google Drive writes and destructive actions remain blocked", () => {
  const forbidden = [
    "GOOGLEDRIVE_CREATE_FILE",
    "GOOGLEDRIVE_CREATE_FOLDER",
    "GOOGLEDRIVE_UPLOAD_FILE",
    "GOOGLEDRIVE_UPLOAD_FROM_URL",
    "GOOGLEDRIVE_UPLOAD_UPDATE_FILE",
    "GOOGLEDRIVE_EDIT_FILE",
    "GOOGLEDRIVE_MOVE_FILE",
    "GOOGLEDRIVE_UPDATE_FILE_METADATA_PATCH",
    "GOOGLEDRIVE_UPDATE_FILE_PUT",
    "GOOGLEDRIVE_CREATE_PERMISSION",
    "GOOGLEDRIVE_UPDATE_PERMISSION",
    "GOOGLEDRIVE_WRITE_SPREADSHEET_VALUES",
    "GOOGLEDRIVE_TRASH_FILE",
    "GOOGLEDRIVE_DELETE_FILE",
    "GOOGLEDRIVE_EMPTY_TRASH",
    "GOOGLEDRIVE_DELETE_FOLDER_OR_FILE_ACTION",
    "GOOGLEDRIVE_GET_DOCUMENT",
    "GOOGLEDRIVE_GET_SPREADSHEET",
    "GOOGLEDRIVE_DOWNLOAD_FILE",
    "GOOGLEDRIVE_EXPORT_GOOGLE_WORKSPACE_FILE"
  ];
  for (const slug of forbidden) {
    assert.equal(isExecutableTool("googledrive", slug), false, slug);
    assert.equal(isReadActionAnywhere(slug), false, slug);
  }
  assert.equal(classifyTool("googledrive", "GOOGLEDRIVE_UPLOAD_FILE"), "write");
  assert.equal(classifyTool("googledrive", "GOOGLEDRIVE_DELETE_FILE"), "destructive");
  assert.equal(classifyTool("gmail", READS[0]!), null);
});

test("Drive file search projects bounded metadata and drops private fields", () => {
  const result = projectGoogleDriveResult("GOOGLEDRIVE_FIND_FILE", {
    files: [
      {
        id: "file_123",
        name: "Quarterly Plan",
        mimeType: "application/pdf",
        modifiedTime: "2026-12-20T10:00:00.000Z",
        size: "1200",
        webViewLink: "https://drive.google.com/private",
        owners: [{ emailAddress: "owner@example.com" }],
        permissions: [{ emailAddress: "other@example.com" }],
        description: "Private description"
      }
    ],
    nextPageToken: "private-page-token"
  }) as { files: Array<Record<string, unknown>>; hasMore: boolean };
  assert.deepEqual(result.files[0], {
    fileId: "file_123",
    name: "Quarterly Plan",
    mimeType: "application/pdf",
    modifiedTime: "2026-12-20T10:00:00.000Z",
    size: null,
    isFolder: false,
    trashed: false
  });
  assert.equal(result.hasMore, true);
  const json = JSON.stringify(result);
  assert.equal(json.includes("owner@example.com"), false);
  assert.equal(json.includes("drive.google.com"), false);
  assert.equal(json.includes("private-page-token"), false);
  assert.equal(json.includes("Private description"), false);
});

test("Drive folder search and metadata reads support wrapped provider results", () => {
  const folders = projectGoogleDriveResult("GOOGLEDRIVE_FIND_FOLDER", {
    data: { folders: [{ id: "folder_1", name: "Projects", mimeType: "application/vnd.google-apps.folder" }] }
  }) as { folders: Array<Record<string, unknown>> };
  assert.equal(folders.folders[0]?.isFolder, true);

  const file = projectGoogleDriveResult("GOOGLEDRIVE_GET_FILE_METADATA", {
    result: { file: { id: "file_2", name: "Notes", mimeType: "text/plain", owners: [{ emailAddress: "private@example.com" }] } }
  }) as { file: Record<string, unknown> };
  assert.equal(file.file.fileId, "file_2");
  assert.equal(file.file.name, "Notes");
  assert.equal(JSON.stringify(file).includes("@example.com"), false);
});

test("unknown Drive result shapes never pass through raw data", () => {
  assert.deepEqual(
    projectGoogleDriveResult("GOOGLEDRIVE_NOT_APPROVED", { secret: "hidden" }),
    { note: "This result was not shown in a safe form." }
  );
  assert.equal(
    projectToolResult("googledrive", "GOOGLEDRIVE_GET_FILE_METADATA", { id: "x", name: "n" }).projected,
    true
  );
});

test("Google Drive progress uses friendly wording", () => {
  assert.equal(
    progressMessage("runAppTool", "GOOGLEDRIVE_FIND_FILE", "running"),
    "Searching your Google Drive…"
  );
  assert.equal(
    progressMessage("runAppTool", "GOOGLEDRIVE_GET_FILE_METADATA", "done"),
    "Opened file details"
  );
});
