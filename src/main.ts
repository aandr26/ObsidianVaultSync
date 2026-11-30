import { Notice, Platform, Plugin } from "obsidian";
import { GoogleAuthClient } from "./auth";
import { GoogleDriveClient } from "./gdrive";
import { SyncEngine, SyncMode } from "./syncEngine";
import { DEFAULT_SETTINGS, GDriveSyncSettings, SyncResult } from "./types";
import { GDriveSyncSettingTab, SyncLogModal } from "./ui";

export default class GDriveSyncPlugin extends Plugin {
  settings: GDriveSyncSettings = { ...DEFAULT_SETTINGS };
  auth!: GoogleAuthClient;
  drive!: GoogleDriveClient;
  engine!: SyncEngine;
  lastSyncResult: SyncResult | null = null;

  private statusBarEl: HTMLElement | null = null;
  private autoSyncTimerId: number | null = null;
  private debounceTimerId: number | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    if (!this.settings.remoteRootFolder) {
      this.settings.remoteRootFolder = `ObsidianSync/${this.app.vault.getName()}`;
    }

    this.auth = new GoogleAuthClient(
      () => this.settings,
      () => this.saveSettings()
    );
    this.drive = new GoogleDriveClient(this.auth);
    this.engine = new SyncEngine(
      this.app.vault.adapter,
      this.app.vault.configDir,
      this.app.vault.getName(),
      this.drive,
      () => this.settings,
      () => this.saveSettings(),
      (text) => this.updateStatusBar(text)
    );

    // Ribbon button (works on Desktop and Mobile sidebar)
    this.addRibbonIcon("refresh-cw", "Google Drive Sync: Sync now", async () => {
      await this.runSync({ mode: "two-way" });
    });

    // Status bar item (Desktop only — Obsidian hides status bar on mobile)
    if (!Platform.isMobile) {
      this.statusBarEl = this.addStatusBarItem();
      this.statusBarEl.addClass("gdrive-sync-status-bar");
      this.statusBarEl.onClickEvent(() => {
        new SyncLogModal(this.app, this.lastSyncResult).open();
      });
      this.updateStatusBar("");
    }

    // Command Palette commands
    this.addCommand({
      id: "sync-now",
      name: "Sync now (two-way)",
      callback: async () => {
        await this.runSync({ mode: "two-way" });
      }
    });

    this.addCommand({
      id: "sync-dry-run",
      name: "Preview sync changes (dry run)",
      callback: async () => {
        const res = await this.runSync({ mode: "two-way", dryRun: true });
        if (res) {
          new SyncLogModal(this.app, res).open();
        }
      }
    });

    this.addCommand({
      id: "force-push",
      name: "Force push local files to Google Drive",
      callback: async () => {
        await this.runSync({ mode: "force-push" });
      }
    });

    this.addCommand({
      id: "force-pull",
      name: "Force pull remote files from Google Drive",
      callback: async () => {
        await this.runSync({ mode: "force-pull" });
      }
    });

    this.addCommand({
      id: "view-last-sync-log",
      name: "View last sync log",
      callback: () => {
        new SyncLogModal(this.app, this.lastSyncResult).open();
      }
    });

    this.addSettingTab(new GDriveSyncSettingTab(this.app, this));

    // Debounced auto-sync on vault edits
    const scheduleDebouncedSync = () => {
      if (!this.settings.syncOnModify || !this.auth.isAuthenticated() || this.engine.syncing) {
        return;
      }
      if (this.debounceTimerId !== null) {
        window.clearTimeout(this.debounceTimerId);
      }
      const delayMs = Math.max(5, this.settings.syncOnModifyDebounceSeconds) * 1000;
      this.debounceTimerId = window.setTimeout(() => {
        this.debounceTimerId = null;
        void this.runSync({ mode: "two-way", quiet: true });
      }, delayMs);
    };

    this.registerEvent(this.app.vault.on("modify", scheduleDebouncedSync));
    this.registerEvent(this.app.vault.on("create", scheduleDebouncedSync));
    this.registerEvent(this.app.vault.on("delete", scheduleDebouncedSync));
    this.registerEvent(this.app.vault.on("rename", scheduleDebouncedSync));

    this.configureAutoSync();

    // Sync on startup once workspace layout is ready
    if (this.settings.syncOnStartup && this.auth.isAuthenticated()) {
      this.app.workspace.onLayoutReady(() => {
        window.setTimeout(() => {
          void this.runSync({ mode: "two-way", quiet: true });
        }, 3000);
      });
    }
  }

  onunload(): void {
    if (this.autoSyncTimerId !== null) {
      window.clearInterval(this.autoSyncTimerId);
      this.autoSyncTimerId = null;
    }
    if (this.debounceTimerId !== null) {
      window.clearTimeout(this.debounceTimerId);
      this.debounceTimerId = null;
    }
  }

  configureAutoSync(): void {
    if (this.autoSyncTimerId !== null) {
      window.clearInterval(this.autoSyncTimerId);
      this.autoSyncTimerId = null;
    }

    const minutes = this.settings.autoSyncIntervalMinutes;
    if (minutes > 0) {
      this.autoSyncTimerId = window.setInterval(() => {
        if (this.auth.isAuthenticated() && !this.engine.syncing) {
          void this.runSync({ mode: "two-way", quiet: true });
        }
      }, minutes * 60 * 1000);
      this.registerInterval(this.autoSyncTimerId);
    }
  }

  private updateStatusBar(progressText: string): void {
    if (!this.statusBarEl) return;
    if (progressText) {
      this.statusBarEl.setText(`GDrive: ${progressText}`);
      return;
    }
    if (!this.auth.isAuthenticated()) {
      this.statusBarEl.setText("GDrive: Not connected");
      return;
    }
    if (this.settings.lastSyncTime) {
      const timeStr = new Date(this.settings.lastSyncTime).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit"
      });
      this.statusBarEl.setText(`GDrive: Synced ${timeStr}`);
    } else {
      this.statusBarEl.setText("GDrive: Ready");
    }
  }

  async runSync(options: {
    mode?: SyncMode;
    dryRun?: boolean;
    quiet?: boolean;
  } = {}): Promise<SyncResult | null> {
    if (!this.auth.isAuthenticated()) {
      if (!options.quiet) {
        new Notice("Google Drive Sync: Please connect your Google account in plugin settings.");
      }
      return null;
    }

    if (this.engine.syncing) {
      if (!options.quiet) {
        new Notice("Google Drive Sync: Sync already in progress.");
      }
      return null;
    }

    try {
      const res = await this.engine.sync({
        mode: options.mode ?? "two-way",
        dryRun: options.dryRun ?? false
      });
      this.lastSyncResult = res;
      this.updateStatusBar("");

      const changed =
        res.uploaded + res.downloaded + res.deletedLocal + res.deletedRemote + res.conflicts;

      if (!options.quiet || changed > 0 || res.errors > 0) {
        const prefix = res.dryRun ? "GDrive Dry Run" : "GDrive Sync";
        if (changed === 0 && res.errors === 0) {
          new Notice(`${prefix}: Vault is up to date.`);
        } else {
          const parts: string[] = [];
          if (res.uploaded > 0) parts.push(`↑${res.uploaded}`);
          if (res.downloaded > 0) parts.push(`↓${res.downloaded}`);
          if (res.deletedLocal + res.deletedRemote > 0) {
            parts.push(`🗑${res.deletedLocal + res.deletedRemote}`);
          }
          if (res.conflicts > 0) parts.push(`⚠${res.conflicts} conflicts`);
          if (res.errors > 0) parts.push(`✖${res.errors} errors`);
          new Notice(`${prefix}: ${parts.join("  ")}`);
        }
      }

      return res;
    } catch (err) {
      this.updateStatusBar("Error");
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`Google Drive Sync failed: ${msg}`, 8000);
      console.error("[obsidian-gdrive-sync]", err);
      return null;
    }
  }

  async loadSettings(): Promise<void> {
    const loaded = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);
    if (!this.settings.syncState || typeof this.settings.syncState !== "object") {
      this.settings.syncState = {};
    }
    if (!Array.isArray(this.settings.ignorePatterns)) {
      this.settings.ignorePatterns = [...DEFAULT_SETTINGS.ignorePatterns];
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
