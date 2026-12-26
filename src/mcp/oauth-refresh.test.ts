import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

test("concurrent MCP clients share one refresh per account and a pending response cannot undo revocation",
  { timeout: 20_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "oauth-refresh-"));
    process.env.SESSIONS_DB_PATH = join(dir, "sessions.db");
    process.env.CONFIG_ENCRYPTION_KEY = "ab".repeat(32);
    const db = await import("../sessions.js");
    const { openMcp } = await import("../mcp/list-tools.js");
    const { MCPOAuthProvider } = await import("../mcp/oauth-provider.js");
    const app = createMcpExpressApp();
    const exchanges: string[] = [];
    const requests: string[] = [];
    const http = app.listen(0, "127.0.0.1");
    t.after(() => {
      http.closeAllConnections();
      http.close();
      db.closeDb();
      rmSync(dir, { recursive: true, force: true });
    });
    await once(http, "listening");
    const address = http.address();
    assert.ok(address && typeof address === "object");
    const issuer = `http://127.0.0.1:${address.port}/`;
    const url = issuer + "mcp";
    app.get("/.well-known/oauth-authorization-server", (_req, res) => {
      res.json({ issuer, authorization_endpoint: issuer + "auth", token_endpoint: issuer + "token",
        response_types_supported: ["code"], token_endpoint_auth_methods_supported: ["none"] });
    });
    app.post("/token", async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const params = new URLSearchParams(body);
      const name = params.get("client_id");
      exchanges.push([name, params.get("grant_type"), params.get("refresh_token")].join("/"));
      if (name === "revoked") db.clearOAuthTokens(name);
      if (name === "rotated") await new MCPOAuthProvider(name).saveTokens({
        access_token: "new-login", token_type: "Bearer", expires_in: 3600, issuer,
      });
      res.json({ token_type: "Bearer", expires_in: 3600, access_token: "fresh-" + name,
        refresh_token: "next-" + name });
    });
    app.post("/mcp", async (req, res) => {
      requests.push(req.headers.authorization ?? "");
      const mcp = new McpServer({ name: "test", version: "1" });
      mcp.registerTool("who", { inputSchema: {} }, async () => ({
        content: [{type: "text", text: req.headers.authorization ?? ""}],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcp.connect(transport);
      res.on("close", () => { void mcp.close(); });
      await transport.handleRequest(req, res, req.body);
    });
    app.all("/mcp", (_req, res) => { res.sendStatus(405); });
    for (const name of ["alpha", "beta", "revoked", "rotated", "mismatch"]) {
      db.upsertTool({name, description: name, instruction: name, authType: "oauth", mcpType: "remote", mcpUrl: url});
      db.upsertOAuthClientInfo(name, {clientId: name, manual: true, isPublic: true});
      await new MCPOAuthProvider(name).saveTokens({
        access_token: "expired-" + name, token_type: "Bearer", refresh_token: "old-" + name,
        expires_in: 0, issuer: name === "mismatch" ? "https://other.invalid/" : issuer,
      });
    }
    async function call(name: string) {
      const { client, authorized } = await openMcp(db.getToolFromDb(name)!);
      try {
        assert.ok(authorized());
        return (await client.callTool({name: "who", arguments: {}})).content;
      } finally {
        await client.close();
      }
    }
    const stop = new AbortController();
    const stopped = openMcp(db.getToolFromDb("alpha")!, stop.signal);
    stop.abort();
    await assert.rejects(stopped, { name: "AbortError" });
    const names = ["alpha", "beta", "alpha", "rotated", "beta"];
    const responses = await Promise.all(names.map(call));
    assert.deepEqual(responses, names.map(n => [{type: "text", text:
      n === "rotated" ? "Bearer new-login" : "Bearer fresh-" + n}]));
    await assert.rejects(call("revoked"), /OAuth not authorized/);
    await assert.rejects(call("mismatch"), /OAuth not authorized/);
    assert.deepEqual(exchanges.sort(), ["alpha", "beta", "revoked", "rotated"].map(n => n + "/refresh_token/old-" + n));
    assert.ok(requests.every(v => ["Bearer fresh-alpha", "Bearer fresh-beta", "Bearer new-login"].includes(v)));
    assert.equal(db.getOAuthAccessToken("revoked"), undefined);
    const provider = new MCPOAuthProvider("alpha");
    assert.equal((await provider.tokens())?.refresh_token, "next-alpha");
    assert.equal((await provider.tokens())?.issuer, issuer);
    assert.equal((await provider.clientInformation())?.issuer, issuer);
    assert.equal(db.getOAuthState("alpha")?.client_manual, 1);
  });
