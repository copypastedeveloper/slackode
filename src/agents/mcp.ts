import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ContentBlock, Tool } from "@modelcontextprotocol/sdk/types.js";
import { MAX_FILE_SIZE_BYTES, MODEL_MIMES } from "../attachments.js";
import { getDb } from "../db/index.js";
import { parseSlackThreadKey } from "../db/slack-threads.js";
import { allowsMcpTool, getEnabledTools, getToolFromDb, parseAllowedTools, type ToolRow } from "../db/tools.js";
import { getEffectiveTools } from "../db/channels.js";
import { memoryScopes } from "../db/memory.js";
import { discover, openMcp } from "../mcp/list-tools.js";
import { NO_SCHEDULER_AGENT } from "../constants.js";
import type { AskQuestionOpts, Mode } from "./client.js";
import type { RepoAgent } from "./guidance.js";
import type { Binding } from "./runtime.js";
import { runToolWrite, toolHolds, writeLabel } from "./tool-writes.js";

type Args = Record<string, unknown>;
type InlineFile = { mime: string; dataUri: string };

/** Only inline data can become an attachment. Resource links stay inert. */
export function mcpContent(blocks: ContentBlock[], files: InlineFile[]) {
  let remaining = MAX_FILE_SIZE_BYTES;
  const attach = (mime: string | undefined, data: string) => {
    if (mime && MODEL_MIMES.has(mime) && data && data.length <= Math.ceil(remaining / 3) * 4) {
      const bytes = Buffer.from(data, "base64");
      if (bytes.length <= remaining && bytes.toString("base64") === data) {
        remaining -= bytes.length;
        files.push({ mime, dataUri: "data:" + mime + ";base64," + data });
        return { type: "text", text: `Attachment ${files.length} (${mime})` };
      }
    }
    return { type: "text", text: "Attachment omitted (unsupported format, invalid encoding or size limit)." };
  };
  return blocks.map(({ _meta, ...block }) => {
    if (block.type === "audio") return { type: "text", text: "Audio attachment omitted." };
    if (block.type === "image") return attach(block.mimeType.startsWith("image/") ? block.mimeType : undefined, block.data);
    if (block.type !== "resource") return block;
    const { _meta: resourceMeta, ...resource } = block.resource;
    if ("blob" in resource) return attach(resource.mimeType, resource.blob);
    return { ...block, resource };
  });
}

export interface Access extends Binding {
  requester?: string;
  repo?: string;
  surface: string;
  tools: string[];
  scheduler: boolean;
  privateReply?: boolean;
  memoryWrite: boolean;
  approvedCoding?: boolean;
  reviewedReads?: ReadonlyMap<string, ReadonlySet<string>>;
  permits?: (tool: string) => boolean;
}

export function accessFor(binding: Binding, opts: AskQuestionOpts, mode: Mode, profile?: RepoAgent): Access {
  const { ctx, analytics } = opts;
  if (analytics && (analytics.channelId !== binding.scope ||
      (analytics.threadKey && analytics.threadKey !== binding.thread))) throw new Error("Mismatched session");
  const surface = binding.scope === "linear" ? "linear" : "slack";
  const configured = getEffectiveTools(surface, binding.scope) ?? [];
  const qaList = mode === "qa" ? process.env.HARNESS_QA_READ_TOOLS : undefined;
  const readOnly = process.env.HARNESS_READ_ONLY === "1" || qaList !== undefined;
  const reads = readOnly ? reviewedReads(qaList ?? "") : undefined;
  const enabled = getEnabledTools().map(t => t.name);
  const noScheduler = opts.agent === NO_SCHEDULER_AGENT || opts.agent?.startsWith(NO_SCHEDULER_AGENT + "-");
  return {
    ...binding, surface, repo: opts.repo?.name, requester: ctx?.requester.id,
    permits: profile?.allows,
    scheduler: !readOnly && !noScheduler && mode === "qa" && surface === "slack" && !!ctx?.requester.id,
    privateReply: surface === "slack" && ctx?.place.id === binding.scope && ctx.place.kind === "dm",
    memoryWrite: !readOnly && (mode === "qa" || mode === "code"),
    approvedCoding: mode === "code",
    reviewedReads: reads,
    tools: configured.filter(t => enabled.includes(t) && (!reads || reads.has(t)) && (!opts.tools || opts.tools.includes(t))),
  };
}

/** Match exact server and method pairs before assigning any model-facing aliases. */
export function reviewedReads(list: string) {
  const result = new Map<string, Set<string>>();
  for (const entry of list.split(",")) {
    const pair = /^([\w.-]+):([\w.-]+)$/.exec(entry.trim());
    if (!pair) continue;
    const [, server, method] = pair;
    if (!result.has(server)) result.set(server, new Set());
    result.get(server)!.add(method);
  }
  return result;
}

/** Unscoped reads fan out only to this turn's permitted scopes. */
export function memoryCalls(access: Access, name: string, args: Args): Args[] {
  const scopes = memoryScopes(access.repo, access.surface === "slack" ? access.scope : undefined);
  const write = name === "save_memory";
  if (write && access.privateReply && args.scope !== "channel") return [];
  if (write && (!access.memoryWrite || !args.scope)) return [];
  return scopes.filter(s => (!args.scope || s.scope === args.scope) &&
    (args.scope_key === undefined || s.scope_key === args.scope_key)).map(s => ({ ...args, ...s }));
}

export function schedulerArgs(access: Access, name: string, args: Args): Args {
  if (!access.scheduler || access.surface !== "slack" || !access.requester) throw new Error("Scheduling disabled");
  if (name === "create_scheduled_job") {
    const timestamp = parseSlackThreadKey(access.thread)?.threadTs ?? access.thread;
    return { ...args, created_by: access.requester, thread_ts: args.channel_id === access.scope ? timestamp : undefined };
  }
  if (name === "list_scheduled_jobs") {
    return { ...args, requested_by: access.requester, private_reply: access.privateReply === true };
  }
  return { ...args, requested_by: access.requester };
}

// Only send parameters the model can choose. The broker supplies identity below.
function schedulerSchema(schema: Tool["inputSchema"]) {
  const properties = { ...schema.properties };
  for (const key of ["created_by", "requested_by", "thread_ts", "private_reply"]) delete properties[key];
  return { ...schema, properties, required: schema.required?.filter(key => Object.hasOwn(properties, key)) };
}

type Builtin = "knowledge" | "scheduler";
type Connection = Awaited<ReturnType<typeof discover>>;
const builtins = new Map<Builtin, Promise<Connection>>();

// One knowledge indexer per application, independent of the lifetime of any turn.
// Authentication, scopes and cancellation are per call, never stored on a client.
function builtin(name: Builtin) {
  const active = builtins.get(name);
  if (active) return active;
  const here = dirname(fileURLToPath(import.meta.url));
  const source = here.endsWith("src/agents");
  const path = join(here, "..", "mcp", `${name}-server.${source ? "ts" : "js"}`);
  const env: Record<string, string> = { SESSIONS_DB_PATH: getDb().name };
  for (const key of ["LANCE_DIR", "KNOWLEDGE_DIR", "HF_CACHE_DIR", "JOBS_DEFAULT_TZ"]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  if (name === "knowledge") env.LANCE_DIR = join(env.LANCE_DIR ?? dirname(getDb().name), ".harness-lance");
  const args = source ? ["--import", "tsx", path] : [path];
  if (name === "scheduler") args.push("--bound-requester");
  const connecting = discover(new StdioClientTransport({
    command: process.execPath, args, env, stderr: "ignore",
  }));
  builtins.set(name, connecting);
  const discard = () => { if (builtins.get(name) === connecting) builtins.delete(name); };
  void connecting.then(({ client }) => { client.onclose = discard; }, discard);
  return connecting;
}

export async function closeBuiltins(): Promise<void> {
  const pending = [...builtins.values()];
  builtins.clear();
  await Promise.allSettled(pending.map(async p => (await p).client.close()));
}

export interface ToolDefinition {
  name: string;
  description?: string;
  schema: unknown;
}

export interface McpCapability {
  server: string;
  instruction?: string;
  tools: ToolDefinition[];
}

/** Keep MCP credentials and authenticated connections in the bot. Each server
 * contributes one capability, and only if it has an authorized method. */
export async function connectTools(access: Access, signal: AbortSignal, sessionId?: string) {
  // Planning and enrichment precede the user's decision on the coding plan.
  // An exact exception covers only missing annotations on a trusted method.
  const beforeApproval = access.purpose === "enrich" || (access.purpose === "coding" && !access.approvedCoding);
  const planningReads = beforeApproval ? reviewedReads(process.env.HARNESS_PLANNING_READ_TOOLS ?? "") : undefined;
  const readsOnly = !!access.reviewedReads || beforeApproval || access.purpose === "job";
  const capabilities: McpCapability[] = [];
  const calls = new Map<string, (args: Args, candidate?: string) => Promise<unknown>>();
  const holds = sessionId ? toolHolds(sessionId) : [];
  const registered = new Set<string>();
  const notices: { id: string; name: string; applied: boolean }[] = [];
  const clients: Connection["client"][] = [];
  const close = async () => { await Promise.all(clients.map(c => c.close().catch(() => {}))); };
  const tasks: Promise<void>[] = [];
  function add(server: string, pending: Promise<Connection>, external?: ToolRow) {
    tasks.push(pending.then(({ client, tools, authorized }) => {
      if (external) clients.push(client);
      const definitions: ToolDefinition[] = [];
      for (const tool of tools) {
        const raw = tool.name;
        if (external && !allowsMcpTool(external, raw)) continue;
        if (!external && raw === "save_memory" && !access.memoryWrite) continue;
        const name = server + "_" + raw;
        if (access.permits && !access.permits(name)) continue;
        if (external && readsOnly) {
          const readOnly = tool.annotations?.readOnlyHint;
          if (readOnly === false || tool.annotations?.destructiveHint) continue;
          if (access.reviewedReads) {
            if (!access.reviewedReads.get(server)?.has(raw)) continue;
          } else if (planningReads) {
            if (!readOnly && !planningReads.get(server)?.has(raw)) continue;
          } else if (!readOnly && !process.env.HARNESS_JOB_READ_TOOLS?.split(",").some(s => s.trim() === name)) {
            continue;
          }
        }
        if (registered.has(name)) throw new Error("Ambiguous tool name");
        registered.add(name);
        const held = holds.filter(h => h.server === server && h.method === raw);
        if (held.length) {
          for (const row of held) notices.push({ id: row.id, name: writeLabel(name), applied: row.resolution === "applied" });
          continue;
        }
        // Unannotated external methods can write unless the operator explicitly
        // reviewed them as reads. Check this after the read-only filters above.
        const writes = external
          ? !readsOnly && (tool.annotations?.readOnlyHint !== true || tool.annotations?.destructiveHint === true)
          : server === "scheduler" ? raw !== "list_scheduled_jobs" : raw === "save_memory";
        let schema = server === "scheduler" ? schedulerSchema(tool.inputSchema) : tool.inputSchema;
        if (server === "knowledge" && raw === "save_memory" && access.privateReply) {
          schema = { ...schema, properties: { ...schema.properties,
            scope: { type: "string", enum: ["channel"], description: "Save only in this direct message." } } };
        }
        definitions.push({ name, description: tool.description, schema });
        calls.set(name, async (args, candidate) => {
          signal.throwIfAborted();
          let requests = [args];
          if (external) {
            const current = getToolFromDb(server);
            const stillEnabled = getEffectiveTools(access.surface, access.scope)?.includes(server);
            if (!authorized()) throw new Error("Authorization changed");
            if (!stillEnabled || !current?.enabled || current.revision !== external.revision || !allowsMcpTool(current, raw)) {
              throw new Error("Access changed");
            }
          } else if (server === "scheduler") {
            requests = [schedulerArgs(access, raw, args)];
          } else {
            requests = memoryCalls(access, raw, args);
            if (!requests.length) throw new Error("Scope denied");
          }
          const parts: unknown[] = [];
          const files: InlineFile[] = [];
          for (const request of requests) {
            const send = async () => {
              const reply = await client.callTool({ name: raw, arguments: request }, undefined, { signal });
              // A service may return isError after applying an external change.
              // Keep its receipt unresolved and never pass a retry suggestion to the model.
              if (external && writes && reply.isError) throw new Error("External write could not be confirmed");
              return reply;
            };
            if (sessionId && writes && !candidate) throw new Error("Missing tool write reservation");
            const result = sessionId && writes && candidate
              ? await runToolWrite({ sessionId, candidate }, server, raw, send)
              : await send();
            // MCP can return structured fields with an empty or abbreviated
            // display block. Preserve both and the server's error indication,
            // without forwarding client metadata or retrying a tool invocation.
            const content = Array.isArray(result.content) ? mcpContent(result.content, files) : [];
            if (result.isError || result.structuredContent !== undefined) {
              const reply = { content, structuredContent: result.structuredContent, isError: !!result.isError };
              if (requests.length === 1) return files.length ? { ...reply, files } : reply;
              parts.push(reply);
            } else {
              parts.push(...content);
            }
          }
          return files.length ? { content: parts, files } : parts;
        });
      }
      if (definitions.length) capabilities.push({
        server, tools: definitions,
        instruction: access.purpose === "qa" ? external?.instruction : undefined,
      });
    }, () => {
      if (!signal.aborted) console.warn(`[harness] MCP server unavailable: ${server}`);
    }));
  }
  if (access.purpose !== "enrich") add("knowledge", builtin("knowledge"));
  if (access.scheduler) add("scheduler", builtin("scheduler"));
  for (const tool of getEnabledTools()) {
    if (parseAllowedTools(tool.allowed_tools)?.length === 0) continue;
    if (!access.tools.includes(tool.name) || ["knowledge", "scheduler"].includes(tool.name)) continue;
    if (access.reviewedReads && !access.reviewedReads.has(tool.name)) continue;
    add(tool.name, openMcp(tool, signal), tool);
  }
  const settled = await Promise.allSettled(tasks);
  if (signal.aborted || settled.some(r => r.status === "rejected")) {
    await close();
    signal.throwIfAborted();
    throw new Error("Failed to register MCP tools");
  }
  return {
    capabilities, close, notices,
    async call(name: string, args: Args, candidate?: string) {
      const fn = calls.get(name);
      if (!fn) throw new Error("Tool unavailable");
      return fn(args, candidate);
    },
  };
}
