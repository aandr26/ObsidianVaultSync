import {
  ConflictStrategy,
  LocalFileInfo,
  RemoteFileInfo,
  SyncAction,
  SyncBaselineEntry
} from "./types";

export type SyncMode = "two-way" | "force-push" | "force-pull";

const ALWAYS_IGNORED_SUFFIXES = [
  "/plugins/obsidian-gdrive-sync/data.json",
  "/workspace.json",
  "/workspace-mobile.json"
];

/**
 * Converts a simple glob pattern (*, **, ?) into a RegExp.
 */
function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  let regexStr = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 3;
          continue;
        }
        regexStr += ".*";
        i += 2;
        continue;
      }
      regexStr += "[^/]*";
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      regexStr += "\\" + ch;
    } else {
      regexStr += ch;
    }
    i++;
  }
  regexStr += "$";
  return new RegExp(regexStr, "i");
}

export function shouldIgnorePath(
  relPath: string,
  configDir: string,
  syncDotObsidian: boolean,
  ignorePatterns: string[]
): boolean {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const cleanConfigDir = configDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

  for (const suffix of ALWAYS_IGNORED_SUFFIXES) {
    if (clean === `${cleanConfigDir}${suffix}`) {
      return true;
    }
  }

  if (!syncDotObsidian && (clean === cleanConfigDir || clean.startsWith(`${cleanConfigDir}/`))) {
    return true;
  }

  const basename = clean.split("/").pop() ?? clean;

  for (const rawPattern of ignorePatterns) {
    const pattern = rawPattern.trim();
    if (!pattern || pattern.startsWith("#")) continue;

    if (pattern.endsWith("/")) {
      const dirPrefix = pattern.replace(/^\/+/, "");
      if (clean.startsWith(dirPrefix)) return true;
      continue;
    }

    const re = globToRegExp(pattern);
    if (re.test(clean)) return true;
    if (!pattern.includes("/") && re.test(basename)) return true;
  }

  return false;
}

export function makeConflictPath(relPath: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

  const lastSlash = relPath.lastIndexOf("/");
  const dir = lastSlash >= 0 ? relPath.slice(0, lastSlash + 1) : "";
  const fileName = lastSlash >= 0 ? relPath.slice(lastSlash + 1) : relPath;
  const lastDot = fileName.lastIndexOf(".");

  if (lastDot > 0) {
    const base = fileName.slice(0, lastDot);
    const ext = fileName.slice(lastDot);
    return `${dir}${base}.conflict-${stamp}${ext}`;
  }
  return `${dir}${fileName}.conflict-${stamp}`;
}

/**
 * Pure 3-way sync planner. Computes deterministic actions from
 * (localFiles, remoteFiles, baseline, conflictStrategy, mode).
 */
export function planSyncActions(
  localFiles: Map<string, LocalFileInfo>,
  remoteFiles: Map<string, RemoteFileInfo>,
  baseline: Record<string, SyncBaselineEntry>,
  conflictStrategy: ConflictStrategy,
  mode: SyncMode = "two-way"
): SyncAction[] {
  const allPaths = new Set<string>([
    ...localFiles.keys(),
    ...remoteFiles.keys(),
    ...Object.keys(baseline)
  ]);

  const sortedPaths = Array.from(allPaths).sort();
  const actions: SyncAction[] = [];

  for (const path of sortedPaths) {
    const local = localFiles.get(path);
    const remote = remoteFiles.get(path);
    const base = baseline[path];

    if (mode === "force-push") {
      if (local && !remote) {
        actions.push({ type: "upload-new", path, reason: "Force push: new local file", local });
      } else if (local && remote) {
        if (local.md5 === remote.md5Checksum) {
          actions.push({ type: "noop", path, reason: "Already identical", local, remote, baseline: base });
        } else {
          actions.push({
            type: "upload-update",
            path,
            reason: "Force push: overwriting remote with local",
            local,
            remote,
            baseline: base
          });
        }
      }
      continue;
    }

    if (mode === "force-pull") {
      if (remote && !local) {
        actions.push({ type: "download-new", path, reason: "Force pull: new remote file", remote });
      } else if (remote && local) {
        if (local.md5 === remote.md5Checksum) {
          actions.push({ type: "noop", path, reason: "Already identical", local, remote, baseline: base });
        } else {
          actions.push({
            type: "download-update",
            path,
            reason: "Force pull: overwriting local with remote",
            local,
            remote,
            baseline: base
          });
        }
      }
      continue;
    }

    // Two-way 3-way merge
    if (local && !remote) {
      if (!base) {
        actions.push({ type: "upload-new", path, reason: "New local file", local });
      } else if (local.md5 === base.localMd5) {
        actions.push({
          type: "delete-local",
          path,
          reason: "Deleted remotely (local unchanged)",
          local,
          baseline: base
        });
      } else {
        actions.push({
          type: "upload-new",
          path,
          reason: "Modified locally after remote deletion (preserving edits)",
          local,
          baseline: base
        });
      }
      continue;
    }

    if (!local && remote) {
      if (!base) {
        actions.push({ type: "download-new", path, reason: "New remote file", remote });
      } else if (remote.md5Checksum === base.remoteMd5) {
        actions.push({
          type: "delete-remote",
          path,
          reason: "Deleted locally (remote unchanged)",
          remote,
          baseline: base
        });
      } else {
        actions.push({
          type: "download-new",
          path,
          reason: "Modified remotely after local deletion (preserving edits)",
          remote,
          baseline: base
        });
      }
      continue;
    }

    if (!local && !remote) {
      actions.push({ type: "noop", path, reason: "Deleted on both sides", baseline: base });
      continue;
    }

    // Both local and remote exist
    if (local!.md5 === remote!.md5Checksum) {
      actions.push({ type: "noop", path, reason: "In sync", local, remote, baseline: base });
      continue;
    }

    if (base) {
      const localChanged = local!.md5 !== base.localMd5;
      const remoteChanged = remote!.md5Checksum !== base.remoteMd5;

      if (localChanged && !remoteChanged) {
        actions.push({
          type: "upload-update",
          path,
          reason: "Modified locally",
          local,
          remote,
          baseline: base
        });
        continue;
      }

      if (!localChanged && remoteChanged) {
        actions.push({
          type: "download-update",
          path,
          reason: "Modified remotely",
          local,
          remote,
          baseline: base
        });
        continue;
      }
    }

    switch (conflictStrategy) {
      case "local-wins":
        actions.push({
          type: "upload-update",
          path,
          reason: "Conflict resolved: local wins",
          local,
          remote,
          baseline: base
        });
        break;
      case "remote-wins":
        actions.push({
          type: "download-update",
          path,
          reason: "Conflict resolved: remote wins",
          local,
          remote,
          baseline: base
        });
        break;
      case "newer-wins":
        if (local!.mtime >= remote!.modifiedTimeMs) {
          actions.push({
            type: "upload-update",
            path,
            reason: "Conflict resolved: local is newer",
            local,
            remote,
            baseline: base
          });
        } else {
          actions.push({
            type: "download-update",
            path,
            reason: "Conflict resolved: remote is newer",
            local,
            remote,
            baseline: base
          });
        }
        break;
      case "keep-both":
      default:
        actions.push({
          type: "conflict-keep-both",
          path,
          reason: "Conflict: modified on both local and remote (keeping both copies)",
          local,
          remote,
          baseline: base
        });
        break;
    }
  }

  return actions;
}
