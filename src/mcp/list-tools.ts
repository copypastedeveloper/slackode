import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getOAuthAccessToken, getToolKey, hasRequiredToolKey, type ToolRow } from "../sessions.js";
import { ensureFreshToken } from "./oauth-refresh.js";

const CONNECT_TIMEOUT_MS = 12_000;

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Connect to an MCP server and return the names of the tools it exposes
 * (the bare tool names, e.g. "search_knowledge" — NOT the opencode-prefixed
 * "servername_search_knowledge"). Used to populate the tool-allowlist UI.
 *
 * Throws with a human-readable message on any failure so the caller can show
 * an error + retry.
 */
export async function listMcpTools(tool: ToolRow): Promise<string[]> {
  const { client, tools } = await openMcp(tool);
  try {
    return tools.map(t => t.name).sort();
  } finally {
    await client.close().catch(() => {});
  }
}

/** The caller owns the returned connection. Never retry a tool call on another transport. */
export async function openMcp(tool: ToolRow, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (tool.mcp_type === "local") {
    const key = getToolKey(tool);
    if (!hasRequiredToolKey(tool, key)) throw new Error("Local MCP server requires an API key and environment variable.");
    return discover(localTransport(tool, key), signal, () => getToolKey(tool) === key);
  }
  const { url, headers, key } = await remoteConnDetails(tool, signal);
  const authorized = () => {
    if (tool.auth_type !== "oauth") return getToolKey(tool) === key;
    const token = getOAuthAccessToken(tool.name);
    return !!token && token.accessToken === key && (token.expiryDate === null || token.expiryDate > Date.now());
  };
  if (!authorized()) throw new Error("Authorization changed during MCP discovery");
  try {
    return await discover(new StreamableHTTPClientTransport(url, { requestInit: { headers } }), signal, authorized);
  } catch (err) {
    signal?.throwIfAborted();
    if (!authorized()) throw err;
    try {
      // The SDK applies requestInit to both the initial SSE GET and subsequent POSTs.
      return await discover(new SSEClientTransport(url, { requestInit: { headers } }), signal, authorized);
    } catch {
      throw err;
    }
  }
}

export async function discover(
  transport: Parameters<Client["connect"]>[0], signal?: AbortSignal, authorized = () => true,
) {
  const client = new Client({ name: "slackode", version: "1.0.0" }, { capabilities: {} });
  const abort = () => { void client.close().catch(() => {}); };
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, "MCP connect");
    const tools = [];
    let cursor: string | undefined;
    do {
      signal?.throwIfAborted();
      const page = await client.listTools({ cursor }, { signal, timeout: CONNECT_TIMEOUT_MS });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return { client, tools, authorized };
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

async function remoteConnDetails(tool: ToolRow, signal?: AbortSignal) {
  if (!tool.mcp_url) throw new Error("Tool has no MCP URL configured.");

  const key = tool.auth_type === "oauth"
    ? await ensureFreshToken(tool.name, tool.mcp_url, signal)
    : getToolKey(tool);
  if (tool.auth_type === "oauth" && !key) throw new Error("OAuth not authorized yet — run `tool auth` first.");
  if (tool.auth_type !== "oauth" && tool.mcp_type === "remote" && !key) throw new Error("No API key set — run `tool set-key` first.");

  const headers: Record<string, string> = {};
  if (key) headers.Authorization = `${tool.mcp_header_auth || "Bearer"} ${key}`;
  return { url: new URL(tool.mcp_url), headers, key };
}

function localTransport(tool: ToolRow, key?: string): StdioClientTransport {
  const command: string[] = tool.mcp_command ? JSON.parse(tool.mcp_command) : [];
  if (command.length === 0) throw new Error("Tool has no MCP command configured.");
  // The SDK adds its minimal PATH/HOME defaults. Forward only the registered credential.
  const env: Record<string, string> = {};
  if (key && tool.mcp_env_passthrough && tool.env_var) env[tool.env_var] = key;
  // A third-party CLI can include credentials or tool results in diagnostics.
  return new StdioClientTransport({ command: command[0], args: command.slice(1), env, stderr: "ignore" });
}
