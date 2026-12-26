import { readFileSync } from "node:fs";
import { getDb, type AuthType } from "./index.js";
import { encrypt, decrypt, type EncryptedValue } from "../crypto.js";
import { listChannelTools, listSurfaceTools, setChannelTools, setSurfaceTools } from "./channels.js";
import { clearOAuthState } from "./oauth.js";

export interface ToolRow {
  name: string;
  /** Distinguishes registrations and permission changes even within the same second. */
  revision: string;
  description: string;
  instruction: string;
  mcp_type: string;
  mcp_url: string | null;
  mcp_header_auth: string | null;
  mcp_command: string | null;
  mcp_env_passthrough: number;
  env_var: string | null;
  encrypted_key: string | null;
  key_iv: string | null;
  key_tag: string | null;
  auth_type: AuthType;
  enabled: number;
  /** CSV names/globs, NULL for all, '[]' for an explicit denial. */
  allowed_tools: string | null;
  created_at: number;
  updated_at: number;
}

/** Preserve historical NULL and blank values as unrestricted. A cleared checklist denies all. */
export function parseAllowedTools(csv: string | null | undefined): string[] | null {
  if (!csv?.trim()) return null;
  if (csv === "[]") return [];
  return csv.split(",").map(s => s.trim()).filter(Boolean);
}

/** Both Slack's checklist and the runtime resolve globs against the server's bare tool name. */
export function allowsMcpTool(tool: Pick<ToolRow, "name" | "allowed_tools">, name: string): boolean {
  const patterns = parseAllowedTools(tool.allowed_tools);
  if (patterns === null) return true;
  return patterns.some(pattern => {
    const bare = pattern.startsWith(tool.name + "_") ? pattern.slice(tool.name.length + 1) : pattern;
    const glob = bare.split("*").map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp("^" + glob + "$").test(name);
  });
}

export function getToolFromDb(name: string): ToolRow | undefined {
  return getDb()
    .prepare("SELECT * FROM tools WHERE name = ?")
    .get(name) as ToolRow | undefined;
}

export function getAllTools(): ToolRow[] {
  return getDb()
    .prepare("SELECT * FROM tools ORDER BY name")
    .all() as ToolRow[];
}

export function getEnabledTools(): ToolRow[] {
  return getDb()
    .prepare("SELECT * FROM tools WHERE enabled = 1 ORDER BY name")
    .all() as ToolRow[];
}

export interface UpsertToolOpts {
  name: string;
  description: string;
  instruction: string;
  mcpType: string;
  mcpUrl?: string;
  mcpHeaderAuth?: string;
  mcpCommand?: string[];
  mcpEnvPassthrough?: boolean;
  envVar?: string;
  authType?: AuthType;
}

export function upsertTool(opts: UpsertToolOpts): void {
  getDb()
    .prepare(`
      INSERT INTO tools (name, description, instruction, mcp_type, mcp_url, mcp_header_auth, mcp_command, mcp_env_passthrough, env_var, auth_type, revision, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, lower(hex(randomblob(16))), unixepoch())
      ON CONFLICT(name) DO UPDATE SET
        revision = excluded.revision,
        description = excluded.description,
        instruction = excluded.instruction,
        mcp_type = excluded.mcp_type,
        mcp_url = excluded.mcp_url,
        mcp_header_auth = excluded.mcp_header_auth,
        mcp_command = excluded.mcp_command,
        mcp_env_passthrough = excluded.mcp_env_passthrough,
        env_var = excluded.env_var,
        auth_type = excluded.auth_type,
        updated_at = unixepoch()
    `)
    .run(
      opts.name,
      opts.description,
      opts.instruction,
      opts.mcpType,
      opts.mcpUrl ?? null,
      opts.mcpHeaderAuth ?? null,
      opts.mcpCommand ? JSON.stringify(opts.mcpCommand) : null,
      opts.mcpEnvPassthrough ? 1 : 0,
      opts.envVar ?? null,
      opts.authType ?? "api_key",
    );
}

export function removeTool(name: string): boolean {
  const database = getDb();
  const txn = database.transaction(() => {
    const result = database.prepare("DELETE FROM tools WHERE name = ?").run(name);
    if (!result.changes) return false;
    clearOAuthState(name);
    // Keep empty overrides explicit. Deleting one would grant the surface defaults.
    for (const row of listChannelTools()) {
      const entries = row.tools.split(",");
      if (entries.includes(name)) setChannelTools(row.channel_id, row.channel_name, entries.filter(t => t !== name));
    }
    for (const row of listSurfaceTools()) {
      const entries = row.tools.split(",");
      if (entries.includes(name)) setSurfaceTools(row.surface_id, entries.filter(t => t !== name));
    }
    return true;
  });
  return txn();
}

export function setToolKey(name: string, plainKey: string): void {
  const enc: EncryptedValue = encrypt(plainKey);
  getDb()
    .prepare(
      "UPDATE tools SET encrypted_key = ?, key_iv = ?, key_tag = ?, revision = lower(hex(randomblob(16))), updated_at = unixepoch() WHERE name = ?"
    )
    .run(enc.ciphertext, enc.iv, enc.tag, name);
}

export function getToolKey(tool: ToolRow): string | undefined {
  // 1. Encrypted key in DB
  if (tool.encrypted_key) {
    return decrypt(tool.encrypted_key, tool.key_iv ?? "", tool.key_tag ?? "");
  }
  // 2. Fallback to env var
  if (tool.env_var && process.env[tool.env_var]) {
    return process.env[tool.env_var];
  }
  return undefined;
}

/** The local registration wizard sets env passthrough when the server requires a key. */
export function hasRequiredToolKey(tool: ToolRow, key: string | undefined): boolean {
  if (tool.mcp_type === "local") return !tool.mcp_env_passthrough || !!(tool.env_var && key);
  return !!key;
}

export function setToolEnabled(name: string, enabled: boolean): void {
  getDb()
    .prepare("UPDATE tools SET enabled = ?, revision = lower(hex(randomblob(16))), updated_at = unixepoch() WHERE name = ?")
    .run(enabled ? 1 : 0, name);
}

/** Set (or clear, with null) the per-server tool allowlist. */
export function setToolAllowedTools(name: string, tools: string[] | null): void {
  const csv = tools === null ? null : tools.length === 0 ? "[]" : tools.join(",");
  getDb()
    .prepare("UPDATE tools SET allowed_tools = ?, revision = lower(hex(randomblob(16))), updated_at = unixepoch() WHERE name = ?")
    .run(csv, name);
}

/**
 * Seed tools from a tools.json file when the tools table is empty (first boot).
 * Does nothing if tools already exist in the DB.
 */
export function seedToolsFromFile(filePath: string): void {
  const db = getDb();
  // Removing the final registration must survive a restart. Also adopt
  // existing installations that already have a populated registry.
  const seeded = db.prepare("INSERT OR IGNORE INTO app_bootstrap (name) VALUES ('tools')");
  if (db.prepare("SELECT 1 FROM app_bootstrap WHERE name='tools'").get()) return;
  if (db.prepare("SELECT 1 FROM tools LIMIT 1").get()) {
    seeded.run();
    return;
  }

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch {
    console.log(`[seed] No seed file at ${filePath}, skipping.`);
    return;
  }

  const toolDefs: Record<string, {
    description: string;
    instruction: string;
    env: string;
    mcp: {
      type: string;
      url?: string;
      headerAuth?: string;
      command?: string[];
      envPassthrough?: boolean;
      oauth?: boolean;
    };
  }> = JSON.parse(raw);

  const seedMany = db.transaction(() => {
    if (!seeded.run().changes) return;
    for (const [name, def] of Object.entries(toolDefs)) {
      upsertTool({
        name, description: def.description, instruction: def.instruction, envVar: def.env,
        mcpType: def.mcp.type, mcpUrl: def.mcp.url, mcpHeaderAuth: def.mcp.headerAuth,
        mcpCommand: def.mcp.command, mcpEnvPassthrough: def.mcp.envPassthrough,
        authType: def.mcp.oauth ? "oauth" : "api_key",
      });
      console.log(`[seed] Tool '${name}' seeded from ${filePath}`);
    }
  });

  seedMany();
}
