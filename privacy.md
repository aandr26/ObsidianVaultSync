# Privacy Policy — Obsidian Vault Sync

**Last Updated:** November 30, 2026

Obsidian Vault Sync is a personal, self-hosted Obsidian plugin that synchronizes your local Obsidian vault files directly with your own Google Drive account.

## Data Access & Usage
- **Google Drive Access:** The plugin uses the Google Drive API solely to read, upload, update, and trash files inside the Google Drive folder you configure for your Obsidian vaults.
- **Account Email:** The plugin reads your Google account email address (`userinfo.email`) strictly to display which account is currently connected inside Obsidian's settings panel.

## Data Storage & Sharing
- **No Third-Party Servers:** All communication happens directly between your Obsidian app and Google's official OAuth 2.0 / Drive API endpoints. No developer or third-party server ever receives your notes, files, or tokens.
- **Local Token Storage:** OAuth access and refresh tokens are stored locally in your device's Obsidian plugin settings (`data.json`) and are explicitly excluded from vault synchronization.
- **No Tracking or Analytics:** This plugin collects no telemetry, analytics, or personal data.

## Revoking Access
You may disconnect your account at any time from the plugin settings in Obsidian (which revokes and clears stored tokens) or from your [Google Account Permissions](https://myaccount.google.com/permissions) page.
