import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientMetadata,
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { randomBytes } from "node:crypto";
import { encrypt, decrypt } from "../crypto.js";
import {
  getOAuthState,
  upsertOAuthTokens,
  upsertOAuthClientInfo,
  savePendingOAuthState,
  getToolFromDb,
  clearOAuthState,
  clearOAuthTokens,
} from "../sessions.js";

/** The configured page displays the code and state to paste into Slack. */
const DEFAULT_REDIRECT_URI = process.env.OAUTH_REDIRECT_URI ?? "http://localhost:3456/oauth/callback";

/**
 * SQLite-backed OAuthClientProvider for MCP servers.
 * Single account per tool (no userId dimension).
 * Encrypts access/refresh tokens via crypto.ts.
 *
 * Instead of running a callback server, the redirect URI points to a
 * static page that displays the authorization code. The admin pastes
 * the code back into Slack via `tool auth-code <name> <code>`.
 */
export class MCPOAuthProvider implements OAuthClientProvider {
  readonly toolName: string;
  private redirectUri: string;
  private readonly revision: string | undefined;
  private lastGeneratedState: string | null = null;

  /** Set externally to surface auth URLs to the caller (e.g. Slack) */
  onAuthRedirect?: (toolName: string, authUrl: URL) => void;

  constructor(toolName: string, redirectUri?: string) {
    this.toolName = toolName;
    this.revision = getToolFromDb(toolName)?.revision;
    this.redirectUri = redirectUri ?? DEFAULT_REDIRECT_URI;
  }

  /** An async login or refresh can outlive removal and re-registration under the same name. */
  private checkRegistration() {
    const current = getToolFromDb(this.toolName);
    if (!current?.enabled || current.auth_type !== "oauth" || current.revision !== this.revision) {
      throw new Error("MCP registration changed. Start authorization again.");
    }
  }

  get redirectUrl(): string {
    return this.redirectUri;
  }

  state(): string {
    this.lastGeneratedState = randomBytes(16).toString("hex");
    return this.lastGeneratedState;
  }

  get clientMetadata(): OAuthClientMetadata {
    // Public/PKCE-only clients register with "none"; confidential clients use a secret.
    const isPublic = !!getOAuthState(this.toolName)?.oauth_public;
    return {
      redirect_uris: [this.redirectUri],
      client_name: `Slackode (${this.toolName})`,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: isPublic ? "none" : "client_secret_post",
    };
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    this.checkRegistration();
    const row = getOAuthState(this.toolName);
    if (!row?.client_id) return undefined;

    // A public client (or any client with no secret) authenticates via PKCE only;
    // advertise "none" so the SDK never tries to send a client secret.
    const isPublic = !!row.oauth_public || !row.client_secret;
    return {
      client_id: row.client_id,
      issuer: row.client_issuer ?? undefined,
      client_secret: row.client_secret ?? undefined,
      client_id_issued_at: row.client_id_issued_at ?? undefined,
      client_secret_expires_at: row.client_secret_expires_at ?? undefined,
      token_endpoint_auth_method: isPublic ? "none" : "client_secret_post",
    };
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    this.checkRegistration();
    const clientSecret = "client_secret" in info ? (info.client_secret as string) : null;
    // A registration that returns no secret is a public/PKCE client — or preserve
    // an explicit public flag set before DCR.
    const current = getOAuthState(this.toolName);
    const isPublic = !clientSecret || !!current?.oauth_public;
    upsertOAuthClientInfo(this.toolName, {
      clientId: info.client_id,
      issuer: info.issuer,
      manual: current?.client_id === info.client_id && !!current.client_manual,
      clientSecret,
      clientIdIssuedAt: "client_id_issued_at" in info ? (info.client_id_issued_at as number) : null,
      clientSecretExpiresAt:
        "client_secret_expires_at" in info ? (info.client_secret_expires_at as number) : null,
      isPublic,
    });
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    this.checkRegistration();
    const row = getOAuthState(this.toolName);
    if (!row?.access_token) return undefined;

    const accessToken = decrypt(row.access_token, row.access_token_iv ?? "", row.access_token_tag ?? "");
    const refreshToken = row.refresh_token
      ? decrypt(row.refresh_token, row.refresh_token_iv ?? "", row.refresh_token_tag ?? "")
      : undefined;

    return {
      access_token: accessToken,
      issuer: row.token_issuer ?? undefined,
      refresh_token: refreshToken,
      token_type: "bearer",
      expires_in: row.expiry_date
        ? Math.max(0, Math.floor((row.expiry_date - Date.now()) / 1000))
        : undefined,
    };
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    this.checkRegistration();
    const expiryDate = tokens.expires_in == null ? null : Date.now() + tokens.expires_in * 1000;

    const encAccess = encrypt(tokens.access_token);
    const encRefresh = tokens.refresh_token ? encrypt(tokens.refresh_token) : null;

    upsertOAuthTokens(this.toolName, {
      accessToken: encAccess.ciphertext,
      issuer: tokens.issuer,
      accessTokenIv: encAccess.iv,
      accessTokenTag: encAccess.tag,
      refreshToken: encRefresh?.ciphertext,
      refreshTokenIv: encRefresh?.iv,
      refreshTokenTag: encRefresh?.tag,
      expiryDate,
    });

    console.log(`[mcp:${this.toolName}] OAuth tokens saved (encrypted).`);
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    this.checkRegistration();
    if (this.onAuthRedirect) {
      this.onAuthRedirect(this.toolName, authorizationUrl);
    } else {
      console.warn(`[mcp-oauth:${this.toolName}] No onAuthRedirect handler set!`);
    }
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    this.checkRegistration();
    if (!this.lastGeneratedState) throw new Error("Missing MCP authorization state");
    savePendingOAuthState(this.lastGeneratedState, this.toolName, codeVerifier);
  }

  /** Override the verifier returned by codeVerifier() for a specific callback flow */
  private overrideCodeVerifier: string | null = null;

  setCodeVerifierOverride(verifier: string): void {
    this.overrideCodeVerifier = verifier;
  }

  async codeVerifier(): Promise<string> {
    this.checkRegistration();
    if (this.overrideCodeVerifier) {
      const v = this.overrideCodeVerifier;
      this.overrideCodeVerifier = null;
      return v;
    }
    throw new Error("Missing pending MCP authorization");
  }

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    this.checkRegistration();
    if (scope === "all") {
      // Preserve manually configured client credentials — only DCR-registered
      // clients should be discarded for re-registration.
      const row = getOAuthState(this.toolName);
      if (row?.client_manual) {
        clearOAuthTokens(this.toolName);
      } else {
        clearOAuthState(this.toolName);
      }
    } else if (scope === "tokens") {
      clearOAuthTokens(this.toolName);
    }
  }
}
