import { requestUrl } from "obsidian";
import { GDriveSyncSettings, OAuthScopeMode } from "./types";

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
const GOOGLE_USERINFO_ENDPOINT = "https://www.googleapis.com/oauth2/v2/userinfo";

/**
 * Loopback redirect URI supported by Google OAuth 2.0 "Desktop app" clients.
 * Works on both Desktop and Mobile: the user signs in via their browser,
 * Google redirects to http://127.0.0.1/?code=... (showing a harmless
 * connection-refused page with the code in the URL bar), and the user pastes
 * that URL or code back into Obsidian.
 */
export const OAUTH_REDIRECT_URI = "http://127.0.0.1";

export interface PkceSession {
  codeVerifier: string;
  codeChallenge: string;
  state: string;
  authUrl: string;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function generateRandomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function sha256Base64Url(plain: string): Promise<string> {
  const data = new TextEncoder().encode(plain);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return base64UrlEncode(new Uint8Array(digest));
}

export function getScopes(mode: OAuthScopeMode): string {
  const driveScope =
    mode === "drive"
      ? "https://www.googleapis.com/auth/drive"
      : "https://www.googleapis.com/auth/drive.file";
  return `${driveScope} https://www.googleapis.com/auth/userinfo.email`;
}

export function extractAuthCodeFromInput(rawInput: string): { code: string; state?: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Please paste the redirect URL or authorization code.");
  }

  // Handle full URL like http://127.0.0.1/?state=...&code=...&scope=...
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://") || trimmed.includes("code=")) {
    try {
      const normalized = trimmed.startsWith("http") ? trimmed : `http://127.0.0.1/?${trimmed.replace(/^\?/, "")}`;
      const url = new URL(normalized);
      const error = url.searchParams.get("error");
      if (error) {
        throw new Error(`Google returned an OAuth error: ${error}`);
      }
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state") ?? undefined;
      if (!code) {
        throw new Error("No 'code' parameter found in the pasted URL.");
      }
      return { code, state };
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Google returned")) {
        throw err;
      }
      if (err instanceof Error && err.message.startsWith("No 'code'")) {
        throw err;
      }
      // Fall through to treat as raw authorization code
    }
  }

  return { code: trimmed };
}

export class GoogleAuthClient {
  constructor(
    private getSettings: () => GDriveSyncSettings,
    private saveSettings: () => Promise<void>
  ) {}

  isConfigured(): boolean {
    const s = this.getSettings();
    return Boolean(s.clientId.trim() && s.clientSecret.trim());
  }

  isAuthenticated(): boolean {
    const s = this.getSettings();
    return Boolean(s.refreshToken || (s.accessToken && s.tokenExpiresAt > Date.now()));
  }

  async createPkceSession(): Promise<PkceSession> {
    const s = this.getSettings();
    if (!s.clientId.trim()) {
      throw new Error("Google OAuth Client ID is required.");
    }

    const codeVerifier = generateRandomBase64Url(48);
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const state = generateRandomBase64Url(24);

    const params = new URLSearchParams({
      client_id: s.clientId.trim(),
      redirect_uri: OAUTH_REDIRECT_URI,
      response_type: "code",
      scope: getScopes(s.scopeMode),
      access_type: "offline",
      prompt: "consent",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state
    });

    return {
      codeVerifier,
      codeChallenge,
      state,
      authUrl: `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`
    };
  }

  async exchangeCodeForTokens(rawInput: string, session: PkceSession): Promise<string> {
    const s = this.getSettings();
    const { code, state } = extractAuthCodeFromInput(rawInput);

    if (state && state !== session.state) {
      throw new Error("OAuth state mismatch. Please start the sign-in flow again.");
    }

    const body = new URLSearchParams({
      client_id: s.clientId.trim(),
      client_secret: s.clientSecret.trim(),
      code,
      code_verifier: session.codeVerifier,
      grant_type: "authorization_code",
      redirect_uri: OAUTH_REDIRECT_URI
    });

    const response = await requestUrl({
      url: GOOGLE_TOKEN_ENDPOINT,
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: body.toString(),
      throw: false
    });

    if (response.status < 200 || response.status >= 300) {
      const detail = response.json?.error_description || response.json?.error || response.text;
      throw new Error(`Token exchange failed (${response.status}): ${detail}`);
    }

    const data = response.json;
    s.accessToken = data.access_token;
    if (data.refresh_token) {
      s.refreshToken = data.refresh_token;
    }
    const expiresInSec = typeof data.expires_in === "number" ? data.expires_in : 3600;
    s.tokenExpiresAt = Date.now() + Math.max(expiresInSec - 60, 60) * 1000;

    // Fetch connected email for display
    try {
      const email = await this.fetchUserEmail(s.accessToken);
      s.connectedEmail = email;
    } catch {
      s.connectedEmail = "Connected";
    }

    await this.saveSettings();
    return s.connectedEmail;
  }

  async getValidAccessToken(): Promise<string> {
    const s = this.getSettings();
    if (!this.isAuthenticated()) {
      throw new Error("Not signed in to Google Drive. Please connect your account in plugin settings.");
    }

    // Reuse existing access token if still valid (with 60s buffer)
    if (s.accessToken && s.tokenExpiresAt > Date.now() + 60_000) {
      return s.accessToken;
    }

    if (!s.refreshToken) {
      throw new Error("Access token expired and no refresh token is stored. Please sign in again.");
    }

    const body = new URLSearchParams({
      client_id: s.clientId.trim(),
      client_secret: s.clientSecret.trim(),
      refresh_token: s.refreshToken,
      grant_type: "refresh_token"
    });

    const response = await requestUrl({
      url: GOOGLE_TOKEN_ENDPOINT,
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: body.toString(),
      throw: false
    });

    if (response.status < 200 || response.status >= 300) {
      const detail = response.json?.error_description || response.json?.error || response.text;
      if (response.json?.error === "invalid_grant") {
        s.accessToken = "";
        s.refreshToken = "";
        s.tokenExpiresAt = 0;
        await this.saveSettings();
        throw new Error(
          "Google Drive session expired or was revoked (invalid_grant). Please reconnect in plugin settings."
        );
      }
      throw new Error(`Failed to refresh access token (${response.status}): ${detail}`);
    }

    const data = response.json;
    s.accessToken = data.access_token;
    const expiresInSec = typeof data.expires_in === "number" ? data.expires_in : 3600;
    s.tokenExpiresAt = Date.now() + Math.max(expiresInSec - 60, 60) * 1000;
    await this.saveSettings();

    return s.accessToken;
  }

  async fetchUserEmail(accessToken: string): Promise<string> {
    const response = await requestUrl({
      url: GOOGLE_USERINFO_ENDPOINT,
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`
      },
      throw: false
    });

    if (response.status >= 200 && response.status < 300 && response.json?.email) {
      return response.json.email;
    }
    return "Connected";
  }

  async disconnect(): Promise<void> {
    const s = this.getSettings();
    const tokenToRevoke = s.refreshToken || s.accessToken;

    if (tokenToRevoke) {
      try {
        await requestUrl({
          url: `${GOOGLE_REVOKE_ENDPOINT}?token=${encodeURIComponent(tokenToRevoke)}`,
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded"
          },
          throw: false
        });
      } catch {
        // Ignore network errors on revoke; still clear local credentials
      }
    }

    s.accessToken = "";
    s.refreshToken = "";
    s.tokenExpiresAt = 0;
    s.connectedEmail = "";
    s.remoteFolderId = "";
    await this.saveSettings();
  }
}
