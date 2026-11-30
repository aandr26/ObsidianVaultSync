import { App, Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import { GoogleAuthClient, PkceSession } from "./auth";
import { ConflictStrategy, OAuthScopeMode, SyncResult } from "./types";
import type GDriveSyncPlugin from "./main";

export class AuthModal extends Modal {
  private session: PkceSession | null = null;
  private codeInput = "";

  constructor(
    app: App,
    private auth: GoogleAuthClient,
    private onSuccess: () => void
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("gdrive-sync-modal");

    contentEl.createEl("h2", { text: "Connect to Google Drive" });

    try {
      this.session = await this.auth.createPkceSession();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      contentEl.createEl("p", {
        text: `Cannot start OAuth flow: ${msg}`,
        cls: "gdrive-sync-error"
      });
      return;
    }

    const instructions = contentEl.createEl("ol", { cls: "gdrive-sync-steps" });
    instructions.createEl("li", {
      text: "Click 'Open Google Sign-In' below and approve access to Google Drive."
    });
    instructions.createEl("li", {
      text: "Your browser will redirect to http://127.0.0.1/?code=... and show a 'This site can't be reached' page. That is expected!"
    });
    instructions.createEl("li", {
      text: "Copy the entire URL from your browser's address bar and paste it below."
    });

    new Setting(contentEl)
      .setName("Step 1: Sign in with Google")
      .addButton((btn) =>
        btn
          .setButtonText("Open Google Sign-In")
          .setCta()
          .onClick(() => {
            if (this.session) {
              window.open(this.session.authUrl, "_blank");
            }
          })
      )
      .addButton((btn) =>
        btn.setButtonText("Copy URL").onClick(async () => {
          if (this.session) {
            await navigator.clipboard.writeText(this.session.authUrl);
            new Notice("Sign-in URL copied to clipboard.");
          }
        })
      );

    new Setting(contentEl)
      .setName("Step 2: Paste redirect URL or code")
      .setDesc("Paste the full http://127.0.0.1/?code=... URL (or just the code parameter).")
      .addText((text) => {
        text
          .setPlaceholder("http://127.0.0.1/?state=...&code=...")
          .onChange((val) => {
            this.codeInput = val;
          });
        text.inputEl.style.width = "100%";
      });

    const statusEl = contentEl.createEl("p", { cls: "gdrive-sync-status-msg" });

    new Setting(contentEl).addButton((btn) =>
      btn
        .setButtonText("Complete Sign-In")
        .setCta()
        .onClick(async () => {
          if (!this.session) return;
          btn.setDisabled(true);
          statusEl.setText("Exchanging authorization code...");
          statusEl.removeClass("gdrive-sync-error");

          try {
            const email = await this.auth.exchangeCodeForTokens(this.codeInput, this.session);
            new Notice(`Connected to Google Drive (${email})`);
            this.onSuccess();
            this.close();
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            statusEl.setText(msg);
            statusEl.addClass("gdrive-sync-error");
            btn.setDisabled(false);
          }
        })
    );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class SyncLogModal extends Modal {
  constructor(app: App, private result: SyncResult | null) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("gdrive-sync-modal");

    contentEl.createEl("h2", {
      text: this.result?.dryRun ? "Google Drive Sync — Dry Run Preview" : "Google Drive Sync — Last Sync Log"
    });

    if (!this.result) {
      contentEl.createEl("p", { text: "No sync has been run in this session yet." });
      return;
    }

    const r = this.result;
    const durationSec = ((r.finishedAt - r.startedAt) / 1000).toFixed(1);

    const summary = contentEl.createDiv({ cls: "gdrive-sync-summary" });
    summary.createSpan({ text: `Uploaded: ${r.uploaded}`, cls: "gdrive-sync-badge" });
    summary.createSpan({ text: `Downloaded: ${r.downloaded}`, cls: "gdrive-sync-badge" });
    summary.createSpan({
      text: `Deleted: ${r.deletedLocal + r.deletedRemote}`,
      cls: "gdrive-sync-badge"
    });
    summary.createSpan({ text: `Conflicts: ${r.conflicts}`, cls: "gdrive-sync-badge" });
    summary.createSpan({ text: `Unchanged: ${r.skipped}`, cls: "gdrive-sync-badge" });
    summary.createSpan({
      text: `Errors: ${r.errors}`,
      cls: r.errors > 0 ? "gdrive-sync-badge gdrive-sync-badge-error" : "gdrive-sync-badge"
    });
    summary.createSpan({ text: `Duration: ${durationSec}s`, cls: "gdrive-sync-badge" });

    const logContainer = contentEl.createDiv({ cls: "gdrive-sync-log-list" });
    if (r.logs.length === 0) {
      logContainer.createEl("p", { text: "Everything is already up to date." });
    } else {
      for (const entry of r.logs) {
        const row = logContainer.createDiv({
          cls: `gdrive-sync-log-row gdrive-sync-log-${entry.level}`
        });
        const label = entry.path ? `[${entry.action}] ${entry.path}` : `[${entry.action}]`;
        row.createEl("strong", { text: label });
        row.createSpan({ text: ` — ${entry.message}` });
      }
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class GDriveSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: GDriveSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const s = this.plugin.settings;
    const isAuthed = this.plugin.auth.isAuthenticated();

    containerEl.createEl("h2", { text: "Google Drive Sync" });

    // --- Account & OAuth Section ---
    containerEl.createEl("h3", { text: "1. Google OAuth 2.0 Credentials" });

    new Setting(containerEl)
      .setName("OAuth Client ID")
      .setDesc("From Google Cloud Console → APIs & Services → Credentials (Desktop app type).")
      .addText((text) => {
        text
          .setPlaceholder("123456789-xxxx.apps.googleusercontent.com")
          .setValue(s.clientId)
          .onChange(async (val) => {
            s.clientId = val.trim();
            await this.plugin.saveSettings();
          });
        text.inputEl.style.width = "100%";
      });

    new Setting(containerEl)
      .setName("OAuth Client Secret")
      .setDesc("Client secret paired with your Google Desktop OAuth Client ID.")
      .addText((text) => {
        text
          .setPlaceholder("GOCSPX-...")
          .setValue(s.clientSecret)
          .onChange(async (val) => {
            s.clientSecret = val.trim();
            await this.plugin.saveSettings();
          });
        text.inputEl.type = "password";
        text.inputEl.style.width = "100%";
      });

    new Setting(containerEl)
      .setName("Google Drive Permission Scope")
      .setDesc(
        "Recommended: 'drive.file' only accesses folders/files created by this plugin. Use 'drive' only if syncing with a folder you created manually in Google Drive."
      )
      .addDropdown((dd) =>
        dd
          .addOption("drive.file", "App-created files only (drive.file — Recommended)")
          .addOption("drive", "Full Google Drive access (drive)")
          .setValue(s.scopeMode)
          .onChange(async (val) => {
            s.scopeMode = val as OAuthScopeMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Account Connection")
      .setDesc(
        isAuthed
          ? `Connected${s.connectedEmail ? ` as ${s.connectedEmail}` : ""}.`
          : "Not connected. Enter your Client ID & Client Secret above, then click Connect."
      )
      .addButton((btn) =>
        btn
          .setButtonText(isAuthed ? "Reconnect" : "Connect Google Drive")
          .setCta()
          .onClick(() => {
            if (!this.plugin.auth.isConfigured()) {
              new Notice("Please enter both OAuth Client ID and Client Secret first.");
              return;
            }
            new AuthModal(this.app, this.plugin.auth, () => this.display()).open();
          })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Disconnect")
          .setDisabled(!isAuthed)
          .onClick(async () => {
            await this.plugin.auth.disconnect();
            new Notice("Disconnected from Google Drive.");
            this.display();
          })
      );

    // --- Sync Actions ---
    containerEl.createEl("h3", { text: "2. Sync Location & Controls" });

    const defaultFolder = `ObsidianSync/${this.app.vault.getName()}`;
    new Setting(containerEl)
      .setName("Remote Google Drive Folder")
      .setDesc(
        `Folder path in Google Drive for this vault (default: "${defaultFolder}"). Use the same path on every device syncing this vault.`
      )
      .addText((text) => {
        text
          .setPlaceholder(defaultFolder)
          .setValue(s.remoteRootFolder)
          .onChange(async (val) => {
            s.remoteRootFolder = val.trim();
            // Reset cached folder ID so next sync resolves the new path
            s.remoteFolderId = "";
            await this.plugin.saveSettings();
          });
        text.inputEl.style.width = "100%";
      });

    new Setting(containerEl)
      .setName("Manual Sync")
      .setDesc(
        s.lastSyncTime
          ? `Last synced: ${new Date(s.lastSyncTime).toLocaleString()}`
          : "Never synced yet."
      )
      .addButton((btn) =>
        btn
          .setButtonText("Sync Now")
          .setCta()
          .setDisabled(!isAuthed)
          .onClick(async () => {
            await this.plugin.runSync({ mode: "two-way" });
            this.display();
          })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Dry Run Preview")
          .setDisabled(!isAuthed)
          .onClick(async () => {
            const res = await this.plugin.runSync({ mode: "two-way", dryRun: true });
            if (res) {
              new SyncLogModal(this.app, res).open();
            }
          })
      )
      .addButton((btn) =>
        btn.setButtonText("View Last Log").onClick(() => {
          new SyncLogModal(this.app, this.plugin.lastSyncResult).open();
        })
      );

    new Setting(containerEl)
      .setName("Conflict Resolution Strategy")
      .setDesc("How to handle files edited on both devices since the last sync.")
      .addDropdown((dd) =>
        dd
          .addOption("keep-both", "Keep both copies (Recommended — zero data loss)")
          .addOption("newer-wins", "Newer modified file wins")
          .addOption("local-wins", "Local file always wins")
          .addOption("remote-wins", "Remote Google Drive file always wins")
          .setValue(s.conflictStrategy)
          .onChange(async (val) => {
            s.conflictStrategy = val as ConflictStrategy;
            await this.plugin.saveSettings();
          })
      );

    // --- Automation ---
    containerEl.createEl("h3", { text: "3. Automation" });

    new Setting(containerEl)
      .setName("Auto-sync interval (minutes)")
      .setDesc("Automatically run two-way sync on a schedule. Set to 0 to disable.")
      .addText((text) =>
        text
          .setPlaceholder("5")
          .setValue(String(s.autoSyncIntervalMinutes))
          .onChange(async (val) => {
            const parsed = Math.max(0, Number.parseInt(val, 10) || 0);
            s.autoSyncIntervalMinutes = parsed;
            await this.plugin.saveSettings();
            this.plugin.configureAutoSync();
          })
      );

    new Setting(containerEl)
      .setName("Sync on startup")
      .setDesc("Automatically sync shortly after Obsidian opens this vault.")
      .addToggle((toggle) =>
        toggle.setValue(s.syncOnStartup).onChange(async (val) => {
          s.syncOnStartup = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Auto-sync after file changes")
      .setDesc("Trigger a debounced sync automatically after you edit, create, or delete notes.")
      .addToggle((toggle) =>
        toggle.setValue(s.syncOnModify).onChange(async (val) => {
          s.syncOnModify = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Change debounce delay (seconds)")
      .setDesc("Wait this many seconds after the last file edit before auto-syncing.")
      .addText((text) =>
        text
          .setPlaceholder("15")
          .setValue(String(s.syncOnModifyDebounceSeconds))
          .onChange(async (val) => {
            const parsed = Math.max(5, Number.parseInt(val, 10) || 15);
            s.syncOnModifyDebounceSeconds = parsed;
            await this.plugin.saveSettings();
          })
      );

    // --- Scope & Ignores ---
    containerEl.createEl("h3", { text: "4. Sync Scope & Exclusions" });

    new Setting(containerEl)
      .setName("Sync .obsidian configuration folder")
      .setDesc(
        "Sync themes, snippets, and other plugin configs. (This plugin's own OAuth tokens and workspace layouts are always excluded.)"
      )
      .addToggle((toggle) =>
        toggle.setValue(s.syncDotObsidian).onChange(async (val) => {
          s.syncDotObsidian = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Ignore patterns")
      .setDesc("One glob pattern per line (supports *, **, ?, and folder/ prefixes).")
      .addTextArea((area) => {
        area
          .setPlaceholder(".trash/**\n.git/**\n*.tmp")
          .setValue(s.ignorePatterns.join("\n"))
          .onChange(async (val) => {
            s.ignorePatterns = val
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          });
        area.inputEl.rows = 5;
        area.inputEl.style.width = "100%";
      });

    // --- Maintenance ---
    containerEl.createEl("h3", { text: "5. Maintenance" });

    new Setting(containerEl)
      .setName("Reset local sync baseline")
      .setDesc(
        "Clears the tracked sync history without deleting any local or remote files. The next sync will compare all files fresh."
      )
      .addButton((btn) =>
        btn
          .setButtonText("Reset Sync State")
          .setWarning()
          .onClick(async () => {
            s.syncState = {};
            s.lastSyncTime = 0;
            await this.plugin.saveSettings();
            new Notice("Sync baseline reset. Next sync will perform a fresh comparison.");
            this.display();
          })
      );
  }
}
