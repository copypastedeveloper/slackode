import { getDb } from "./index.js";
import { decrypt } from "../crypto.js";
import { type ToolRow } from "./tools.js";

export interface OAuthStateRow {
  tool_name: string;
  client_id: string | null;
  client_issuer: string | null;
  token_issuer: string | null;
  client_secret: string | null;
  client_id_issued_at: number | null;
  client_secret_expires_at: number | null;
  access_token: string | null;
  access_token_iv: string | null;
  access_token_tag: string | null;
  refresh_token: string | null;
  refresh_token_iv: string | null;
  refresh_token_tag: string | null;
  expiry_date: number | null;
  code_verifier: string | null;
  client_manual: number;
  oauth_public: number;
  updated_at: number;
}

export function getOAuthState(toolName: string): OAuthStateRow | undefined {
  return getDb()
    .prepare("SELECT * FROM oauth_state WHERE tool_name = ?")
    .get(toolName) as OAuthStateRow | undefined;
}

export function upsertOAuthTokens(
  toolName: string,
  tokens: {
    accessToken: string;
    accessTokenIv: string;
    accessTokenTag: string;
    refreshToken?: string;
    refreshTokenIv?: string;
    refreshTokenTag?: string;
    expiryDate?: number | null;
    issuer?: string;
  },
): void {
  getDb()
    .prepare(`
      INSERT INTO oauth_state (tool_name, access_token, access_token_iv, access_token_tag, refresh_token, refresh_token_iv, refresh_token_tag, expiry_date, token_issuer, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
      ON CONFLICT(tool_name) DO UPDATE SET
        access_token = excluded.access_token,
        access_token_iv = excluded.access_token_iv,
        access_token_tag = excluded.access_token_tag,
        refresh_token = excluded.refresh_token,
        refresh_token_iv = excluded.refresh_token_iv,
        refresh_token_tag = excluded.refresh_token_tag,
        expiry_date = excluded.expiry_date,
        token_issuer = excluded.token_issuer,
        updated_at = unixepoch()
    `)
    .run(
      toolName,
      tokens.accessToken,
      tokens.accessTokenIv,
      tokens.accessTokenTag,
      tokens.refreshToken ?? null,
      tokens.refreshTokenIv ?? null,
      tokens.refreshTokenTag ?? null,
      tokens.expiryDate ?? null,
      tokens.issuer ?? null,
    );
}

export function upsertOAuthClientInfo(
  toolName: string,
  info: {
    clientId: string;
    issuer?: string;
    clientSecret?: string | null;
    clientIdIssuedAt?: number | null;
    clientSecretExpiresAt?: number | null;
    /** True when the admin supplied pre-registered credentials (no DCR). */
    manual?: boolean;
    /** True for a public/PKCE-only client (no client secret). */
    isPublic?: boolean;
  },
): void {
  getDb()
    .prepare(`
      INSERT INTO oauth_state (tool_name, client_id, client_secret, client_id_issued_at, client_secret_expires_at, client_manual, oauth_public, client_issuer, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
      ON CONFLICT(tool_name) DO UPDATE SET
        client_id = excluded.client_id,
        client_issuer = excluded.client_issuer,
        client_secret = excluded.client_secret,
        client_id_issued_at = excluded.client_id_issued_at,
        client_secret_expires_at = excluded.client_secret_expires_at,
        client_manual = excluded.client_manual,
        oauth_public = excluded.oauth_public,
        updated_at = unixepoch()
    `)
    .run(
      toolName,
      info.clientId,
      info.clientSecret ?? null,
      info.clientIdIssuedAt ?? null,
      info.clientSecretExpiresAt ?? null,
      info.manual ? 1 : 0,
      info.isPublic ? 1 : 0,
      info.issuer ?? null,
    );
}

/**
 * Mark a tool as a public (PKCE-only) OAuth client before running DCR, so the
 * client is registered with token_endpoint_auth_method "none" and no secret.
 * Upserts the row when no client exists yet.
 */
export function setOAuthPublic(toolName: string, isPublic: boolean): void {
  getDb()
    .prepare(`
      INSERT INTO oauth_state (tool_name, oauth_public, updated_at)
      VALUES (?, ?, unixepoch())
      ON CONFLICT(tool_name) DO UPDATE SET
        oauth_public = excluded.oauth_public,
        updated_at = unixepoch()
    `)
    .run(toolName, isPublic ? 1 : 0);
}

export function savePendingOAuthState(state: string, toolName: string, codeVerifier: string): void {
  getDb()
    .prepare(
      "INSERT OR REPLACE INTO oauth_pending_states (state, tool_name, code_verifier, created_at) VALUES (?, ?, ?, unixepoch())"
    )
    .run(state, toolName, codeVerifier);
}

/** Consume the exact login once. A code alone only identifies a single pending login. */
export function takeOAuthVerifier(toolName: string, state?: string): string | undefined {
  const db = getDb();
  if (!state) {
    const states = db.prepare("SELECT state FROM oauth_pending_states WHERE tool_name=? LIMIT 2")
      .pluck().all(toolName) as string[];
    if (states.length !== 1) return;
    [state] = states;
  }
  const verifier = db.prepare("DELETE FROM oauth_pending_states WHERE tool_name=? AND state=? RETURNING code_verifier")
    .pluck().get(toolName, state);
  return typeof verifier === "string" ? verifier : undefined;
}

export function clearOAuthState(toolName: string): void {
  getDb().prepare("DELETE FROM oauth_pending_states WHERE tool_name = ?").run(toolName);
  getDb().prepare("DELETE FROM oauth_state WHERE tool_name = ?").run(toolName);
}

/**
 * Clear tokens + code verifier but preserve client registration
 * (used for re-auth of tools with manually configured client credentials).
 */
export function clearOAuthTokens(toolName: string): void {
  getDb().prepare("DELETE FROM oauth_pending_states WHERE tool_name = ?").run(toolName);
  getDb()
    .prepare(`
      UPDATE oauth_state SET
        access_token = NULL, access_token_iv = NULL, access_token_tag = NULL,
        refresh_token = NULL, refresh_token_iv = NULL, refresh_token_tag = NULL,
        expiry_date = NULL, code_verifier = NULL, token_issuer = NULL,
        updated_at = unixepoch()
      WHERE tool_name = ?
    `)
    .run(toolName);
}

/**
 * Decrypt and return the access token + expiry for an OAuth tool.
 */
export function getOAuthAccessToken(toolName: string): { accessToken: string; expiryDate: number | null } | undefined {
  const row = getOAuthState(toolName);
  if (!row?.access_token) return undefined;

  const accessToken = decrypt(row.access_token, row.access_token_iv ?? "", row.access_token_tag ?? "");
  return { accessToken, expiryDate: row.expiry_date };
}

/**
 * Get all OAuth-enabled tools.
 */
export function getOAuthTools(): ToolRow[] {
  return getDb()
    .prepare("SELECT * FROM tools WHERE auth_type = 'oauth' AND enabled = 1 ORDER BY name")
    .all() as ToolRow[];
}
