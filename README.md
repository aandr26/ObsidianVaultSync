# Obsidian Google Drive Sync (Local Plugin)

A local Obsidian plugin for **two-way vault sync** with **Google Drive** using **OAuth 2.0 (PKCE)** — compatible with **Desktop (Windows/macOS/Linux)** and **Mobile (iOS/Android)**.

## Features

- **Direct Google Drive API v3 sync** — no Google Drive for Desktop required.
- **Desktop & Mobile support** (`isDesktopOnly: false`) — zero Node.js dependencies; uses Obsidian's `requestUrl`, `vault.adapter`, and Web Crypto API.
- **True 3-way sync engine** — compares local MD5 hashes, Google Drive `md5Checksum`, and last-synced baseline to accurately detect edits, additions, and deletions.
- **Safe deletion** — remote deletions move files to Google Drive Trash (recoverable).
- **Conflict resolution** — defaults to **Keep Both Copies** (`Note.conflict-YYYYMMDD-HHmmss.md`) for zero data loss, with options for `Newer Wins`, `Local Wins`, or `Remote Wins`.
- **Dry Run Preview & Sync Log** — inspect planned changes before applying them.
- **Automation** — optional periodic auto-sync, sync on startup, and debounced sync on file edit.
- **Security** — OAuth tokens and device-specific workspace files are always excluded from sync.

---

## 1. Google Cloud Console Setup (One-Time)

Because this is a self-hosted local plugin, you create your own free Google OAuth 2.0 client (your data never passes through any third-party server):

1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create a new project (e.g., `Obsidian Drive Sync`).
2. Navigate to **APIs & Services → Library**, search for **Google Drive API**, and click **Enable**.
3. Navigate to **Google Auth Platform** (or **APIs & Services → OAuth consent screen**):
   - Choose **External** (unless you have a Google Workspace org, in which case **Internal** avoids token expiration).
   - Fill in an App Name (e.g., `Obsidian Sync`) and your email.
   - Under **Audience / Test users**, add your own Gmail address.
   - *(Tip: Apps in "Testing" mode expire OAuth refresh tokens after 7 days. To keep your refresh token permanently without re-signing in weekly, click **Publish App** under Audience — since only you have your Client ID/Secret and you can click "Advanced → Continue" on the unverified screen, it stays personal while granting long-lived refresh tokens.)*
4. Navigate to **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Desktop app** (this works for both Desktop and Mobile in this plugin!).
   - Name: `Obsidian Sync`.
   - Click **Create** and copy the **Client ID** and **Client Secret**.

---

## 2. Build & Install Into Your Vault(s)

From `C:\Users\ajand\projects\obsidian-gdrive-sync`:

```powershell
npm install
npm run build
```

Copy these 3 files into `<YourVault>\.obsidian\plugins\obsidian-gdrive-sync\`:
- `main.js`
- `manifest.json`
- `styles.css`

Then in Obsidian:
1. Open **Settings → Community plugins** and enable Community plugins if not already enabled.
2. Enable **Google Drive Sync**.
3. Open **Settings → Google Drive Sync**:
   - Paste your **OAuth Client ID** and **OAuth Client Secret**.
   - Click **Connect Google Drive** → sign in via browser → copy the `http://127.0.0.1/?code=...` URL from the browser address bar → paste it back into Obsidian → click **Complete Sign-In**.
   - Set **Remote Google Drive Folder** (defaults to `ObsidianSync/<VaultName>`).
   - Click **Dry Run Preview** or **Sync Now**!

### Syncing Multiple Devices (e.g., Windows + Phone)
1. Copy `main.js`, `manifest.json`, and `styles.css` into `.obsidian/plugins/obsidian-gdrive-sync/` on your second device.
2. Enter the **same** OAuth Client ID, Client Secret, and **Remote Google Drive Folder** path.
3. Connect with the same Google account and click **Sync Now**.
