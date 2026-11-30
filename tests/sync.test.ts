import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { md5Hex } from "../src/md5";
import { makeConflictPath, planSyncActions, shouldIgnorePath } from "../src/syncPlanner";
import { LocalFileInfo, RemoteFileInfo, SyncBaselineEntry } from "../src/types";

function enc(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

describe("md5Hex", () => {
  it("matches RFC 1321 test vectors", () => {
    assert.equal(md5Hex(enc("")), "d41d8cd98f00b204e9800998ecf8427e");
    assert.equal(md5Hex(enc("a")), "0cc175b9c0f1b6a831c399e269772661");
    assert.equal(md5Hex(enc("abc")), "900150983cd24fb0d6963f7d28e17f72");
    assert.equal(
      md5Hex(enc("The quick brown fox jumps over the lazy dog")),
      "9e107d9d372bb6826bd81d3542a419d6"
    );
  });
});

describe("shouldIgnorePath", () => {
  const defaults = [".trash/**", ".git/**", ".DS_Store", "*.tmp"];

  it("always excludes plugin data.json and workspace files even when syncDotObsidian is true", () => {
    assert.equal(
      shouldIgnorePath(".obsidian/plugins/obsidian-gdrive-sync/data.json", ".obsidian", true, defaults),
      true
    );
    assert.equal(shouldIgnorePath(".obsidian/workspace.json", ".obsidian", true, defaults), true);
    assert.equal(shouldIgnorePath(".obsidian/workspace-mobile.json", ".obsidian", true, defaults), true);
    assert.equal(shouldIgnorePath(".obsidian/appearance.json", ".obsidian", true, defaults), false);
  });

  it("excludes .obsidian when syncDotObsidian is false", () => {
    assert.equal(shouldIgnorePath(".obsidian/appearance.json", ".obsidian", false, defaults), true);
  });

  it("matches glob patterns", () => {
    assert.equal(shouldIgnorePath(".trash/old.md", ".obsidian", false, defaults), true);
    assert.equal(shouldIgnorePath("notes/.DS_Store", ".obsidian", false, defaults), true);
    assert.equal(shouldIgnorePath("notes/draft.tmp", ".obsidian", false, defaults), true);
    assert.equal(shouldIgnorePath("notes/daily.md", ".obsidian", false, defaults), false);
  });
});

describe("makeConflictPath", () => {
  it("inserts conflict timestamp before extension", () => {
    const dt = new Date(2026, 10, 30, 8, 5, 9);
    assert.equal(makeConflictPath("Folder/Note.md", dt), "Folder/Note.conflict-20261130-080509.md");
    assert.equal(makeConflictPath("README", dt), "README.conflict-20261130-080509");
  });
});

describe("planSyncActions", () => {
  const mkLocal = (path: string, md5: string, mtime = 1000): LocalFileInfo => ({
    path,
    md5,
    mtime,
    size: 10
  });

  const mkRemote = (path: string, md5Checksum: string, modifiedTimeMs = 1000): RemoteFileInfo => ({
    id: `id-${path}`,
    name: path.split("/").pop()!,
    path,
    mimeType: "text/markdown",
    md5Checksum,
    modifiedTime: new Date(modifiedTimeMs).toISOString(),
    modifiedTimeMs,
    size: 10,
    parentId: "root"
  });

  it("handles new local, new remote, and unchanged files", () => {
    const local = new Map([
      ["local-only.md", mkLocal("local-only.md", "aaa")],
      ["same.md", mkLocal("same.md", "bbb")]
    ]);
    const remote = new Map([
      ["remote-only.md", mkRemote("remote-only.md", "ccc")],
      ["same.md", mkRemote("same.md", "bbb")]
    ]);
    const actions = planSyncActions(local, remote, {}, "keep-both", "two-way");
    const byPath = new Map(actions.map((a) => [a.path, a.type]));

    assert.equal(byPath.get("local-only.md"), "upload-new");
    assert.equal(byPath.get("remote-only.md"), "download-new");
    assert.equal(byPath.get("same.md"), "noop");
  });

  it("propagates deletions when the other side is unchanged, and preserves edits when modified", () => {
    const baseline: Record<string, SyncBaselineEntry> = {
      "deleted-locally.md": {
        fileId: "id-1",
        localMd5: "v1",
        remoteMd5: "v1",
        localMtime: 100,
        remoteModifiedTime: "2026-01-01T00:00:00.000Z"
      },
      "deleted-locally-edited-remotely.md": {
        fileId: "id-2",
        localMd5: "v1",
        remoteMd5: "v1",
        localMtime: 100,
        remoteModifiedTime: "2026-01-01T00:00:00.000Z"
      },
      "deleted-remotely.md": {
        fileId: "id-3",
        localMd5: "v1",
        remoteMd5: "v1",
        localMtime: 100,
        remoteModifiedTime: "2026-01-01T00:00:00.000Z"
      },
      "deleted-remotely-edited-locally.md": {
        fileId: "id-4",
        localMd5: "v1",
        remoteMd5: "v1",
        localMtime: 100,
        remoteModifiedTime: "2026-01-01T00:00:00.000Z"
      }
    };

    const local = new Map([
      ["deleted-remotely.md", mkLocal("deleted-remotely.md", "v1")],
      ["deleted-remotely-edited-locally.md", mkLocal("deleted-remotely-edited-locally.md", "v2")]
    ]);
    const remote = new Map([
      ["deleted-locally.md", mkRemote("deleted-locally.md", "v1")],
      ["deleted-locally-edited-remotely.md", mkRemote("deleted-locally-edited-remotely.md", "v2")]
    ]);

    const actions = planSyncActions(local, remote, baseline, "keep-both", "two-way");
    const byPath = new Map(actions.map((a) => [a.path, a.type]));

    assert.equal(byPath.get("deleted-locally.md"), "delete-remote");
    assert.equal(byPath.get("deleted-locally-edited-remotely.md"), "download-new");
    assert.equal(byPath.get("deleted-remotely.md"), "delete-local");
    assert.equal(byPath.get("deleted-remotely-edited-locally.md"), "upload-new");
  });

  it("handles conflicts according to configured strategy", () => {
    const baseline: Record<string, SyncBaselineEntry> = {
      "note.md": {
        fileId: "id-note",
        localMd5: "v1",
        remoteMd5: "v1",
        localMtime: 100,
        remoteModifiedTime: "2026-01-01T00:00:00.000Z"
      }
    };
    const local = new Map([["note.md", mkLocal("note.md", "v2-local", 2000)]]);
    const remote = new Map([["note.md", mkRemote("note.md", "v2-remote", 3000)]]);

    assert.equal(planSyncActions(local, remote, baseline, "keep-both")[0].type, "conflict-keep-both");
    assert.equal(planSyncActions(local, remote, baseline, "newer-wins")[0].type, "download-update");
    assert.equal(planSyncActions(local, remote, baseline, "local-wins")[0].type, "upload-update");
    assert.equal(planSyncActions(local, remote, baseline, "remote-wins")[0].type, "download-update");
  });
});
