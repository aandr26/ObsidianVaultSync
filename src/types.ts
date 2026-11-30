export type ConflictStrategy = "keep-both" | "newer-wins" | "local-wins" | "remote-wins";

export type OAuthScopeMode = "drive.file" | "drive";

export interface SyncBaselineEntry {
  fileId: string;
  localMd5: string;
  remoteMd5: string;
  localMtime: number;
  remoteModifiedTime: string;
}

export interface GDriveSyncSettings {
  clientId: string;
  clientSecret: string;
  scopeMode: OAuthScopeMode;
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: number;
  connectedEmail: string;
  remoteRootFolder: string;
  remoteFolderId: string;
  conflictStrategy: ConflictStrategy;
  autoSyncIntervalMinutes: number;
  syncOnStartup: boolean;
  syncOnModify: boolean;
  syncOnModifyDebounceSeconds: number;
  syncDotObsidian: boolean;
  ignorePatterns: string[];
  lastSyncTime: number;
  syncState: Record<string, SyncBaselineEntry>;
}

export const DEFAULT_SETTINGS: GDriveSyncSettings = {
  clientId: "",
  clientSecret: "",
  scopeMode: "drive.file",
  accessToken: "",
  refreshToken: "",
  tokenExpiresAt: 0,
  connectedEmail: "",
  remoteRootFolder: "",
  remoteFolderId: "",
  conflictStrategy: "keep-both",
  autoSyncIntervalMinutes: 5,
  syncOnStartup: true,
  syncOnModify: false,
  syncOnModifyDebounceSeconds: 15,
  syncDotObsidian: false,
  ignorePatterns: [
    ".trash/**",
    ".git/**",
    ".DS_Store",
    "Thumbs.db",
    "desktop.ini"
  ],
  lastSyncTime: 0,
  syncState: {}
};

export interface LocalFileInfo {
  path: string;
  mtime: number;
  size: number;
  md5: string;
}

export interface RemoteFileInfo {
  id: string;
  name: string;
  path: string;
  mimeType: string;
  md5Checksum: string;
  modifiedTime: string;
  modifiedTimeMs: number;
  size: number;
  parentId: string;
}

export type SyncActionType =
  | "upload-new"
  | "upload-update"
  | "download-new"
  | "download-update"
  | "delete-local"
  | "delete-remote"
  | "conflict-keep-both"
  | "noop";

export interface SyncAction {
  type: SyncActionType;
  path: string;
  reason: string;
  local?: LocalFileInfo;
  remote?: RemoteFileInfo;
  baseline?: SyncBaselineEntry;
}

export interface SyncLogEntry {
  timestamp: string;
  level: "info" | "warn" | "error";
  action: string;
  path?: string;
  message: string;
}

export interface SyncResult {
  startedAt: number;
  finishedAt: number;
  dryRun: boolean;
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  skipped: number;
  errors: number;
  logs: SyncLogEntry[];
}
