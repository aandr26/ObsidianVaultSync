import { DataAdapter, normalizePath } from "obsidian";
import { GoogleDriveClient } from "./gdrive";
import { md5Hex } from "./md5";
import {
  makeConflictPath,
  planSyncActions,
  shouldIgnorePath,
  SyncMode
} from "./syncPlanner";
import {
  GDriveSyncSettings,
  LocalFileInfo,
  RemoteFileInfo,
  SyncBaselineEntry,
  SyncLogEntry,
  SyncResult
} from "./types";

export { makeConflictPath, planSyncActions, shouldIgnorePath };
export type { SyncMode };

async function ensureLocalParentDir(adapter: DataAdapter, relPath: string): Promise<void> {
  const parts = relPath.split("/");
  if (parts.length <= 1) return;

  let current = "";
  for (let i = 0; i < parts.length - 1; i++) {
    current = current ? `${current}/${parts[i]}` : parts[i];
    const normalized = normalizePath(current);
    if (!(await adapter.exists(normalized))) {
      await adapter.mkdir(normalized);
    }
  }
}

export class SyncEngine {
  private isSyncing = false;

  constructor(
    private adapter: DataAdapter,
    private configDir: string,
    private vaultName: string,
    private drive: GoogleDriveClient,
    private getSettings: () => GDriveSyncSettings,
    private saveSettings: () => Promise<void>,
    private onProgress?: (statusText: string) => void
  ) {}

  get syncing(): boolean {
    return this.isSyncing;
  }

  private async scanLocalFiles(settings: GDriveSyncSettings): Promise<Map<string, LocalFileInfo>> {
    const result = new Map<string, LocalFileInfo>();
    const queue: string[] = [""];

    while (queue.length > 0) {
      const dir = queue.shift()!;
      const listed = await this.adapter.list(dir);

      for (const folder of listed.folders) {
        const cleanFolder = folder.replace(/\\/g, "/").replace(/^\/+/, "");
        if (
          shouldIgnorePath(
            `${cleanFolder}/`,
            this.configDir,
            settings.syncDotObsidian,
            settings.ignorePatterns
          )
        ) {
          continue;
        }
        if (!settings.syncDotObsidian && cleanFolder === this.configDir) {
          continue;
        }
        queue.push(cleanFolder);
      }

      for (const file of listed.files) {
        const cleanFile = file.replace(/\\/g, "/").replace(/^\/+/, "");
        if (
          shouldIgnorePath(
            cleanFile,
            this.configDir,
            settings.syncDotObsidian,
            settings.ignorePatterns
          )
        ) {
          continue;
        }

        const stat = await this.adapter.stat(cleanFile);
        const content = await this.adapter.readBinary(cleanFile);
        const md5 = md5Hex(content);

        result.set(cleanFile, {
          path: cleanFile,
          mtime: stat?.mtime ?? Date.now(),
          size: stat?.size ?? content.byteLength,
          md5
        });
      }
    }

    return result;
  }

  private async ensureRemoteParentFolder(
    relPath: string,
    rootFolderId: string,
    remoteFolders: Map<string, string>
  ): Promise<string> {
    const lastSlash = relPath.lastIndexOf("/");
    if (lastSlash < 0) return rootFolderId;

    const dirPath = relPath.slice(0, lastSlash);
    const existing = remoteFolders.get(dirPath);
    if (existing) return existing;

    const segments = dirPath.split("/");
    let currentPath = "";
    let currentId = rootFolderId;

    for (const seg of segments) {
      currentPath = currentPath ? `${currentPath}/${seg}` : seg;
      const cached = remoteFolders.get(currentPath);
      if (cached) {
        currentId = cached;
      } else {
        currentId = await this.drive.ensureChildFolder(currentId, seg);
        remoteFolders.set(currentPath, currentId);
      }
    }

    return currentId;
  }

  async sync(options: { mode?: SyncMode; dryRun?: boolean } = {}): Promise<SyncResult> {
    if (this.isSyncing) {
      throw new Error("A sync is already in progress.");
    }

    this.isSyncing = true;
    const mode = options.mode ?? "two-way";
    const dryRun = options.dryRun ?? false;
    const startedAt = Date.now();
    const logs: SyncLogEntry[] = [];

    const log = (level: SyncLogEntry["level"], action: string, message: string, path?: string) => {
      logs.push({
        timestamp: new Date().toISOString(),
        level,
        action,
        path,
        message
      });
    };

    const result: SyncResult = {
      startedAt,
      finishedAt: startedAt,
      dryRun,
      uploaded: 0,
      downloaded: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      conflicts: 0,
      skipped: 0,
      errors: 0,
      logs
    };

    try {
      const settings = this.getSettings();
      this.drive.clearFolderCache();

      // 1. Resolve or create remote vault root folder
      this.onProgress?.("Connecting to Google Drive...");
      const folderPath = settings.remoteRootFolder.trim() || `ObsidianSync/${this.vaultName}`;
      let rootFolderId = settings.remoteFolderId;

      if (!rootFolderId || !(await this.drive.verifyFolderExists(rootFolderId))) {
        rootFolderId = await this.drive.ensureFolderPath(folderPath);
        settings.remoteRootFolder = folderPath;
        settings.remoteFolderId = rootFolderId;
        await this.saveSettings();
      }

      log("info", "init", `Using Google Drive folder "${folderPath}" (${rootFolderId})`);

      // 2. Scan local and remote state
      this.onProgress?.("Scanning local vault...");
      const localFiles = await this.scanLocalFiles(settings);

      this.onProgress?.("Listing Google Drive files...");
      const { files: allRemoteFiles, folders: remoteFolders } =
        await this.drive.listAllFilesRecursive(rootFolderId);

      // Filter ignored paths from remote too
      const remoteFiles = new Map<string, RemoteFileInfo>();
      for (const [path, info] of allRemoteFiles.entries()) {
        if (
          !shouldIgnorePath(path, this.configDir, settings.syncDotObsidian, settings.ignorePatterns)
        ) {
          remoteFiles.set(path, info);
        }
      }

      // 3. Plan sync actions
      const actions = planSyncActions(
        localFiles,
        remoteFiles,
        settings.syncState,
        settings.conflictStrategy,
        mode
      );

      const nextBaseline: Record<string, SyncBaselineEntry> = { ...settings.syncState };
      const totalWork = actions.filter((a) => a.type !== "noop").length;
      let completedWork = 0;

      // 4. Execute actions
      for (const action of actions) {
        if (action.type === "noop") {
          if (action.local && action.remote) {
            nextBaseline[action.path] = {
              fileId: action.remote.id,
              localMd5: action.local.md5,
              remoteMd5: action.remote.md5Checksum || action.local.md5,
              localMtime: action.local.mtime,
              remoteModifiedTime: action.remote.modifiedTime
            };
          } else if (!action.local && !action.remote) {
            delete nextBaseline[action.path];
          }
          result.skipped++;
          continue;
        }

        completedWork++;
        this.onProgress?.(`Syncing (${completedWork}/${totalWork}): ${action.path}`);

        if (dryRun) {
          log("info", action.type, `[Dry Run] ${action.reason}`, action.path);
          if (action.type === "upload-new" || action.type === "upload-update") result.uploaded++;
          else if (action.type === "download-new" || action.type === "download-update") result.downloaded++;
          else if (action.type === "delete-local") result.deletedLocal++;
          else if (action.type === "delete-remote") result.deletedRemote++;
          else if (action.type === "conflict-keep-both") result.conflicts++;
          continue;
        }

        try {
          switch (action.type) {
            case "upload-new": {
              const content = await this.adapter.readBinary(action.path);
              const parentId = await this.ensureRemoteParentFolder(
                action.path,
                rootFolderId,
                remoteFolders
              );
              const fileName = action.path.split("/").pop()!;
              const uploaded = await this.drive.uploadNewFile(
                parentId,
                fileName,
                action.path,
                content
              );
              const localMd5 = action.local?.md5 ?? md5Hex(content);
              nextBaseline[action.path] = {
                fileId: uploaded.id,
                localMd5,
                remoteMd5: uploaded.md5Checksum || localMd5,
                localMtime: action.local?.mtime ?? Date.now(),
                remoteModifiedTime: uploaded.modifiedTime
              };
              result.uploaded++;
              log("info", "upload-new", action.reason, action.path);
              break;
            }

            case "upload-update": {
              const content = await this.adapter.readBinary(action.path);
              const remote = action.remote!;
              const updated = await this.drive.updateFileContent(
                remote.id,
                action.path,
                remote.parentId,
                content
              );
              const localMd5 = action.local?.md5 ?? md5Hex(content);
              nextBaseline[action.path] = {
                fileId: updated.id,
                localMd5,
                remoteMd5: updated.md5Checksum || localMd5,
                localMtime: action.local?.mtime ?? Date.now(),
                remoteModifiedTime: updated.modifiedTime
              };
              result.uploaded++;
              log("info", "upload-update", action.reason, action.path);
              break;
            }

            case "download-new":
            case "download-update": {
              const remote = action.remote!;
              const content = await this.drive.downloadFile(remote.id);
              await ensureLocalParentDir(this.adapter, action.path);
              await this.adapter.writeBinary(normalizePath(action.path), content);
              const stat = await this.adapter.stat(normalizePath(action.path));
              const downloadedMd5 = md5Hex(content);
              nextBaseline[action.path] = {
                fileId: remote.id,
                localMd5: downloadedMd5,
                remoteMd5: remote.md5Checksum || downloadedMd5,
                localMtime: stat?.mtime ?? Date.now(),
                remoteModifiedTime: remote.modifiedTime
              };
              result.downloaded++;
              log("info", action.type, action.reason, action.path);
              break;
            }

            case "delete-local": {
              if (await this.adapter.exists(normalizePath(action.path))) {
                await this.adapter.remove(normalizePath(action.path));
              }
              delete nextBaseline[action.path];
              result.deletedLocal++;
              log("info", "delete-local", action.reason, action.path);
              break;
            }

            case "delete-remote": {
              await this.drive.trashFile(action.remote!.id);
              delete nextBaseline[action.path];
              result.deletedRemote++;
              log("info", "delete-remote", `${action.reason} (moved to Google Drive Trash)`, action.path);
              break;
            }

            case "conflict-keep-both": {
              const local = action.local!;
              const remote = action.remote!;
              const localBytes = await this.adapter.readBinary(action.path);
              const remoteBytes = await this.drive.downloadFile(remote.id);
              const conflictPath = makeConflictPath(action.path);
              const parentId = await this.ensureRemoteParentFolder(
                conflictPath,
                rootFolderId,
                remoteFolders
              );
              const conflictFileName = conflictPath.split("/").pop()!;

              if (remote.modifiedTimeMs > local.mtime) {
                // Remote is newer: save local copy as conflict file, write remote to canonical path
                await ensureLocalParentDir(this.adapter, conflictPath);
                await this.adapter.writeBinary(normalizePath(conflictPath), localBytes);
                await this.adapter.writeBinary(normalizePath(action.path), remoteBytes);

                const uploadedConflict = await this.drive.uploadNewFile(
                  parentId,
                  conflictFileName,
                  conflictPath,
                  localBytes
                );

                const remoteMd5 = remote.md5Checksum || md5Hex(remoteBytes);
                const statCanon = await this.adapter.stat(normalizePath(action.path));
                const statConflict = await this.adapter.stat(normalizePath(conflictPath));

                nextBaseline[action.path] = {
                  fileId: remote.id,
                  localMd5: remoteMd5,
                  remoteMd5,
                  localMtime: statCanon?.mtime ?? Date.now(),
                  remoteModifiedTime: remote.modifiedTime
                };
                nextBaseline[conflictPath] = {
                  fileId: uploadedConflict.id,
                  localMd5: local.md5,
                  remoteMd5: uploadedConflict.md5Checksum || local.md5,
                  localMtime: statConflict?.mtime ?? Date.now(),
                  remoteModifiedTime: uploadedConflict.modifiedTime
                };
              } else {
                // Local is newer: save remote copy as conflict file, push local to canonical path
                await ensureLocalParentDir(this.adapter, conflictPath);
                await this.adapter.writeBinary(normalizePath(conflictPath), remoteBytes);

                const updatedCanon = await this.drive.updateFileContent(
                  remote.id,
                  action.path,
                  remote.parentId,
                  localBytes
                );
                const uploadedConflict = await this.drive.uploadNewFile(
                  parentId,
                  conflictFileName,
                  conflictPath,
                  remoteBytes
                );

                const remoteConflictMd5 = md5Hex(remoteBytes);
                const statConflict = await this.adapter.stat(normalizePath(conflictPath));

                nextBaseline[action.path] = {
                  fileId: updatedCanon.id,
                  localMd5: local.md5,
                  remoteMd5: updatedCanon.md5Checksum || local.md5,
                  localMtime: local.mtime,
                  remoteModifiedTime: updatedCanon.modifiedTime
                };
                nextBaseline[conflictPath] = {
                  fileId: uploadedConflict.id,
                  localMd5: remoteConflictMd5,
                  remoteMd5: uploadedConflict.md5Checksum || remoteConflictMd5,
                  localMtime: statConflict?.mtime ?? Date.now(),
                  remoteModifiedTime: uploadedConflict.modifiedTime
                };
              }

              result.conflicts++;
              log(
                "warn",
                "conflict-keep-both",
                `Kept both versions; saved conflict copy as ${conflictPath}`,
                action.path
              );
              break;
            }
          }
        } catch (err) {
          result.errors++;
          const msg = err instanceof Error ? err.message : String(err);
          log("error", action.type, msg, action.path);
        }
      }

      if (!dryRun) {
        settings.syncState = nextBaseline;
        settings.lastSyncTime = Date.now();
        await this.saveSettings();
      }

      result.finishedAt = Date.now();
      return result;
    } finally {
      this.isSyncing = false;
      this.onProgress?.("");
    }
  }
}
