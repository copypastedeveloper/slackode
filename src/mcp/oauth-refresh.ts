import { isDeepStrictEqual } from "node:util";
import { discoverOAuthServerInfo, refreshAuthorization, selectResourceURL } from "@modelcontextprotocol/sdk/client/auth.js";
import { MCPOAuthProvider } from "./oauth-provider.js";
import { getOAuthAccessToken, getOAuthState, getOAuthTools, getToolFromDb } from "../sessions.js";
import { restartServer } from "../opencode-server.js";

const REFRESH_THRESHOLD_MS = 5 * 60 * 1000;
const refreshing = new Map<string, Promise<void>>();

/** Several threads, the tool picker and the timer can all discover the same expiring token.
 * Redeem a rotating refresh token once. Only the interactive admin flow may start a login. */
export async function ensureFreshToken(toolName: string, serverUrl: string, signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted();
  const stored = getOAuthAccessToken(toolName);
  if (!stored) return;
  if (stored.expiryDate === null || stored.expiryDate - Date.now() > REFRESH_THRESHOLD_MS) {
    return stored.accessToken;
  }
  let pending = refreshing.get(toolName);
  if (!pending) {
    pending = refresh(toolName, serverUrl)
      .catch(() => { console.warn(`[oauth:${toolName}] Refresh failed. Check the tool authorization.`); })
      .finally(() => refreshing.delete(toolName));
    refreshing.set(toolName, pending);
  }
  // Stop cancels just this waiter. Other turns may still need the same exchange.
  if (signal) {
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      await Promise.race([pending, cancelled]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  } else await pending;
  const current = getOAuthAccessToken(toolName);
  if (getToolFromDb(toolName)?.mcp_url !== serverUrl) return;
  if (current && (current.expiryDate === null || current.expiryDate > Date.now())) return current.accessToken;
}

async function refresh(toolName: string, serverUrl: string) {
  const original = getOAuthState(toolName);
  const tool = getToolFromDb(toolName);
  if (!original?.refresh_token || !tool?.enabled || tool.mcp_url !== serverUrl || tool.auth_type !== "oauth") return;
  const provider = new MCPOAuthProvider(toolName);
  const [client, tokens] = await Promise.all([provider.clientInformation(), provider.tokens()]);
  if (!client || !tokens?.refresh_token) return;
  const signal = AbortSignal.timeout(12_000);
  const fetchFn: typeof fetch = (url, init) => fetch(url, { ...init, signal });
  const { authorizationServerUrl, authorizationServerMetadata, resourceMetadata } =
    await discoverOAuthServerInfo(serverUrl, { fetchFn });
  const issuer = String(authorizationServerUrl);
  if ((tokens.issuer && tokens.issuer !== issuer) || (client.issuer && client.issuer !== issuer)) return;
  const resource = await selectResourceURL(serverUrl, provider, resourceMetadata);
  const unchanged = () => isDeepStrictEqual(getOAuthState(toolName), original) &&
    isDeepStrictEqual(getToolFromDb(toolName), tool);
  if (!unchanged()) return;
  const next = await refreshAuthorization(authorizationServerUrl, {
    metadata: authorizationServerMetadata, clientInformation: client, refreshToken: tokens.refresh_token,
    resource: resource && resourceMetadata ? resourceMetadata.resource : resource, fetchFn,
  });
  // A revoke, admin login or registration change during the request takes precedence.
  if (!unchanged()) return;
  await provider.saveTokens({ ...next, issuer });
  if (!client.issuer && getOAuthState(toolName)?.client_id === client.client_id) {
    await provider.saveClientInformation({ ...client, issuer });
  }
}

let refreshInterval: ReturnType<typeof setInterval> | null = null;

/**
 * Start a periodic background token refresh for all OAuth tools.
 * Checks every `intervalMs` (default 30 minutes).
 */
export function startPeriodicTokenRefresh(intervalMs = 30 * 60 * 1000): void {
  if (refreshInterval) return;

  refreshInterval = setInterval(async () => {
    const oauthTools = getOAuthTools();
    if (oauthTools.length === 0) return;

    let anyRefreshed = false;
    for (const tool of oauthTools) {
      if (!tool.mcp_url) continue;

      const stored = getOAuthAccessToken(tool.name);
      if (!stored) continue;

      // Only refresh if token is expiring within the threshold
      if (stored.expiryDate !== null && stored.expiryDate - Date.now() < REFRESH_THRESHOLD_MS) {
        const fresh = await ensureFreshToken(tool.name, tool.mcp_url);
        if (fresh && fresh !== stored.accessToken) {
          anyRefreshed = true;
        }
      }
    }

    // If any tokens were refreshed, restart to inject new tokens into config
    if (anyRefreshed) {
      console.log("[oauth] Tokens refreshed — restarting OpenCode server...");
      try {
        await restartServer();
      } catch (err) {
        console.error("[oauth] Restart after periodic refresh failed:", err);
      }
    }
  }, intervalMs);

  console.log(`[oauth] Periodic token refresh started (every ${intervalMs / 60000} min).`);
}

export function stopPeriodicTokenRefresh(): void {
  if (refreshInterval) {
    clearInterval(refreshInterval);
    refreshInterval = null;
  }
}
